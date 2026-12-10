import { tr } from './i18n.js';
import { spotSeries } from './spot-series.js';
const ROOT = 'http://127.0.0.1:8787/v1/';

const INTERVAL = 300000;
const active = new WeakMap();
const utc = (value) =>
  Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15
    ? new Date(value).toISOString().slice(0, 19).replace('T', ' ') + ' UTC'
    : tr('時刻不明', 'Unknown time');

const names = {
  spotReturnPct: tr('現物の騰落率 (%)', 'Spot change (%)'),
  perpReturnPct: tr('先物の騰落率 (%)', 'Perp change (%)'),
  volumeVsMedianRatio: tr('現物出来高の中央値比 (倍)', 'Spot volume vs. median (×)'),
  baselineBarCount: tr('出来高比較に使った足 (本)', 'Candles in volume baseline'),
  evaluatedCount: tr('参考試算の評価件数 (件)', 'Evaluated setups'),
};

// Build a fresh payload exclusively from the public market context. In
// particular the user's journal, sizing and price levels are never serialized.
export function commentaryInput(selectedTime, context, sim, interval = INTERVAL, symbol = 'SOL') {
  if (!Object.hasOwn(spotSeries, symbol)) return null;
  const asOf = selectedTime + interval;
  if (
    !Number.isSafeInteger(selectedTime) ||
    selectedTime < 0 ||
    !Number.isSafeInteger(interval) || interval <= 0 || interval > 86_400_000 ||
    (interval !== 60_000 && interval % INTERVAL !== 0) || selectedTime % interval !== 0 ||
    asOf > Date.now() ||
    context?.time !== selectedTime
  )
    return null;
  const metrics = {};
  for (const [key, value] of [
    ['spotReturnPct', context.spotChangePct],
    ['perpReturnPct', context.perpChangePct],
    ['volumeVsMedianRatio', context.volumeRatio],
  ]) {
    if (!Number.isFinite(value) || Math.abs(value) >= 1e21 || (key === 'volumeVsMedianRatio' && value < 0))
      continue;
    metrics[key] = value.toFixed(6).replace(/\.?0+$/, '') || '0';
  }
  if (Object.hasOwn(metrics, 'volumeVsMedianRatio')) metrics.baselineBarCount = 12;
  if (Number.isSafeInteger(sim?.evaluated) && sim.evaluated >= 0) metrics.evaluatedCount = sim.evaluated;
  return Object.keys(metrics).length ? { market: spotSeries[symbol].market, asOf, metrics } : null;
}

function validatedReply(reply, sent) {
  if (
    typeof reply?.text !== 'string' ||
    !reply.text.trim() ||
    [...reply.text].length > 240 ||
    /[<>\u0000-\u001f]/u.test(reply.text) ||
    !Array.isArray(reply.evidence) ||
    !reply.evidence.length ||
    !reply.evidence.every((k) => typeof k === 'string' && Object.hasOwn(sent.metrics, k))
  ) {
    throw new Error(tr('短評の本文または指標の対応を確認できません。', 'Cannot verify the commentary or its supporting metrics.'));
  }
  return { text: reply.text.trim(), evidence: [...new Set(reply.evidence)] };
}

async function localRequest(fetcher, route, options, lifetime) {
  let response;
  try {
    response = await fetcher(ROOT + route, {
      ...options,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([lifetime, AbortSignal.timeout(18000)]),
    });
  } catch {
    throw new Error(tr('ローカル市場APIに接続できません。', 'Cannot connect to the local market API.'));
  }
  if (!response.ok) {
    const error = await response.json().catch(() => ({}));
    if (error.code === 'commentary_disabled') throw Object.assign(new Error(tr('ローカルサーバーの短評機能は無効です。', 'Commentary is disabled on the local server.')), { code: error.code });
    if (response.status === 429) throw Object.assign(new Error(tr('短評APIの利用上限に達しました。', 'Commentary API rate limit reached.')), { status: 429 });
    throw new Error(tr('ローカル市場APIの応答は HTTP ', 'Local market API returned HTTP ') + response.status + tr(' でした。', '.'));
  }
  return response.json();
}

export async function requestCommentary(input, { fetcher = globalThis.fetch, signal = new AbortController().signal } = {}) {
  const reply = await localRequest(fetcher, 'commentaries', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'accept-language': tr('ja', 'en') },
    body: JSON.stringify(input),
  }, signal);
  return validatedReply(reply, input);
}

function element(doc, tag, text) {
  const node = doc.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}

