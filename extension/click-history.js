import { reviewUsd } from './review-money.js';
import { decimal, displayValue, textAmount } from './decimal.js';
import { historyKey, historyRevisionKey, loadStoredHistory, useCommittedHistory, reviewPositions } from './review-history.js';
import { saveJournal } from './journal-db.js';
import { tr } from './i18n.js';
import { closedBy, fileLane } from './review.js';
import { gmtradeDisplayOrder } from './gmtrade-order.js';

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
export function indexClickHistory(history, closedRows) {
  const index = new Map(), scopes = new Map();
  if (history.mode === 'demo') return index;
  const { closed, open } = reviewPositions(history);
  // Overlapping GMTrade positions can have several executions in one second.
  // Retain only the sort rank, never the signatures or indexer identifiers.
  const gmOrder = new Map(closed.filter(p => p.native && p.venue === 'gmtrade')
    .flatMap(p => p.events).sort(gmtradeDisplayOrder)
    .map((event, rank) => [event, rank]));
  for (const p of [...closed, ...open]) {
    const key = marketKey(p.venue, p.symbol);
    if (!key || p.account === 'demo') continue;
    const scope = JSON.stringify([p.account, p.subaccount, p.symbol, Boolean(p.native), p.market, ...fileLane(p)]);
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
    const candleOnly = p.native && p.venue !== 'phoenix';
    const fills = candleOnly ? candleLegs(p, gmOrder) : p.events.filter(e => e.type === 'fill').map(e => ({
      id: e.id, orderId: e.orderId, time: e.time, fractional: Boolean(e.subMs),
      price: e.price, quantity: e.quantity, action: e.action, positionSide: p.side,
    }));
    if (p.closedAt == null) rows.push({ fills });
    else {
      const row = {
        fills, side: p.side, entry: p.avgEntry, exit: p.avgExit, quantity: p.entryQty,
        ...(candleOnly && { candleOnly: true }),
        net: p.netExact, openedAt: p.openedAt, closedAt: p.closedAt,
        ...(p.native && p.venue === 'gmtrade' && { tradeNet: p.tradeNetExact ?? null }),
        openedAfterMs: p.openedAfterMs, closedAfterMs: p.closedAfterMs,
      };
      rows.push(row);
      // The full position never goes into the worker's index.
      closedRows?.set(row, p);
    }
  }
  return index;
}

// Jupiter reports USD deltas. GMTrade distinguishes trade results from
// settled wallet P&L. Neither should be matched against a linear order row.
function candleLegs(p, gmOrder) {
  return p.events.flatMap(e => {
    const leg = { time: e.time, positionSide: p.side, action: e.action };
    if (e.type === 'usdFill') return [{ ...leg, price: e.price, sizeUsd: e.sizeUsd }];
    if (e.type !== 'gmtrade' || e.action === '担保等の変更') return [];
    if (!e.quantitySol) {
      if (!['BTC','ETH'].includes(p.symbol) || e.afterUsd == null || e.beforeUsd == null) return [];
      const delta = decimal(e.afterUsd) - decimal(e.beforeUsd);
      if (!delta) return [];
      return [{ ...leg, action: e.action === '最終決済' ? '決済' : e.action,
        rank: gmOrder.get(e), sizeUsd:textAmount(delta < 0n ? -delta : delta) }];
    }
    return [{ ...leg, action: e.action === '最終決済' ? '決済' : e.action,
      rank: gmOrder.get(e), quantity: e.quantitySol, price: e.executionUsd }];
  });
}

// Use canonical events, including exact decimals, fractional times and costs.
// A replacement account can have identical public fills and order IDs.
async function positionKey(position) {
  const bytes = new TextEncoder().encode(JSON.stringify([position.id, position.events,
    ...(position.native ? [position.netExact, position.costExact] : []),
    ...(position.tradeNetExact != null ? [position.tradeNetExact, position.tradeCostExact] : [])]));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, n => n.toString(16).padStart(2, '0')).join('');
}

export async function keyedClickHistory(history) {
  const closedRows = new Map();
  const index = indexClickHistory(history, closedRows);
  // Bound in-flight digests even for a 30,000-event import.
  for (const rows of index.values()) {
    for (let i = 0; i < rows.length; i += 128) {
      await Promise.all(rows.slice(i, i + 128).map(async row => {
        if (closedRows.has(row)) row.matchKey = await positionKey(closedRows.get(row));
      }));
    }
  }
  return index;
}

// The dashboard independently rebuilds the unique market scope and verifies
// the exact position against the current journal before selecting its account.
export async function resolveClickPosition(history, { venue, symbol, openedAt, closedAt, matchKey }, now = Date.now()) {
  const closedRows = new Map();
  const rows = indexClickHistory(history, closedRows).get(marketKey(venue, symbol));
  for (const row of rows ?? []) {
    if (row.openedAt !== openedAt || row.closedAt !== closedAt || !closedBy(row, now)) continue;
    const position = closedRows.get(row);
    if (await positionKey(position) === matchKey) return position;
  }
  return null;
}

const opening = e => e.action === '新規' || e.action === '増玉';

