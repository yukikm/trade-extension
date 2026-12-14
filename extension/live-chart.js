import { captureMarketReads, publicMarketFetch } from './public-market-reads.js';
import { candlePrices, parseCandles } from './candle-prices.js';
import { tr } from './i18n.js';
import { decimal, displayValue, numeric } from './decimal.js';
import { relativeVolume } from './spot-regime.js';

import { isOrderAsset } from './markets.js';
// Chart display identifiers follow venue-specific templates. Bind the expected
// asset to the selected tab, never to untrusted chart data.
const series = {
  bulk: ['BULK', 'SOL-USD'],
  gmtrade: ['GMX', 'SOL/USD'],
  jupiter: ['Jupiter Perps', 'SOLUSD'],
  pacifica: ['Pacifica', 'SOL'],
  phoenix: ['Phoenix', 'SOL'],
};
const step = 300_000;
const prices = ['open', 'high', 'low', 'close'];

// A minute can end between two five-minute closes. Sparse venue history can
// also leave the last trade bar earlier than the end of a longer interval.
export function simulationBar(selection, bars) {
  if (selection.provisional) return null;
  const end = selection.start + selection.minutes * 60_000;
  return bars.reduce((last, bar) => {
    const closed = bar.time + step;
    if (!Number.isSafeInteger(bar.time) || bar.time % step || closed > end ||
        (bar.availableAt ?? closed) > end || (selection.minutes > 1 && bar.time < selection.start)) return last;
    return last == null || bar.time > last ? bar.time : last;
  }, null);
}

export function chartBar(venue, raw, now = Date.now(), asset = 'SOL') {
  if (raw?.provisional || !Number.isSafeInteger(now) || !isOrderAsset(asset) || !Object.hasOwn(series, venue) || !raw) return null;
  const [exchange, template] = series[venue];
  const symbol = template.replace('SOL', asset);
  if (raw.exchange !== exchange || raw.symbol !== symbol) return null;
  const { start, minutes, open, high, low, close } = raw;
  if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 1440 || (minutes !== 1 && minutes % 5)) return null;
  const duration = minutes * 60_000;
  if (!Number.isSafeInteger(start) || start < Date.UTC(2020, 0, 1) || start % duration || start + duration > now)
    return null;
  if (![open, high, low, close].every((p) => Number.isFinite(p) && p > 0) ||
      high < Math.max(open, close) || low > Math.min(open, close)) return null;
  return { exchange, symbol, start, minutes, open, high, low, close };
}

// A snapshot acquired before the boundary stays provisional even if its
// reply arrives after the boundary. Only a new closed export may replace it.
export function observedChartBar(venue, raw, now, asset) {
  if (!raw?.provisional) return chartBar(venue, raw, now, asset);
  const { observedAt, start, minutes } = raw;
  const end = start + minutes * 60_000;
  if (raw.provisional !== true || !Number.isSafeInteger(observedAt) || !Number.isSafeInteger(now) ||
      observedAt < start || observedAt >= end || observedAt > now) return null;
  const bar = chartBar(venue, { ...raw, provisional: false }, end, asset);
  return bar && { ...bar, provisional: true, observedAt };
}