function snapshotLines(doc, response, symbol, venue) {
  if (
    response?.market !== spotSeries[symbol].market ||
    response.priceKind !== 'coin_aggregate' ||
    !Array.isArray(response.data)
  ) {
    throw new Error(tr('市場指標の応答を読み取れません。', 'Cannot read the market metrics response.'));
  }
  const labels = { spot_price: tr(symbol + ' の集計現物価格', 'Aggregate ' + symbol + ' spot price'), coin_volume_24h: tr(symbol + ' の24時間出来高', symbol + ' 24-hour volume') };
  const lines = [];
  for (const metric of response.data) {
    if (
      !metric ||
      !Object.hasOwn(labels, metric.kind) ||
      metric.unit !== 'USD' ||
      typeof metric.value !== 'string' ||
      !Number.isFinite(Number(metric.value))
    )
      continue;
    lines.push(
      element(doc, 'p', labels[metric.kind] + tr('　', ' ') + metric.value + tr(' USD　', ' USD · ') + utc(metric.observedAt))
    );
  }
  if (!lines.length) lines.push(element(doc, 'p', tr('現在の現物価格と出来高を照会できませんでした。', 'Could not retrieve the current spot price and volume.')));
  lines.push(
    element(
      doc,
      'small',
      tr('CoinGecko · 銘柄全体 · 取得 ', 'CoinGecko · All markets · Retrieved ') +
        utc(response.fetchedAt) +
        (response.freshness === 'stale' ? tr(' · 期限切れの値', ' · Stale data') : '')
    )
  );
  if (venue && response.venue === venue) {
    const contract = response.contract;
    for (const metric of response.data) {
      if (!['derivative_last', 'venue_last'].includes(metric?.kind) || metric.venue !== venue ||
          contract?.spot?.symbol !== symbol || !contract.marketIds?.includes(metric.marketId) ||
          metric.unit !== contract.quote || metric.priceUnit !== contract.quantityUnit ||
          typeof metric.value !== 'string' || !Number.isFinite(Number(metric.value)) || Number(metric.value) <= 0)
        continue;
      lines.push(element(doc, 'p', metric.marketId + ' · ' + (metric.kind === 'derivative_last'
        ? 'CoinGecko /derivatives' : venue) + tr(' 最終約定 ', ' last trade ') +
        metric.value + ' ' + metric.unit + ' / ' + metric.priceUnit +
        (metric.timeBasis === 'ticker_snapshot' ? tr(' · ティッカー観測 ', ' · Ticker snapshot ') : tr(' · 約定時刻 ', ' · Trade time ')) +
        utc(metric.observedAt) +
        tr(' · 取得 ', ' · Retrieved ') + utc(metric.fetchedAt)));
    }
    const reason = response.gaps?.find(g => g?.kind === 'derivatives' && g.venue === venue)?.reason;
    if (reason) lines.push(element(doc, 'small', venue + tr(' の先物指標は保留 · ', ' derivative metrics unavailable · ') + reason));
    if (response.gaps?.some(g => g?.kind === 'funding_rate' && g.venue === venue))
      lines.push(element(doc, 'small', tr('資金調達率の対象期間は未確認です。', 'Funding interval unverified.')));
  }
  return lines;
}

function materialLines(doc, response, from, cutoff, market) {
  if (response?.market !== market || response.knownThrough !== cutoff || !Array.isArray(response.data)) {
    throw new Error(tr('記事の応答を読み取れません。', 'Cannot read the news response.'));
  }
  const lines = [];
  for (const item of response.data) {
    if (
      !item ||
      typeof item.title !== 'string' ||
      typeof item.source !== 'string' ||
      !Number.isSafeInteger(item.publishedAt) ||
      item.publishedAt < from ||
      item.publishedAt > cutoff ||
      !Number.isSafeInteger(item.versionAvailableAt) ||
      item.versionAvailableAt > cutoff
    )
      continue;
    let url;
    try {
      url = new URL(item.url);
    } catch {
      continue;
    }
    if (url.protocol !== 'https:' || url.username || url.password) continue;
    const link = element(doc, 'a', item.title);
    link.href = url.href;
    link.target = '_blank';
    link.rel = 'noopener noreferrer';
    const row = element(doc, 'p', utc(item.publishedAt) + ' · ' + item.source + tr('　', ' '));
    row.append(link);
    lines.push(row);
  }
  if (!lines.length)
    lines.push(
      element(
        doc,
        'p',
        response.coverage === 'complete' && response.freshness === 'fresh'
          ? tr('選択足の時間内に公表された材料を特定できませんでした。', 'No relevant publications found during this candle.')
          : tr('この時間帯の材料を照会できませんでした。', 'Could not retrieve news for this interval.')
      )
    );
  lines.push(
    element(
      doc,
      'small',
      tr('CoinGecko · 公開時刻の上限 ', 'CoinGecko · Published through ') +
        utc(cutoff) +
        (response.coverage !== 'complete' ? tr(' · 収録範囲に欠損あり', ' · Incomplete coverage') : '') +
        (response.freshness === 'stale' ? tr(' · 期限切れの値', ' · Stale data') : '')
    )
  );
  return lines;
}

