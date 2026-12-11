import { decimal, numeric, positive, textAmount } from './decimal.js';
import { readPhoenixBook } from './phoenix-book.js';
import { orderBook } from './book-impact.js';
import { isOrderAsset } from './markets.js';
import { loadVenueMetrics } from './venue-metrics.js';
import { publicMarketFetch } from './public-market-reads.js';

export const bookInterval = 300_000;
const quoteUnits = { bulk: 'USD', pacifica: 'USDC', phoenix: 'USDC' };
export const recordsBooks = venue => Object.hasOwn(quoteUnits, venue);
const price = value => positive(value) && decimal(value, { exact: true }) > 0n;
export const hasClosedMarks = venue => venue === 'pacifica' || venue === 'phoenix';
const nextOpen = time => Math.ceil(time / bookInterval) * bookInterval;

const nsPerMs = 1_000_000n;

// Older BULK records kept only the floored millisecond. Unless the source
// instant was retained, any nanosecond in that millisecond may be the update.
function timelyObservation(venue, book, time) {
  if (!book || !Number.isSafeInteger(book.observedAt) || !Number.isSafeInteger(book.fetchedAt) ||
      book.fetchedAt > time || book.observedAt < time - 5000 || book.observedAt > book.fetchedAt) return null;
  const start = BigInt(book.observedAt) * nsPerMs;
  if (venue === 'phoenix') {
    // The venue rounds its source clock to seconds. The entire reported second
    // must precede the boundary; receipt also has to complete by the boundary.
    if (book.timeUnit !== 's' || book.observedAt % 1000 || book.observedAt + 1000 > time ||
        !Number.isSafeInteger(book.slot) || book.slot <= 0) return null;
    return { first: start, last: start + 1000n * nsPerMs - 1n };
  }
  if (book.observedAtNs != null) {
    if (typeof book.observedAtNs !== 'string' || !/^\d{1,20}$/.test(book.observedAtNs)) return null;
    const exact = BigInt(book.observedAtNs);
    return exact >= start && exact < start + nsPerMs && exact <= BigInt(book.fetchedAt) * nsPerMs
      ? { first: exact, last: exact } : null;
  }
  const last = venue === 'bulk' ? start + nsPerMs - 1n : start;
  return last <= BigInt(book.fetchedAt) * nsPerMs ? { first: start, last } : null;
}

function checkStoredBook(row) {
  return row?.book && !row.bookGap && !timelyObservation(row.venue, row.book, row.time)
    ? { ...row, bookGap: 'stale' } : row;
}

// The slot of a Phoenix book is useful evidence even without an exchange UTC
// timestamp. The browser's retrieval time cannot establish when the book changed.
export function captureBook(venue, symbol, startedAt, metrics) {
  if (!recordsBooks(venue) || !isOrderAsset(symbol)) throw Error('Unknown book market');
  const time = nextOpen(startedAt);
  const [depth, ticker] = metrics;
  const update = { venue, symbol, time, attemptedAt: startedAt, bookSource: depth?.source };
  if (ticker?.markPrice != null && price(ticker.markPrice) && Number.isSafeInteger(ticker.observedAt) &&
      Number.isSafeInteger(ticker.fetchedAt) && ticker.observedAt <= ticker.fetchedAt &&
      (ticker.observedAtNs == null || (/^\d{1,20}$/.test(ticker.observedAtNs) &&
        BigInt(ticker.observedAtNs) / nsPerMs === BigInt(ticker.observedAt) &&
        BigInt(ticker.observedAtNs) <= BigInt(ticker.fetchedAt) * nsPerMs))) {
    update.markPoint = { value: textAmount(decimal(ticker.markPrice)), observedAt: ticker.observedAt,
      fetchedAt: ticker.fetchedAt, source: ticker.source, ...(ticker.observedAtNs && { observedAtNs: ticker.observedAtNs }) };
  }
  if (!Number.isSafeInteger(depth?.fetchedAt)) return { ...update, bookGap: 'missing' };
  const { observedAt, observedAtNs, slot, fetchedAt, source } = depth;
  const book = { fetchedAt, source, ...(slot != null && { slot }), ...(observedAt != null && { observedAt }),
    ...(observedAtNs != null && { observedAtNs }), ...(depth.timeUnit && { timeUnit: depth.timeUnit }),
    ...(depth.slotIndex != null && { slotIndex: depth.slotIndex }) };
  if (!depth.levels) return { ...update, book, bookGap: depth.errorCode ?? 'missing' };
  [book.bids, book.asks] = depth.levels;
  let bookGap;
  if (book.bids[0][0] >= book.asks[0][0]) bookGap = 'crossed';
  else if (!Number.isSafeInteger(observedAt)) bookGap = 'clock';
  else if (!timelyObservation(venue, book, time)) bookGap = 'stale';
  return { ...update, book, bookGap };
}

