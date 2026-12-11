import { decimal, numeric, positive, textAmount } from './decimal.js';
import { orderBook } from './book-impact.js';
import { isOrderAsset } from './markets.js';
import { loadVenueMetrics } from './venue-metrics.js';
import { publicMarketFetch } from './public-market-reads.js';

export const bookInterval = 300_000;
const quoteUnits = { bulk: 'USD', pacifica: 'USDC', phoenix: 'USDC' };
export const recordsBooks = venue => Object.hasOwn(quoteUnits, venue);
const price = value => positive(value) && decimal(value, { exact: true }) > 0n;
const closedMarkUrl = 'https://api.pacifica.fi/api/v1/kline/mark';
const nextOpen = time => Math.ceil(time / bookInterval) * bookInterval;

const nsPerMs = 1_000_000n;

// Older BULK records kept only the floored millisecond. Unless the source
// instant was retained, any nanosecond in that millisecond may be the update.
function timelyObservation(venue, book, time) {
  if (!book || !Number.isSafeInteger(book.observedAt) || !Number.isSafeInteger(book.fetchedAt) ||
      book.fetchedAt > time || book.observedAt < time - 5000 || book.observedAt > book.fetchedAt) return null;
  const start = BigInt(book.observedAt) * nsPerMs;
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
      ticker.observedAt <= ticker.fetchedAt) {
    update.markPoint = { value: textAmount(decimal(ticker.markPrice)), observedAt: ticker.observedAt,
      fetchedAt: ticker.fetchedAt, source: ticker.source };
  }
  if (!Number.isSafeInteger(depth?.fetchedAt)) return { ...update, bookGap: 'missing' };
  const { observedAt, observedAtNs, slot, fetchedAt, source } = depth;
  const book = { fetchedAt, source, ...(slot != null && { slot }), ...(observedAt != null && { observedAt }),
    ...(observedAtNs != null && { observedAtNs }) };
  if (!depth.levels) return { ...update, book, bookGap: depth.errorCode ?? 'missing' };
  [book.bids, book.asks] = depth.levels;
  let bookGap;
  if (book.bids[0][0] >= book.asks[0][0]) bookGap = 'crossed';
  else if (!Number.isSafeInteger(observedAt)) bookGap = 'clock';
  else if (!timelyObservation(venue, book, time)) bookGap = 'stale';
  return { ...update, book, bookGap };
}

// Mark klines have their own endpoint. Zero volume is expected for this feed.
// Keep exact decimal high/low bounds on the way to the fixed-point replay.
export async function readClosedMarks(symbol, from, to, { fetcher = publicMarketFetch, signal } = {}) {
  if (!isOrderAsset(symbol) || !Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from % bookInterval ||
      to % bookInterval || from >= to || to > Date.now() || (to - from) / bookInterval > 300)
    throw Error('Invalid closed mark window');
  const url = new URL(closedMarkUrl);
  url.search = new URLSearchParams({ symbol, interval: '5m', start_time: from, end_time: to - 1, limit: 300 });
  const response = await fetcher(url.href, { credentials: 'omit', redirect: 'error', cache: 'no-store',
    referrerPolicy: 'no-referrer', signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(8000)]) : AbortSignal.timeout(8000) });
  if (!response.ok) throw Error('Mark history HTTP ' + response.status);
  const payload = JSON.parse(await response.text(), (key, value, context) =>
    ['o', 'c', 'l', 'h', 'v'].includes(key) && typeof value === 'number' ? context?.source ?? null : value);
  if (payload?.success !== true || !Array.isArray(payload.data)) throw Error('Invalid mark history');
  const fetchedAt = Date.now(), byTime = new Map();
  for (const row of payload.data) {
    const time = row?.t;
    if (!Number.isSafeInteger(time) || time % bookInterval || time < from || time >= to) continue;
    const result = { venue: 'pacifica', symbol, time };
    if (row.s !== symbol || row.i !== '5m' || row.T !== time + bookInterval ||
        ![row.o, row.l, row.c, row.h].every(price) || (!numeric(row.v) || decimal(row.v, { exact: true }) !== 0n) ||
        decimal(row.l) > decimal(row.o) || decimal(row.l) > decimal(row.c) ||
        decimal(row.h) < decimal(row.o) || decimal(row.h) < decimal(row.c)) continue;
    result.mark = { low: textAmount(decimal(row.l)), high: textAmount(decimal(row.h)), source: url.href, fetchedAt };
    byTime.set(time, mergeCapture(byTime.get(time), result));
  }
  return [...byTime.values()];
}

function sameLevels(a, b) {
  return a.length === b.length && a.every(([p, q], i) => p === b[i][0] && q === b[i][1]);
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
    if (oldTime && freshTime && freshTime.first <= oldTime.last && oldTime.first <= freshTime.last) {
      // A legacy millisecond can overlap several distinct newer-format
      // observations. Preserve its full uncertainty for subsequent merges.
      const oldWidth = oldTime.last - oldTime.first, freshWidth = freshTime.last - freshTime.first;
      if (freshWidth > oldWidth || (freshWidth === oldWidth && !result.bookGap && update.bookGap)) result.book = fresh;
      if (result.bookGap || update.bookGap) result.bookGap = result.bookGap || update.bookGap;
      else if (!sameLevels(old.bids, fresh.bids) || !sameLevels(old.asks, fresh.asks)) result.bookGap = 'conflict';
    } else if (!old || (fresh && (freshTime && (!oldTime || freshTime.first > oldTime.last) ||
        !oldTime && !freshTime && fresh.fetchedAt >= old.fetchedAt))) {
      result.book = fresh;
      result.bookSource = update.bookSource ?? result.bookSource;
      result.bookGap = update.bookGap;
    }
  }
  if (update.markPoint && (!result.markPoint || result.markPoint.observedAt < update.markPoint.observedAt))
    result.markPoint = update.markPoint;
  if (update.markConflict || (result.mark && update.mark &&
      (result.mark.low !== update.mark.low || result.mark.high !== update.mark.high))) result.markConflict = true;
  if (update.mark && !result.mark) result.mark = update.mark;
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
  const rows = await loadVenueMetrics(venue, { symbol, signal });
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