// This function is serialized by chrome.scripting and runs in the venue's MAIN world.
// It reads the existing chart on a user click and returns plain values to the worker.
export async function pickChartBar(path, language = 'ja', token, expected = null) {
  // Chrome serializes this function without its module bindings.
  const tr = (ja, en) => language === 'en' ? en : ja;
  const fail = (error) => ({ error });
  // A cancel event sent before executeScript starts cannot reach this world.
  // Confirm the panel is still waiting before touching the chart.
  if (!expected && token && document.dispatchEvent(new Event('perp-atlas:check-' + token, { cancelable: true })))
    return fail('');
  const frames = [...document.querySelectorAll('iframe[id^="tradingview_"]')]
    .filter((frame) => frame.checkVisibility() && frame.getBoundingClientRect().width > 0);
  if (!frames.length)
    return fail(tr('取引所チャートの表示を待ってから、もう一度「足を選択」を押してください。',
      'Display one exchange chart and wait for it to load, then press Pick candle again.'));
  if (frames.length !== 1 || location.pathname !== path)
    return fail(tr('取引所チャートが1つ表示された状態で選び直してください。', 'Display one exchange chart and try again.'));
  const frame = frames[0];
  let chart, doc, pane;
  try {
    doc = frame.contentDocument;
    chart = frame.contentWindow.tradingViewApi.activeChart();
    pane = doc.querySelector('[data-name="legend-series-item"]')?.closest('[data-name="pane-widget-chart-gui-wrapper"]');
    if (!pane || !chart.getTimeScale || !chart.exportData) throw Error();
  } catch {
    return fail(tr('チャートの価格欄を読み取れません。読み込み後に選び直してください。', 'Cannot read chart prices. Wait for the chart to load and try again.'));
  }
  const route = location.href;
  const identity = () => frame.isConnected && doc === frame.contentDocument && pane.isConnected &&
    route === location.href && frame.contentWindow.tradingViewApi.activeChart() === chart;
  const changed = () => Error(tr('チャートが切り替わりました。選び直してください。', 'The chart changed. Select a candle again.'));
  const eventName = 'perp-atlas:chart-' + token;
  async function read(seconds, resolution, exchange, symbol, unchanged) {
    const minutes = resolution === '1D' ? 1440 : Number(resolution);
    if (!Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 1440 || (minutes !== 1 && minutes % 5))
      throw Error(tr('1分足、5分の倍数の分足、または日足で選んでください。', 'Select a 1-minute candle, a multiple of 5 minutes or a daily candle.'));
    const start = seconds * 1000, end = start + minutes * 60_000;
    const observedAt = Date.now();
    if (!Number.isSafeInteger(seconds) || start > observedAt || seconds <= 0)
      throw Error(tr('選択位置に足がありません。', 'No candle at this location.'));
    if (expected && (start !== expected.start || minutes !== expected.minutes || symbol !== expected.symbol ||
        exchange !== expected.exchange || observedAt < end)) throw changed();
    const { schema, data } = await chart.exportData({
      from: seconds, to: seconds, includeTime: true, includeSeries: true, includedStudies: [],
    });
    if (!identity() || chart.symbol() !== symbol || chart.symbolExt()?.exchange !== exchange ||
        chart.resolution() !== resolution || chart.chartType() !== 1 || !unchanged()) throw changed();
    const timeColumn = schema.findIndex(col => col.type === 'time');
    if (data.length !== 1 || data[0][timeColumn] !== seconds)
      throw Error(tr('その時刻の価格足を特定できません。', 'Cannot identify the candle for this time.'));
    const bar = { exchange, symbol, start, minutes };
    for (const key of ['open', 'high', 'low', 'close']) {
      const ix = schema.findIndex(col => col.sourceType === 'series' && col.plotTitle === key);
      if (ix < 0 || !Number.isFinite(data[0][ix]))
        throw Error(tr('ローソク足の四本値を確認できません。', 'Cannot verify the candle’s OHLC prices.'));
      bar[key] = data[0][ix];
    }
    return observedAt < end ? { ...bar, provisional: true, observedAt } : bar;
  }

  if (expected) {
    // The original selection in this document must still own the chart.
    const ownsChart = () => !document.dispatchEvent(new Event(eventName + '-check', { cancelable: true }));
    try {
      if (!ownsChart() || !identity() || chart.chartType() !== 1) throw changed();
      return { bar: await read(expected.start / 1000, chart.resolution(), chart.symbolExt()?.exchange, chart.symbol(), ownsChart) };
    } catch (err) { return fail(err.message); }
  }
  return new Promise(resolve => {
    const listeners = new AbortController();
    const options = { capture: true, signal: listeners.signal };
    const finish = value => { clearTimeout(timer); listeners.abort(); resolve(value); };
    const timer = setTimeout(() => finish(fail(tr('足の選択を終了しました。', 'Candle selection ended.'))), 30_000);
    const cancel = event => {
      if (event.key === 'Escape') finish(fail(tr('足の選択を終了しました。', 'Candle selection ended.')));
    };
    for (const target of [document, doc]) target.addEventListener('keydown', cancel, options);
    if (token) document.addEventListener('perp-atlas:cancel-' + token, () => finish(fail('')), options);
    const pick = async event => {
      if (!event.isTrusted || event.button !== 0 || event.target.tagName !== 'CANVAS' || !pane.contains(event.target)) return;
      doc.removeEventListener('click', pick, true);
      let watch;
      try {
        if (!identity()) throw changed();
        if (chart.chartType() !== 1)
          throw Error(tr('通常のローソク足に切り替えて選んでください。', 'Switch to standard candlesticks and try again.'));
        const resolution = chart.resolution(), symbol = chart.symbol(), exchange = chart.symbolExt()?.exchange;
        const scale = chart.getTimeScale(), rect = pane.getBoundingClientRect();
        const fraction = (event.clientX - rect.left) / rect.width;
        const atPointer = () => scale.coordinateToTime(fraction * scale.width());
        const seconds = atPointer();
        watch = new AbortController();
        const stopPending = () => watch.abort();
        listeners.signal.addEventListener('abort', stopPending, { once:true });
        const watchOptions = { capture: true, passive: true, signal: watch.signal };
        const invalidate = () => {
          watch.abort();
          document.dispatchEvent(new Event(eventName + '-invalid'));
        };
        for (const type of ['scroll', 'wheel', 'pointerdown', 'touchstart', 'keydown']) doc.addEventListener(type, invalidate, watchOptions);
        document.addEventListener('scroll', invalidate, watchOptions);
        const bar = await read(seconds, resolution, exchange, symbol, () => !watch.signal.aborted && atPointer() === seconds);
        if (listeners.signal.aborted) { watch.abort(); return; }
        if (!bar.provisional) { watch.abort(); finish({ bar }); return; }
        listeners.signal.removeEventListener('abort', stopPending);
        const end = bar.start + bar.minutes * 60_000;
        // Auto-follow can move the pointer onto the next candle at close. The
        // selected time still has to be visible in the same chart and series.
        const inView = () => {
          if (Date.now() < end || !chart.getVisibleRange) return atPointer() === seconds;
          const range = chart.getVisibleRange();
          return Number.isFinite(range?.from) && Number.isFinite(range?.to) && range.from <= seconds && seconds <= range.to;
        };
        const stillSelected = () => {
          try {
            return identity() && chart.symbol() === symbol && chart.symbolExt()?.exchange === exchange &&
              chart.resolution() === resolution && chart.chartType() === 1 && inView();
          } catch { return false; }
        };
        document.addEventListener(eventName + '-stop', () => watch.abort(), watchOptions);
        document.addEventListener(eventName + '-check', e => {
          if (stillSelected()) e.preventDefault();
          else invalidate();
        }, { signal:watch.signal });
        let verified = false;
        document.addEventListener(eventName + '-verified', () => { verified = true; }, watchOptions);
        const check = setInterval(() => { if (!stillSelected() || (!verified && Date.now() > end + 60_000)) invalidate(); }, 500);
        watch.signal.addEventListener('abort', () => clearInterval(check), { once:true });
        finish({ bar });
      } catch (err) { watch?.abort(); finish(fail(err.message || tr('チャートの読み取りに失敗しました。', 'Could not read the chart.'))); }
    };
    doc.addEventListener('click', pick, options);
  });
}