// Orders and positions can display the total filled size and weighted price
// of several executions. Cross-multiply to avoid rounding the average.
function matchesTotal(fills, quantity, price) {
  if (!fills.length) return false;
  let size = 0n, value = 0n;
  for (const e of fills) {
    if (opening(e) !== opening(fills[0])) return false;
    const units = decimal(e.quantity);
    size += units;
    if (price != null) value += units * decimal(e.price);
  }
  return (quantity == null || size === decimal(quantity)) && (price == null || value === size * decimal(price));
}

function matchPosition(rows, { id, idKind, time, side, entry, exit, price, quantity, pnl }, now) {
  // Order and fill sequences can overlap. Never reinterpret an identifier
  // from an unknown column, or fall back to the time if it contradicts the ID.
  if (id != null || idKind != null) {
    if (typeof id !== 'string' || !id.trim() || id.length > 160 ||
        (idKind !== 'order' && idKind !== 'fill')) return;
  }
  if (time != null && !Number.isSafeInteger(time)) return;
  if ([quantity, price, entry, exit, pnl].some(value => value != null && !Number.isFinite(value))) return;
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
  if (!candidate || candidate.candleOnly || !closedBy(candidate, now)) return;
  const p = candidate;
  // Check the same execution, not an ID on one fill and a price on another.
  // A fill ID still identifies a single leg when the venue omits its price.
  const fills = id == null ? p.fills : p.fills.filter(identifier);
  const sameTime = e => time == null || (e.time === time && !e.fractional);
  if (!fills.some(sameTime)) return;
  const positionSize = id == null && price == null ? quantity : null;
  const execution = fills.some(e => sameTime(e) && (price == null || decimal(e.price) === decimal(price)) &&
    (positionSize != null || quantity == null || decimal(e.quantity) === decimal(quantity)));
  if (idKind === 'order' && (!execution || (price == null && quantity != null))) {
    if (!matchesTotal(fills, quantity, price)) return;
  } else if (!execution) return;
  if ((side != null && side !== p.side) || (pnl != null && decimal(pnl) !== decimal(p.net))) return;
  if (p.fills[0].action) {
    if ((entry != null || positionSize != null) && !matchesTotal(p.fills.filter(opening), positionSize, entry)) return;
    if (exit != null && !matchesTotal(p.fills.filter(e => !opening(e)), null, exit)) return;
  } else {
    // The old index has only numeric position totals. It can still render
    // its summary but cannot supply a link until the journal rebuilds it.
    if (p.matchKey || (positionSize != null && positionSize !== p.quantity) ||
        (entry != null && entry !== p.entry) || (exit != null && exit !== p.exit)) return;
  }
  return p;
}

// Allowlist the only fields the isolated panel and the exit replay need.
function publicTrade(p) {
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
    if (!closedBy(row, now) || row.net == null) continue;
    const amount = decimal(row.net);
    if (amount > 0n) wins++;
    net += amount;
    if (++count === 100) break;
  }
  if (!count) return null;
  const row = matchPosition(rows, evidence ?? {}, now);
  return { count, wins, net: displayValue(net), netLabel: reviewUsd(textAmount(net)), ...(row && { matched: publicTrade(row) }),
    ...(row?.matchKey && { matchKey: row.matchKey, matchedNetLabel: reviewUsd(row.net) }) };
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

// All journal rows and discarded plan receipts commit together. The marker
// invalidates explanations immediately, including in other open dashboards.
export async function writeReviewHistory(history, stillCurrent, discardReceipts, previous, { scan, deletePages, erase } = {}) {
  if (history.mode === 'demo') throw Error(tr('デモ履歴はライブ口座に保存できません。', 'Demo history cannot be saved to a live account.'));
  if (stillCurrent && !stillCurrent()) throw Error(tr('取込対象が変わりました。再取得してください。', 'Import selection changed. Reload the history.'));
  const old = previous ?? await loadStoredHistory();
  history = { ...history, revision: history.revision && history.revision !== old.revision ? history.revision : crypto.randomUUID() };
  if (installed()) await replaceIndex();
  const pending = 'pending/' + crypto.randomUUID();
  // The marker is tiny even for histories larger than the localStorage quota.
  localStorage.setItem(historyRevisionKey, pending);
  try {
    history.accountRevisions = await saveJournal(history, { expected: old.revision, valid: stillCurrent, discardReceipts, scan, deletePages, erase });
  } catch (error) {
    if (localStorage.getItem(historyRevisionKey) === pending)
      localStorage.setItem(historyRevisionKey, JSON.stringify((await loadStoredHistory()).revision));
    if (installed()) {
      try { await replaceIndex(await keyedClickHistory(await loadStoredHistory())); } catch { /* Remain invalidated. */ }
    }
    if (error.name === 'QuotaExceededError') throw Error(tr('端末の保存容量が不足しています。空き容量を確認してください。', 'Not enough local storage. Check available space.'));
    throw error;
  }
  useCommittedHistory(history);
  localStorage.setItem(historyRevisionKey, JSON.stringify(history.revision));
  if (installed() && (history.events.length || history.nativePositions?.length)) {
    try { await replaceIndex(await keyedClickHistory(history)); }
    catch { /* A subsequent live dashboard load retries. */ }
  }
  return history;
}