export function renderMarketDetails(
  container,
  { data, selectedTime, context, nativeContext, provider, sim, fetcher = globalThis.fetch }
) {
  active.get(container)?.abort();
  container.replaceChildren();
  container.hidden = !(
    provider === 'local' &&
    data?.mode === 'live' &&
    Object.hasOwn(spotSeries, data.symbol) &&
    Number.isSafeInteger(selectedTime) &&
    selectedTime >= 0 &&
    selectedTime % INTERVAL === 0 &&
    selectedTime + INTERVAL <= Date.now()
  );
  if (container.hidden) return;
  const controller = new AbortController();
  active.set(container, controller);
  const doc = container.ownerDocument;
  const cutoff = nativeContext?.end ?? selectedTime + INTERVAL;
  const intervalStart = nativeContext?.start ?? selectedTime;
  const minutes = (cutoff - intervalStart) / 60_000;
  const market = spotSeries[data.symbol].market;
  const base = 'markets/' + market + '/';
  const create = (tag, text) => element(doc, tag, text);
  const section = create('details');
  section.append(create('summary', tr('現物市場・公開記事・短評', 'Spot market, news and commentary')));
  container.append(section);

  function action(label, request) {
    const button = create('button', label);
    button.type = 'button';
    const output = create('div');
    output.setAttribute('aria-live', 'polite');
    section.append(button, output);
    button.onclick = async () => {
      if (controller.signal.aborted || button.disabled) return;
      button.disabled = true;
      output.replaceChildren(create('p', tr('取得中…', 'Loading…')));
      try {
        const nodes = await request();
        if (!controller.signal.aborted) output.replaceChildren(...nodes);
      } catch (err) {
        if (!controller.signal.aborted) output.replaceChildren(create('p', err.message));
      } finally {
        if (!controller.signal.aborted) button.disabled = false;
      }
    };
  }
  const venue = data.exchange;
  const snapshotQuery = new URLSearchParams({ quote: 'USD' });
  if (venue) snapshotQuery.set('venue', venue);
  action(venue ? tr('現在の現物・先物指標を照会', 'Get current spot and perp data') :
    tr('現在の現物市場を照会', 'Get current spot data'), async () =>
    snapshotLines(doc, await localRequest(fetcher, base + 'snapshot?' + snapshotQuery, {}, controller.signal), data.symbol, venue)
  );
  action(tr('選択した', 'Find news for the selected ') + minutes + tr('分間の公開記事を照会', '-minute candle'), async () => {
    const query = new URLSearchParams({ from: intervalStart, to: cutoff + 1, knownThrough: cutoff });
    return materialLines(
      doc,
      await localRequest(fetcher, base + 'materials?' + query, {}, controller.signal),
      intervalStart,
      cutoff,
      market
    );
  });

  const change = (bar) => bar && (bar.close / bar.open - 1) * 100;
  const metrics = nativeContext ? {
    time: intervalStart,
    spotChangePct: change(nativeContext.spot),
    perpChangePct: change(nativeContext.perp),
    volumeRatio: nativeContext.volumeRatio,
  } : context;
  const input = commentaryInput(intervalStart, metrics, sim, cutoff - intervalStart, data.symbol);
  if (!input) return;
  const label = create('label');
  const check = create('input');
  check.type = 'checkbox';
  label.append(check, create('span', tr('選択足のAI短評を有効にする', 'Enable AI commentary on this candle')));
  const preview = create('div');
  preview.hidden = true;
  const send = create('button', tr('この内容で短評を取得', 'Request commentary'));
  send.type = 'button';
  const result = create('div');
  result.setAttribute('aria-live', 'polite');
  preview.append(create('p', tr('選択した', 'Selected ') + minutes + tr('分足の短評。ローカルサーバーから OpenAI に送る値　', '-minute candle. The local server will send these values to OpenAI: ') + market + ' · ' + utc(cutoff)));
  for (const [key, value] of Object.entries(input.metrics))
    preview.append(create('small', names[key] + tr('　', ' ') + value));
  preview.append(send, result);
  section.append(label, preview);
  let pending;
  check.onchange = () => {
    pending?.abort();
    preview.hidden = !check.checked;
    result.replaceChildren();
    send.disabled = false;
  };
  send.onclick = async () => {
    if (!check.checked || send.disabled || controller.signal.aborted) return;
    pending = new AbortController();
    const signal = AbortSignal.any([pending.signal, controller.signal]);
    send.disabled = true;
    result.replaceChildren(create('p', tr('短評を取得中…', 'Requesting commentary…')));
    try {
      const checked = await requestCommentary(input, { fetcher, signal });
      if (signal.aborted || !check.checked) return;
      result.replaceChildren(
        create('p', checked.text),
        create('small', tr('根拠　', 'Based on ') + checked.evidence.map((k) => names[k] + ' ' + input.metrics[k]).join(' · '))
      );
    } catch (err) {
      if (!signal.aborted) result.replaceChildren(create('p', tr('短評を取得できませんでした。', 'Could not retrieve commentary. ') + err.message));
    } finally {
      if (!signal.aborted) send.disabled = false;
    }
  };
}