function aggregate(bars, start, end, interval = step, knownThrough = end, evidence = false) {
  const indexed = new Map();
  for (const b of bars) {
    if (b.time < start || b.time >= end || b.availableAt > knownThrough) continue;
    const old = indexed.get(b.time);
    if (!old || old.availableAt < b.availableAt) indexed.set(b.time, b);
  }
  const period = [];
  for (let time = start; time < end; time += interval) {
    const b = indexed.get(time);
    if (!b) return null;
    period.push(b);
  }
  return {
    open: period[0].open, high: Math.max(...period.map((b) => b.high)),
    low: Math.min(...period.map((b) => b.low)), close: period.at(-1).close,
    ...(evidence && {
      start, end, availableAt: Math.max(...period.map(b => b.availableAt ?? b.time + interval)),
      basis: period.some(b => !b.availabilityBasis || b.availabilityBasis === 'assumed') ? 'assumed'
        : period.some(b => b.availabilityBasis === 'observed') ? 'observed' : 'published',
      open: period[0].openExact ?? period[0].open, close: period.at(-1).closeExact ?? period.at(-1).close,
    }),
    // Equal decimal totals must stay equal at the median, independent of
    // how the exchange splits the volume among component bars.
    volume: period.every((b) => Number.isFinite(b.volume))
      ? displayValue(period.reduce((s, b) => s + decimal(b.volume), 0n)) : null,
  };
}