// Upgrade pre-index imports and handle storage events from older dashboard
// versions. Always read under the same lock as imports and deletions.
export async function syncClickHistory() {
  if (!installed()) return;
  try {
    await navigator.locks.request(historyKey, async () => {
      let index;
      try { index = await keyedClickHistory(await loadStoredHistory()); }
      catch { /* Invalid or incomplete history must clear the previous index. */ }
      await replaceIndex(index);
    });
  } catch { /* The optional index must not interrupt the dashboard. */ }
}

async function withMarketRows(venue, symbol, read) {
  const key = marketKey(venue, symbol);
  if (!key || !installed()) return null;
  try {
    return await navigator.locks.request(historyKey, { mode: 'shared' }, async () =>
      read(await transaction('readonly', store => store.get(key))));
  } catch {
    return null;
  }
}

export function clickHistory(venue, symbol, evidence = {}) {
  return withMarketRows(venue, symbol, rows => clickSummary(rows, evidence));
}

export function clickReviewTarget(venue, { symbol, matchKey, evidence }) {
  if (typeof matchKey !== 'string' || !/^[a-f0-9]{64}$/.test(matchKey) ||
      typeof symbol !== 'string' || !/^[A-Z0-9]{1,16}$/.test(symbol)) return null;
  return withMarketRows(venue, symbol, rows => {
    if (!rows?.length) return null;
    const now = Date.now();
    // A candle supplies an exact key. A native history row must also still
    // match the independent evidence from the exchange's selected row.
    const row = evidence === undefined ? rows.find(r => r.matchKey === matchKey) : matchPosition(rows, evidence, now);
    if (row?.matchKey !== matchKey || !closedBy(row, now)) return null;
    return { venue, symbol, matchKey, openedAt: row.openedAt, closedAt: row.closedAt };
  });
}

// The journal returns completed positions newest first, followed by the open
// position. Walking in execution order also preserves sub-ms ties and keeps
// both legs of a reversal together. A candle is [start, end), even at midnight.
export function candleActivity(rows, start, end, now = Date.now()) {
  if (!rows?.length || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 0 || start >= end || end > now || end - start > 86_400_000) return null;
  const legs = [];
  let closes = 0, net = 0n, tradeCloses = 0, tradeGrossOnly = 0, tradeNet = 0n;
  const ordered = [...rows.filter(row => row.closedAt != null).reverse(), ...rows.filter(row => row.closedAt == null)];
  for (const row of ordered) {
    // Pre-0.21 GMTrade BTC/ETH indexes omitted USD-only legs. An empty
    // legacy index is not proof of zero fills. Dashboard sync replaces it.
    if (row.candleOnly && !row.fills.length) return null;
    for (const fill of row.fills) {
      // Old indexes lack leg types. Never guess direction from a price or
      // assume that an absence of usable data means zero executions.
      if (!fill.action || !fill.positionSide) return null;
      if (fill.time < start || fill.time >= end) continue;
      const close = fill.action === '決済' && row.closedAt === fill.time;
      if (close && row.net != null) {
        closes++;
        net += decimal(row.net);
      } else if (close && Object.hasOwn(row, 'tradeNet')) {
        if (row.tradeNet == null) tradeGrossOnly++;
        else {
          tradeCloses++;
          tradeNet += decimal(row.tradeNet);
        }
      }
      legs.push({ fill, row, close });
    }
  }
  // Opposing Jupiter positions and different GMTrade pools can overlap.
  // Stable ties preserve the ledger's reversal order.
  legs.sort((a, b) => a.fill.time - b.fill.time || (a.fill.rank ?? 0) - (b.fill.rank ?? 0));
  const items = legs.slice(0, 12).map(({ fill, row, close }) => ({
    time: fill.time, action: fill.action, side: fill.positionSide, price: Number(fill.price) > 0 ? Number(fill.price) : null,
    ...(fill.sizeUsd != null ? { sizeUsd: Number(fill.sizeUsd) } : { quantity: Number(fill.quantity) }),
    ...(close && (row.tradeNet != null ? {
      tradeNet: Number(row.tradeNet), tradeNetLabel: reviewUsd(row.tradeNet), matchKey: row.matchKey,
    } : row.net == null ? { unverifiedNet: true, matchKey: row.matchKey }
      : { net: Number(row.net), netLabel: reviewUsd(row.net), matchKey: row.matchKey })),
  }));
  return { count: legs.length, items, closes, net: closes ? displayValue(net) : null,
    ...(closes && { netLabel: reviewUsd(textAmount(net)) }),
    ...(tradeCloses && { tradeCloses, tradeGrossOnly, tradeNet: displayValue(tradeNet), tradeNetLabel: reviewUsd(textAmount(tradeNet)) }) };
}

export function clickCandleActivity(venue, start, end, symbol = 'SOL') {
  return withMarketRows(venue, symbol, rows => candleActivity(rows, start, end));
}