// Both endpoints identify the mark series independently of trade prices.
export async function readClosedMarks(symbol, from, to, { venue = 'pacifica', fetcher = publicMarketFetch, signal } = {}) {
  if (!hasClosedMarks(venue) || !isOrderAsset(symbol) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) ||
      from % bookInterval || to % bookInterval || from >= to || to > Date.now() || (to - from) / bookInterval > 300)
    throw Error('Invalid closed mark window');
  const phoenix = venue === 'phoenix';
  const url = new URL(phoenix ? 'https://perp-api.phoenix.trade/v1/candles_v2/' + symbol :
    'https://api.pacifica.fi/api/v1/kline/mark');
  url.search = new URLSearchParams(phoenix ? { timeframe: '5m', from, to, limit: 300, includePartial: false } :
    { symbol, interval: '5m', start_time: from, end_time: to - 1, limit: 300 });
  const response = await fetcher(url.href, { credentials: 'omit', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'no-referrer', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
  if (!response.ok) throw Error('Mark history HTTP ' + response.status);
  const fields = phoenix ? ['markOpen', 'markLow', 'markHigh', 'markClose'] : ['o', 'l', 'h', 'c', 'v'];
  const payload = JSON.parse(await response.text(), (key, value, context) =>
    fields.includes(key) && typeof value === 'number' ? context?.source ?? null : value);
  const data = phoenix ? payload?.bars : payload?.data;
  if (!Array.isArray(data) || (phoenix ? payload.symbol !== symbol || payload.timeframe !== '5m' ||
      payload.from !== from || payload.to !== to || payload.page?.hasMore !== false : payload.success !== true))
    throw Error('Invalid mark history');
  const fetchedAt = Date.now(), byTime = new Map();
  for (const row of data) {
    const time = phoenix ? row?.time : row?.t;
    if (!Number.isSafeInteger(time) || time % bookInterval || time < from || time >= to) continue;
    if (phoenix ? row.isFinal !== true || row.externalSource != null :
        row.s !== symbol || row.i !== '5m' || row.T !== time + bookInterval || !numeric(row.v) || Number(row.v) < 0)
      continue;
    const [open, low, high, close] = fields.slice(0, 4).map(field => row[field]);
    if (![open, low, high, close].every(price) || decimal(low) > decimal(open) || decimal(low) > decimal(close) ||
        decimal(high) < decimal(open) || decimal(high) < decimal(close)) continue;
    const result = { venue, symbol, time, mark: { low: textAmount(decimal(low)), high: textAmount(decimal(high)), source: url.href, fetchedAt } };
    byTime.set(time, mergeCapture(byTime.get(time), result));
  }
  return [...byTime.values()];
}

function sameLevels(a, b) {
  return a.length === b.length && a.every(([p, q], i) => p === b[i][0] && q === b[i][1]);
}

// The freshness window contains at most five source seconds. Retain their
// min/max native coordinates so an out-of-order response cannot hide a clock
// contradiction by first replacing the older book. An omitted index spans
// the entire slot.
function mergePhoenixClocks(previous, update, result) {
  const ranges = new Map();
  const compare = (a, b, aDefault, bDefault) => a[0] - b[0] ||
    (a[1] ?? aDefault) - (b[1] ?? bDefault);
  for (const entry of [previous, update]) {
    if (!entry) continue;
    const { book } = entry;
    const grouped = [...(entry.phoenixClockRanges || [])];
    if (timelyObservation('phoenix', book, result.time)) {
      const coordinate = [book.slot, book.slotIndex ?? null];
      grouped.push({ time: book.observedAt, first: coordinate, last: coordinate });
    }
    for (const range of grouped) {
      const old = ranges.get(range.time);
      if (!old) ranges.set(range.time, { ...range });
      else {
        if (compare(range.first, old.first, -1, -1) < 0) old.first = range.first;
        if (compare(range.last, old.last, Infinity, Infinity) > 0) old.last = range.last;
      }
    }
  }
  if (!ranges.size) return;
  result.phoenixClockRanges = [...ranges.values()].sort((a, b) => a.time - b.time);
  // An identical coordinate stamped with different seconds also has no unique
  // exchange observation time. The uncertainty applies to this boundary.
  if (result.phoenixClockRanges.some((range, i, all) => i &&
      compare(all[i - 1].last, range.first, Infinity, -1) >= 0)) result.bookGap = 'conflict';
}

// Keep the nearest usable observation before the boundary. A repeated source
// timestamp with contradictory levels or a revised mark range cannot prove a replay.
export function mergeCapture(previous, update) {
  const result = { ...previous, venue: update.venue, symbol: update.symbol, time: update.time };
  if (update.attemptedAt != null) {
    result.attemptedAt = Math.max(result.attemptedAt ?? 0, update.attemptedAt);
    const old = result.book, fresh = update.book;
    // A timed rejection is an observation too. A newer crossed or malformed
    // snapshot invalidates an earlier book regardless of response arrival order.
    const oldTime = timelyObservation(update.venue, old, update.time);
    const freshTime = timelyObservation(update.venue, fresh, update.time);
    // Phoenix may emit several complete books in the same UTC second. Compare
    // the native slot/index only inside that second, retaining ambiguity if a
    // source omitted the index within a shared slot.
    let phoenixOrder = 0;
    if (update.venue === 'phoenix' && oldTime && freshTime && old.observedAt === fresh.observedAt) {
      phoenixOrder = fresh.slot - old.slot;
      if (!phoenixOrder && old.slotIndex != null && fresh.slotIndex != null)
        phoenixOrder = fresh.slotIndex - old.slotIndex;
    }
    if (!phoenixOrder && oldTime && freshTime && freshTime.first <= oldTime.last && oldTime.first <= freshTime.last) {
      // A legacy millisecond can overlap several distinct newer-format
      // observations. Preserve its full uncertainty for subsequent merges.
      const oldWidth = oldTime.last - oldTime.first, freshWidth = freshTime.last - freshTime.first;
      const samePhoenixSlot = update.venue === 'phoenix' && old.slot === fresh.slot;
      const oldUnindexed = samePhoenixSlot && old.slotIndex == null;
      const freshUnindexed = samePhoenixSlot && fresh.slotIndex == null;
      if (freshWidth > oldWidth || (freshUnindexed && !oldUnindexed) ||
          (freshWidth === oldWidth && oldUnindexed === freshUnindexed && !result.bookGap && update.bookGap))
        result.book = fresh;
      if (result.bookGap || update.bookGap) result.bookGap = result.bookGap || update.bookGap;
      else if (!sameLevels(old.bids, fresh.bids) || !sameLevels(old.asks, fresh.asks)) result.bookGap = 'conflict';
    } else if (!old || (fresh && (freshTime && (!oldTime || freshTime.first > oldTime.last || phoenixOrder > 0) ||
        !oldTime && !freshTime && fresh.fetchedAt >= old.fetchedAt))) {
      result.book = fresh;
      result.bookSource = update.bookSource ?? result.bookSource;
      result.bookGap = update.bookGap;
    }
  }
  if (update.markPoint && (!result.markPoint || result.markPoint.observedAt < update.markPoint.observedAt ||
      (update.markPoint.observedAt === result.markPoint.observedAt && update.markPoint.observedAtNs &&
        (!result.markPoint.observedAtNs || BigInt(result.markPoint.observedAtNs) < BigInt(update.markPoint.observedAtNs)))))
    result.markPoint = update.markPoint;
  if (update.markConflict || (result.mark && update.mark &&
      (result.mark.low !== update.mark.low || result.mark.high !== update.mark.high))) result.markConflict = true;
  if (update.mark && !result.mark) result.mark = update.mark;
  if (update.venue === 'phoenix') {
    // When an unindexed frame arrives last, indexed updates within the same
    // slot may have already replaced one another. Remember whether their
    // contents differed, so every arrival order retains the same uncertainty.
    const sameSlot = [previous, update].filter(entry => entry?.book && result.book &&
      entry.book.slot === result.book.slot && entry.book.observedAt === result.book.observedAt &&
      timelyObservation('phoenix', entry.book, result.time));
    const [first, second] = sameSlot.map(entry => entry.book);
    const mixed = sameSlot.some(entry => entry.phoenixSlotMixed) || (first && second &&
      (!first.bids || !second.bids || !sameLevels(first.bids, second.bids) || !sameLevels(first.asks, second.asks)));
    if (mixed) {
      result.phoenixSlotMixed = true;
      if (result.book.slotIndex == null) result.bookGap = 'conflict';
    } else delete result.phoenixSlotMixed;
    mergePhoenixClocks(previous, update, result);
  }
  return checkStoredBook(result);
}

let connection;
function archiveDatabase() {
  return connection ??= new Promise((resolve, reject) => {
    const open = indexedDB.open('perp-atlas-public-market-archive', 1);
    open.onupgradeneeded = () => open.result.createObjectStore('observations', { keyPath: ['venue', 'symbol', 'time'] });
    open.onsuccess = () => {
      open.result.onversionchange = () => { open.result.close(); connection = undefined; };
      resolve(open.result);
    };
    open.onerror = () => { connection = undefined; reject(open.error); };
  });
}

export async function saveCaptures(updates) {
  const pending = new Map();
  for (const update of updates) {
    const key = JSON.stringify([update.venue, update.symbol, update.time]);
    pending.set(key, mergeCapture(pending.get(key), update));
  }
  const db = await archiveDatabase();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('observations', 'readwrite'), store = tx.objectStore('observations');
    for (const update of pending.values()) {
      const get = store.get([update.venue, update.symbol, update.time]);
      get.onsuccess = () => store.put(mergeCapture(get.result, update));
    }
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}

export async function readCaptures(venue, symbol, from, to) {
  const db = await archiveDatabase();
  return new Promise((resolve, reject) => {
    const range = IDBKeyRange.bound([venue, symbol, from], [venue, symbol, to]);
    const req = db.transaction('observations').objectStore('observations').getAll(range);
    req.onsuccess = () => resolve(req.result.map(checkStoredBook));
    req.onerror = () => reject(req.error);
  });
}

export async function recordBoundary(venue, symbol, signal) {
  const startedAt = Date.now();
  const rows = venue === 'phoenix' ? [await readPhoenixBook(symbol, nextOpen(startedAt), signal)] :
    await loadVenueMetrics(venue, { symbol, signal });
  signal?.throwIfAborted();
  const update = captureBook(venue, symbol, startedAt, rows);
  await saveCaptures([update]);
  return update;
}

export function recordedEvidence(venue, symbol, records, asOf) {
  const rows = new Map();
  for (const row of records) {
    if (row.venue !== venue || row.symbol !== symbol || row.time > asOf) continue;
    const values = { time: row.time };
    if (row.book && !checkStoredBook(row).bookGap) Object.assign(values, { bids: row.book.bids, asks: row.book.asks });
    if (row.mark && !row.markConflict && row.time + bookInterval <= asOf)
      Object.assign(values, { markLow: row.mark.low, markHigh: row.mark.high });
    rows.set(row.time, values);
  }
  return { venue, symbol, rows, quote: quoteUnits[venue], source: venue + ' · ' + symbol, automatic: true };
}

// Retain the observed rows and their gaps in the saved plan even if a later
// archive refresh receives a revision. Encode fixed-point levels losslessly.
export function encodeRecordedBooks(venue, symbol, asOf, records) {
  const rows = records.filter(row => row.time <= asOf);
  return JSON.stringify({version:1,venue,symbol,asOf,rows}, (_, value) =>
    typeof value === 'bigint' ? textAmount(value) : value);
}

export function restoreRecordedBooks(text, venue, symbol, asOf) {
  const file = JSON.parse(text);
  if (file?.version !== 1 || file.venue !== venue || file.symbol !== symbol || file.asOf !== asOf ||
      !recordsBooks(venue) || !isOrderAsset(symbol) || !Array.isArray(file.rows)) throw Error('book archive');
  const seen = new Set();
  for (const row of file.rows) {
    if (row?.venue !== venue || row.symbol !== symbol || !Number.isSafeInteger(row.time) ||
        row.time < 0 || row.time > asOf || row.time % bookInterval || seen.has(row.time)) throw Error('book interval');
    seen.add(row.time);
    if (row.book?.bids || row.book?.asks) {
      const sides = orderBook([row.book.bids,row.book.asks], level => level);
      if (!sides) throw Error('book levels');
      [row.book.bids,row.book.asks] = sides;
    }
  }
  return recordedEvidence(venue,symbol,file.rows,asOf);
}