// Pacifica omits five-minute intervals with no fills. Its longer kline can
// still be checked directly without treating the missing five-minute bars as trades.
export async function pacificaIntervalBar(selection, fetcher = publicMarketFetch) {
  const end = selection.start + selection.minutes * 60_000;
  const interval = selection.minutes >= 1440 ? '1d' : selection.minutes >= 60 && !(selection.minutes % 60)
    ? selection.minutes / 60 + 'h' : selection.minutes + 'm';
  const symbol = selection.symbol;
  if (!isOrderAsset(symbol)) throw Error(tr('銘柄を確認してください。', 'Check the market symbol.'));
  const url = new URL('https://api.pacifica.fi/api/v1/kline');
  url.search = new URLSearchParams({ symbol, interval, start_time: selection.start, end_time: end - 1 });
  const response = await fetcher(url, { credentials: 'omit', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.timeout(12000) });
  if (!response.ok) throw Error(tr('Pacificaの選択時間足を照会できません。', 'Could not fetch the selected Pacifica timeframe.'));
  const payload = parseCandles(await response.text());
  const rows = payload.success === true && Array.isArray(payload.data) ?
    payload.data.filter((r) => r?.s === symbol && r.i === interval && r.t === selection.start && r.T === end) : [];
  if (rows.length !== 1) throw Error(tr('Pacificaの選択時間足を特定できません。', 'Cannot identify the selected Pacifica timeframe.'));
  const [r] = rows;
  const prices = candlePrices(r.o, r.c);
  // A direct interval must meet the same finality and timing checks as its
  // components, even when the exchange omits quiet five-minute intervals.
  if ((r.isFinal != null && r.isFinal !== true) || (r.availableAt != null && r.availableAt !== end) ||
      (r.availabilityBasis != null && !['published', 'observed', 'assumed'].includes(r.availabilityBasis)) ||
      (r.n != null && (!numeric(r.n) || !Number.isSafeInteger(Number(r.n)) || Number(r.n) <= 0)) ||
      (r.v != null && (!numeric(r.v) || !(Number(r.v) > 0))) ||
      !prices || ![r.h, r.l].every(value => numeric(value) && Number(value) > 0) ||
      Number(r.h) < Math.max(r.o, r.c) || Number(r.l) > Math.min(r.o, r.c))
    throw Error(tr('Pacificaの確定した約定足を確認できません。', 'Cannot verify a closed Pacifica trade candle.'));
  return { ...prices, high: Number(r.h), low: Number(r.l),
    ...(r.v != null && { volume:Number(r.v) }) };
}

