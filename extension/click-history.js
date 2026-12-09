import { decimal, displayValue } from './decimal.js';
import { historyKey, storedHistory } from './review-history.js';
import { closedBy, reconstructPositions } from './review.js';

// Never join across quote currencies or match symbol prefixes. The BULK and
// GMTrade routes use BASE-USD while the extension passes the base symbol.
const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
function marketKey(venue, symbol) {
  if (!venues.has(venue) || typeof symbol !== 'string') return null;
  const base = venue === 'bulk' || venue === 'gmtrade' ? symbol.replace(/-USD$/, '') : symbol;
  return /^[A-Z0-9]{1,16}$/.test(base) ? venue + '/' + base : null;
}

// The worker cannot read the journal's localStorage. Store only the fields
// required for local verification, never the wallet, subaccount or raw ledger.
// Keep open legs as ambiguity checks (e.g. the second leg of a reversal).
export function indexClickHistory(history) {
  const index = new Map(), scopes = new Map();
  if (history.mode === 'demo') return index;
  const { closed, open } = reconstructPositions(history);
  for (const p of [...closed, ...open]) {
    const key = marketKey(p.venue, p.symbol);
    if (!key || p.account === 'demo') continue;
    const scope = JSON.stringify([p.account, p.subaccount, p.symbol]);
    if (scopes.has(key) && scopes.get(key) !== scope) {
      // The page supplies no verified account. Never pool different accounts
      // or double-count two imports under alias symbols.
      index.delete(key);
      continue;
    }
    if (!scopes.has(key)) {
      scopes.set(key, scope);
      index.set(key, []);
    }
    const rows = index.get(key);
    if (!rows) continue;
    const fills = p.events.filter(e => e.type === 'fill').map(e => ({
      id: e.id, orderId: e.orderId, time: e.time, fractional: Boolean(e.subMs),
      price: Number(e.price), quantity: Number(e.quantity),
    }));
    if (p.closedAt == null) rows.push({ fills });
    else rows.push({
      fills, side: p.side, entry: p.avgEntry, exit: p.avgExit, quantity: p.entryQty,
      net: p.netExact, openedAt: p.openedAt, closedAt: p.closedAt,
      openedAfterMs: p.openedAfterMs, closedAfterMs: p.closedAfterMs,
    });
  }
  return index;
}

function matchPosition(rows, { id, idKind, time, side, entry, exit, price, quantity, pnl }, now) {
  // Order and fill sequences can overlap. Never reinterpret an identifier
  // from an unknown column, or fall back to the time if it contradicts the ID.
  if (id != null || idKind != null) {
    if (typeof id !== 'string' || !id.trim() || id.length > 160 ||
        (idKind !== 'order' && idKind !== 'fill')) return;
  }
  if (time != null && !Number.isSafeInteger(time)) return;
  // Millisecond coincidences alone are weak evidence. Require a direction
  // and at least two agreeing economic fields including an execution price.
  const corroborated = Number.isFinite(entry) && Number.isFinite(exit) ||
    Number.isFinite(quantity) && [price, entry, exit].some(Number.isFinite);
  if (id == null && (time == null || side == null || !corroborated)) return;
  const identifier = e => id === (idKind === 'order' ? e.orderId : e.id);
  let candidate;
  for (const row of rows) {
    const matches = id != null ? row.fills.some(identifier) : row.fills.some(e => e.time === time);
    if (!matches) continue;
    if (candidate) return;
    candidate = row;
  }
  if (!candidate || !closedBy(candidate, now)) return;
  const p = candidate;
  // Check the same execution, not an ID on one fill and a price on another.
  if (!p.fills.some(e => (id == null || identifier(e)) &&
      (time == null || (e.time === time && !e.fractional)) &&
      (price == null || (e.price === price && (quantity == null || e.quantity === quantity))))) return;
  if ((side != null && side !== p.side) || (entry != null && entry !== p.entry) ||
      (exit != null && exit !== p.exit) || (price == null && quantity != null && quantity !== p.quantity) ||
      (pnl != null && pnl !== Number(p.net))) return;
  // Allowlist the only fields the isolated panel and the exit replay need.
  return {
    side: p.side, entry: p.entry, exit: p.exit, quantity: p.quantity, net: Number(p.net),
    openedAt: p.openedAt, closedAt: p.closedAt, simple: p.fills.length === 2,
    ...(p.openedAfterMs && { openedAfterMs: true }), ...(p.closedAfterMs && { closedAfterMs: true }),
  };
}

export function clickSummary(rows, evidence = {}, now = Date.now()) {
  if (!rows?.length) return null;
  let count = 0, wins = 0, net = 0n;
  // The journal emits newest closes first. Exact IDs can refer to an older
  // position, so uniqueness must still be checked against all imported fills.
  for (const row of rows) {
    if (!closedBy(row, now)) continue;
    const amount = decimal(row.net);
    if (amount > 0n) wins++;
    net += amount;
    if (++count === 100) break;
  }
  if (!count) return null;
  const matched = matchPosition(rows, evidence ?? {}, now);
  return { count, wins, net: displayValue(net), ...(matched && { matched }) };
}

const installed = () => globalThis.location?.protocol === 'chrome-extension:' && globalThis.chrome?.runtime?.id;
function transaction(mode, run) {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open('perp-atlas-click-history', 1);
    req.onupgradeneeded = () => req.result.createObjectStore('markets');
    req.onerror = () => reject(req.error);
    req.onsuccess = () => {
      const db = req.result;
      let tx;
      try {
        tx = db.transaction('markets', mode);
        const result = run(tx.objectStore('markets'));
        tx.oncomplete = () => resolve(result?.result);
        tx.onabort = () => reject(tx.error);
      } catch (error) {
        tx?.abort();
        reject(error);
      } finally {
        db.close();
      }
    };
  });
}

function replaceIndex(index = []) {
  return transaction('readwrite', store => {
    store.clear();
    for (const [market, rows] of index) store.put(rows, market);
  });
}

// Called inside the existing journal write lock. Invalidate first so even a
// tab closing after a deletion cannot leave an older projection available.
export async function writeReviewHistory(history) {
  const raw = JSON.stringify(history);
  if (installed()) await replaceIndex();
  localStorage.setItem(historyKey, raw);
  if (installed() && history.events.length) {
    try { await replaceIndex(indexClickHistory(history)); }
    catch { /* The journal is saved. A subsequent live dashboard load retries. */ }
  }
}

// Upgrade pre-index imports and handle storage events from older dashboard
// versions. Always read under the same lock as imports and deletions.
export async function syncClickHistory() {
  if (!installed()) return;
  try {
    await navigator.locks.request(historyKey, async () => {
      let index;
      try { index = indexClickHistory(storedHistory()); }
      catch { /* Invalid or incomplete history must clear the previous index. */ }
      await replaceIndex(index);
    });
  } catch { /* The optional index must not interrupt the dashboard. */ }
}

export async function clickHistory(venue, symbol, evidence = {}) {
  const key = marketKey(venue, symbol);
  if (!key || !installed()) return null;
  try {
    return await navigator.locks.request(historyKey, { mode: 'shared' }, async () =>
      clickSummary(await transaction('readonly', store => store.get(key)), evidence));
  } catch {
    return null;
  }
}
