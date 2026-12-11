import { bookInterval as bar, recordsBooks, hasClosedMarks, readCaptures, recordBoundary, readClosedMarks, saveCaptures, recordedEvidence } from './public-book-archive.js';
import { textAmount } from './decimal.js';
import { tr } from './i18n.js';

export function mountBookArchive(node, recalculate) {
  const box = node('section'), status = node('p'), observations = node('p');
  const gaps = node('details'), gapRows = node('div');
  gaps.append(node('summary', tr('未収録・保留の区間', 'Unrecorded and unverified intervals')), gapRows);
  const refresh = node('button', tr('記録を再読込・確定マーク足を照会', 'Reload archive and fetch closed marks'));
  const record = node('button');
  refresh.type = record.type = 'button';
  status.setAttribute('role', 'status');
  const sizes = node('div'), amounts = [];
  for (const label of [tr('今回の元本 (USDC)', 'Current notional (USDC)'), tr('比較元本 (USDC)', 'Comparison notional (USDC)')]) {
    const field = node('label', label), input = node('input');
    input.type = 'number';
    input.step = 'any';
    field.append(input);
    amounts.push(input);
    sizes.append(field);
    input.addEventListener('input', recalculate);
  }
  sizes.append(node('small', tr('USDC建ての再生です。換算レートがないためUSDの計画に転記しません。',
    'Replay in USDC. A verified exchange rate is required to include it in a USD plan.')));
  box.append(node('strong', tr('公開APIの自動記録', 'Recorded public API data')), refresh, record, status, observations, gaps, sizes);
  let current, records = [], loaded = false, latestCapture, controller, recording = false, timer, refreshTicket = 0;
  const utc = time => new Date(time).toISOString();
  function render() {
    record.textContent = recording ? tr('記録を停止', 'Stop recording') :
      tr('この市場の板を5分ごとに記録', 'Record this market’s book every 5 minutes');
    const counts = { books: 0, marks: 0, stale: 0, crossed: 0, clock: 0, conflict: 0 };
    for (const row of records) {
      if (row.book && !row.bookGap) counts.books++;
      if (row.mark && !row.markConflict) counts.marks++;
      if (row.bookGap in counts) counts[row.bookGap]++;
      if (row.markConflict) counts.conflict++;
    }
    const last = latestCapture ?? records.findLast(row => row.book), mark = records.findLast(row => row.mark && !row.markConflict);
    const currency = current?.exchange === 'bulk' ? 'USD' : 'USDC';
    const market = span(), intervals = market ? (market.end - market.from) / bar + 1 : 0;
    const lines = [tr('時刻照合済みの板 ', 'Time-verified books ') + counts.books + '/' + intervals +
      tr(' · 確定マーク足 ', ' · Closed mark candles ') + counts.marks + '/' + intervals,
      tr('期限外 ', 'Outside freshness window ') + counts.stale + tr(' · 板の交差 ', ' · Locked/crossed ') + counts.crossed +
      tr(' · 時刻不明 ', ' · Unknown exchange time ') + counts.clock + tr(' · 内容の矛盾 ', ' · Conflicts ') + counts.conflict];
    function observedTime(book) {
      if (book.observedAtNs) return utc(book.observedAt).replace('Z', book.observedAtNs.slice(-6) + 'Z');
      return book.observedAt ? utc(book.observedAt) : 'slot ' + book.slot;
    }
    if (last?.book?.bids) lines.push(tr('観測板（最良買／売） ', 'Observed book (best bid/ask) ') +
      textAmount(last.book.bids[0][0]) + ' / ' + textAmount(last.book.asks[0][0]) + ' ' + currency + ' · ' +
      observedTime(last.book) +
      tr(' · 取得 ', ' · Retrieved ') + utc(last.book.fetchedAt) + ' · ' + last.book.source);
    if (mark) lines.push(tr('マーク安／高 ', 'Mark low/high ') + mark.mark.low + ' / ' + mark.mark.high + ' ' + currency +
      ' · ' + utc(mark.time) + ' – ' + utc(mark.time + bar) + ' · ' + mark.mark.source);
    const point = latestCapture?.markPoint ?? records.findLast(row => row.markPoint)?.markPoint;
    if (point) lines.push(tr('単発のマーク観測 ', 'Point mark observation ') + point.value + ' ' + currency +
      ' · ' + observedTime(point) + ' · ' + point.source);
    if (!hasClosedMarks(current?.exchange)) lines.push(tr('この取得経路では保有区間のマーク高安を検証できません。',
      'This feed cannot verify the mark range during a holding interval.'));
    if (current?.exchange === 'phoenix' && counts.clock) lines.push(tr('板のスロットだけではUTCの足との照合を保留します。',
      'A book slot alone cannot verify the UTC candle.'));
    observations.textContent = lines.join(' · ');
    gapRows.replaceChildren();
    if (market && loaded) {
      const index = new Map(records.map(row => [row.time,row]));
      const ranges = [];
      for (let t = market.from; t <= market.end; t += bar) {
        const row = index.get(t);
        const missingBook = !row?.book || !!row.bookGap;
        const missingMark = !row?.mark || row.markConflict;
        if (!missingBook && !missingMark) continue;
        const label = missingBook && missingMark ? tr('板・マーク', 'book and mark') :
          missingBook ? tr('板', 'book') : tr('マーク', 'mark');
        const last = ranges.at(-1);
        if (last?.label === label && last.end === t) last.end += bar;
        else ranges.push({start:t,end:t+bar,label});
      }
      for (const range of ranges) gapRows.append(node('p', utc(range.start) + ' – ' + utc(range.end) + ' · ' + range.label));
    }
  }
  function span() {
    const from = current.perp?.[0]?.time, end = current.perp?.at(-1)?.time;
    return Number.isSafeInteger(from) && Number.isSafeInteger(end) && from <= end ? { from, end } : null;
  }
  async function load(backfill) {
    const request = ++refreshTicket, data = current, signal = controller.signal;
    const market = span();
    if (!market) return;
    try {
      status.textContent = tr('保存済みの市場記録を照合中…', 'Checking the market archive…');
      const saved = await readCaptures(data.exchange, data.symbol, market.from, market.end);
      if (signal.aborted || request !== refreshTicket) return;
      records = saved;
      loaded = true;
      // The visible replay may be historical. Retrieve its interval marks only
      // when requested and only for a market with at least one captured book.
      if (backfill && hasClosedMarks(data.exchange) && records.some(row => row.book)) {
        const firstBook = records.find(row => row.book).time;
        const lastBook = records.findLast(row => row.book).time;
        const end = Math.min(market.end + bar, Math.floor(Date.now() / bar) * bar, lastBook + bar);
        const updates = [];
        for (let from = Math.max(firstBook, market.from); from < end; from += 300 * bar) {
          const page = await readClosedMarks(data.symbol, from, Math.min(end, from + 300 * bar), { venue: data.exchange, signal });
          if (signal.aborted || request !== refreshTicket) return;
          updates.push(...page);
        }
        // Publish the whole refresh in one transaction. A later page can fail
        // after an earlier page returned a revision to an existing mark.
        await saveCaptures(updates);
        const refreshed = await readCaptures(data.exchange, data.symbol, market.from, market.end);
        if (signal.aborted || request !== refreshTicket) return;
        records = refreshed;
      }
      status.textContent = tr('取得対象期間 ', 'Selected recording period ') + utc(market.from) + ' – ' + utc(market.end + bar) +
        (recording ? tr(' · この画面を開いて記録中', ' · Recording while this view is open') : '');
      render();
      recalculate();
    } catch (e) {
      if (!signal.aborted && request === refreshTicket) {
        status.textContent = tr('市場記録の取得失敗 · ', 'Market archive read failed · ') + e.message;
        render();
        recalculate();
      }
    }
  }
  async function capture() {
    const { exchange, symbol } = current, signal = controller.signal;
    try {
      const row = await recordBoundary(exchange, symbol, signal);
      if (signal.aborted) return;
      latestCapture = row;
      render();
      if (hasClosedMarks(exchange)) {
        // At each observation the interval before the current partial candle
        // has already closed. Never substitute a single mark for the range.
        const end = Math.floor(row.attemptedAt / bar) * bar;
        const marks = await readClosedMarks(symbol, end - bar, end, { venue: exchange, signal });
        signal.throwIfAborted();
        await saveCaptures(marks);
      }
      if (!signal.aborted) await load(false);
    } catch (e) {
      if (!signal.aborted) status.textContent = tr('取得失敗 · ', 'Recording failed · ') + e.message;
    } finally {
      if (!signal.aborted && recording) {
        const now = Date.now();
        timer = setTimeout(capture, Math.ceil((now + 4001) / bar) * bar - 4000 - now);
      }
    }
  }
  refresh.onclick = () => load(true);
  record.onclick = () => {
    clearTimeout(timer);
    controller.abort();
    controller = new AbortController();
    recording = !recording;
    render();
    if (recording) capture();
    else load(false);
  };
  function select(data) {
    if (current === data) return;
    clearTimeout(timer);
    controller?.abort();
    current = data;
    controller = new AbortController();
    recording = false;
    records = [];
    loaded = false;
    latestCapture = undefined;
    status.textContent = '';
    amounts.forEach(input => { input.value = ''; });
    box.hidden = !data || data.mode !== 'live' || !recordsBooks(data.exchange);
    sizes.hidden = data?.exchange === 'bulk';
    if (!box.hidden) { render(); load(false); }
  }
  box.hidden = true;
  return { box, select,
    evidence(asOf) { return !box.hidden && loaded ? recordedEvidence(current.exchange, current.symbol, records, asOf) : null; },
    snapshot() { return records; },
    notionals() { return { notional: amounts[0].value, compareNotional: amounts[1].value }; } };
}