export async function matchChartSelection(selection, data, fetcher = publicMarketFetch) {
  if (selection.provisional) throw Error(tr('確定足を確認できません。', 'Cannot verify a closed candle.'));
  if (data.symbol != null && (!isOrderAsset(data.symbol) || !Object.hasOwn(series, data.exchange) ||
      series[data.exchange][1].replace('SOL', data.symbol) !== selection.symbol))
    throw Error(tr('選択足と照合元の銘柄が一致しません。', 'The selected and reference symbols do not match.'));
  if (data.exchange !== 'pacifica' || selection.minutes <= 5) return matchChartBar(selection, data);
  const end = selection.start + selection.minutes * 60_000;
  const perp = aggregate(data.perp, selection.start, end) ??
    await pacificaIntervalBar(selection, captureMarketReads(fetcher, data.fundamentalsReads));
  return matchChartBar(selection, data, perp);
}

// Keep the original timeframe. Missing components make that interval
// unavailable; a neighbouring candle is never a substitute.
export function chartEvidence({ start, minutes }, data) {
  const width = minutes * 60_000, end = start + width;
  const interval = minutes === 1 ? 60_000 : step;
  if ((data.intervalMs ?? step) !== interval) return null;
  const bars = data.earlierSpot ? [...data.earlierSpot, ...data.spot] : data.spot;
  return {
    spot: aggregate(data.spot, start, end, interval, end, true),
    perp: aggregate(data.perp, start, end, interval, end, true),
    history: Array.from({ length:12 }, (_, index) => {
      const from = start - (12 - index) * width;
      const volume = aggregate(bars, from, from + width, interval, end, true)?.volume ?? null;
      return { start:from, end:from + width, volume };
    }),
  };
}

export function matchChartBar(selection, data, venueInterval = null) {
  if (selection.provisional) throw Error(tr('確定足を確認できません。', 'Cannot verify a closed candle.'));
  const width = selection.minutes * 60_000;
  const end = selection.start + width;
  const interval = selection.minutes === 1 ? 60000 : step;
  if ((data.intervalMs ?? step) !== interval) throw Error(tr('選択足と照合元の時間足が一致しません。', 'The selected and reference timeframes do not match.'));
  const perp = venueInterval ?? aggregate(data.perp, selection.start, end, interval);
  const agrees = (bar) => prices.every((k) => Number.isFinite(bar[k]) && bar[k] > 0 &&
    Math.abs(bar[k] - selection[k]) <= 1e-9 * bar[k]);
  let previousClose = null;
  if (!perp) throw Error(tr('選択区間の公開価格足が不足しています。', 'Some public candles are missing for this interval.'));
  if (perp.volume === 0 && data.exchange !== 'jupiter' && data.exchange !== 'gmtrade')
    throw Error(tr('選択した足に約定がありません。', 'The selected candle has no trades.'));
  if (!agrees(perp)) {
    // Phoenix can render its candle from the previous close. Check the complete
    // displayed OHLC independently; keep the unmodified trade bar for analysis.
    const prior = data.exchange === 'phoenix' && aggregate(data.perp, selection.start - interval, selection.start, interval, end);
    if (!prior || !agrees({ open: prior.close, high: Math.max(prior.close, perp.high),
      low: Math.min(prior.close, perp.low), close: perp.close }))
      throw Error(tr('選択足の時刻・四本値と取引所の公開価格足が一致しません。', 'The selected candle’s time or OHLC prices do not match the exchange’s public data.'));
    previousClose = prior.close;
  }
  const spot = aggregate(data.spot, selection.start, end, interval);
  const previousVolumes = [];
  if (spot?.volume != null) {
    const history = data.earlierSpot ? [...data.earlierSpot, ...data.spot] : data.spot;
    for (let i = 1; i <= 12; i++) {
      const previous = aggregate(history, selection.start - i * width, end - i * width, interval, end);
      if (previous?.volume == null) break;
      previousVolumes.push(previous.volume);
    }
  }
  return { end, spot, perp, previousClose, volumeRatio: relativeVolume(spot?.volume, previousVolumes) };
}
