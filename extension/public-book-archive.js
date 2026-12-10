import { decimal, numeric, positive, textAmount } from './decimal.js';
import { isOrderAsset } from './markets.js';
import { loadVenueMetrics } from './venue-metrics.js';

export const bookInterval = 300_000;
const quoteUnits = { bulk: 'USD', pacifica: 'USDC', phoenix: 'USDC' };
export const recordsBooks = venue => Object.hasOwn(quoteUnits, venue);
const price = value => positive(value) && decimal(value, { exact: true }) > 0n;
const closedMarkUrl = 'https://api.pacifica.fi/api/v1/kline/mark';
const nextOpen = time => Math.ceil(time / bookInterval) * bookInterval;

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
  if (!depth?.levels || !Number.isSafeInteger(depth.fetchedAt)) return { ...update, bookGap: depth?.errorCode === 'crossed' ? 'crossed' : 'missing' };
  const [bids, asks] = depth.levels;
  const { observedAt, slot, fetchedAt, source } = depth;
  const book = { bids, asks, fetchedAt, source, ...(slot != null && { slot }), ...(observedAt != null && { observedAt }) };
  let bookGap;
  if (bids[0][0] >= asks[0][0]) bookGap = 'crossed';
  else if (!Number.isSafeInteger(observedAt)) bookGap = 'clock';
  else if (observedAt > fetchedAt || fetchedAt > time || observedAt < time - 5000) bookGap = 'stale';
  return { ...update, book, bookGap };
}

// Mark klines have their own endpoint. Zero volume is expected for this feed.
// Keep exact decimal high/low bounds on the way to the fixed-point replay.
export async function readClosedMarks(symbol, from, to, fetcher = fetch, signal) {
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
    result.bookSource = update.bookSource ?? result.bookSource;
    const old = result.book, fresh = update.book;
    const oldTimely = old && (!result.bookGap || result.bookGap === 'conflict');
    const freshTimely = fresh && (!update.bookGap || update.bookGap === 'conflict');
    if (oldTimely && freshTimely && old.observedAt === fresh.observedAt) {
      if (update.bookGap === 'conflict' || !sameLevels(old.bids, fresh.bids) || !sameLevels(old.asks, fresh.asks))
        result.bookGap = 'conflict';
    } else if (!old || (freshTimely && (!oldTimely || fresh.observedAt > old.observedAt)) ||
        (!oldTimely && fresh && fresh.fetchedAt > old.fetchedAt)) {
      result.book = fresh;
      result.bookGap = update.bookGap;
    }
  }
  if (update.markPoint && (!result.markPoint || result.markPoint.observedAt < update.markPoint.observedAt))
    result.markPoint = update.markPoint;
  if (update.markConflict || (result.mark && update.mark &&
      (result.mark.low !== update.mark.low || result.mark.high !== update.mark.high))) result.markConflict = true;
  if (update.mark && !result.mark) result.mark = update.mark;
  return result;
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
    req.onsuccess = () => resolve(req.result);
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
    if (row.book && !row.bookGap) Object.assign(values, { bids: row.book.bids, asks: row.book.asks });
    if (row.mark && !row.markConflict && row.time + bookInterval <= asOf)
      Object.assign(values, { markLow: row.mark.low, markHigh: row.mark.high });
    rows.set(row.time, values);
  }
  return { venue, symbol, rows, quote: quoteUnits[venue], source: venue + ' · ' + symbol, automatic: true };
}
