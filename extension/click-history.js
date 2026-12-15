import { isOrderAsset } from './markets.js';
import { reviewUsd } from './review-money.js';
import { decimal, displayValue, numeric, textAmount } from './decimal.js';
import { historyKey, historyRevisionKey, loadStoredHistory, useCommittedHistory, reviewPositions } from './review-history.js';
import { readJournal, saveJournal } from './journal-db.js';
import { initializeDerived, readClickProjection, readVenueClickProjection } from './derived-history.js';
import { tr } from './i18n.js';
import { closedBy, fileLane } from './review.js';
import { gmtradeDisplayOrder } from './gmtrade-order.js';
import './trade-trends.js';

// Never join across quote currencies or match symbol prefixes. The BULK and
// GMTrade routes use BASE-USD while the extension passes the base symbol.
const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
export function marketKey(venue, symbol) {
  if (!venues.has(venue) || typeof symbol !== 'string') return null;
  const base = venue === 'bulk' || venue === 'gmtrade' ? symbol.replace(/-USD$/, '') : symbol;
  return isOrderAsset(base) ? venue + '/' + base : null;
}

// Keep only the fields needed to verify the clicked row in the worker projection.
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
const nativeSources = new WeakMap();
function candleLegs(p, gmOrder) {
  return p.events.flatMap(e => {
    const leg = { time: e.time, positionSide: p.side, action: e.action, symbol: p.symbol,
      gross: e.gross ?? e.pnl, reportedFee: e.reportedFee };
    function filled(fields) {
      const fill = { ...leg, ...fields };
      nativeSources.set(fill, e);
      return [fill];
    }
    if (e.type === 'usdFill') return filled({ price: e.price, sizeUsd: e.sizeUsd });
    if (e.type !== 'gmtrade' || e.action === '担保等の変更') return [];
    if (!e.quantitySol) {
      if (!isOrderAsset(p.symbol) || p.symbol === 'SOL' || e.afterUsd == null || e.beforeUsd == null) return [];
      const delta = decimal(e.afterUsd) - decimal(e.beforeUsd);
      if (!delta) return [];
      return filled({ action: e.action === '最終決済' ? '決済' : e.action,
        rank: gmOrder.get(e), sizeUsd:textAmount(delta < 0n ? -delta : delta) });
    }
    const usd = numeric(e.afterUsd) && numeric(e.beforeUsd) ? decimal(e.afterUsd) - decimal(e.beforeUsd) : null;
    return filled({ action: e.action === '最終決済' ? '決済' : e.action, rank: gmOrder.get(e),
      nativeSizeUsd: usd == null ? null : textAmount(usd < 0n ? -usd : usd), quantity: e.quantitySol, price: e.executionUsd });
  });
}

// Use canonical events, including exact decimals, fractional times and costs.
// A replacement account can have identical public fills and order IDs.
async function digest(text) {
  const bytes = new TextEncoder().encode(text);
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(hash, n => n.toString(16).padStart(2, '0')).join('');
}
async function positionKey(position) {
  return digest(JSON.stringify([position.id, position.events,
    ...(position.native ? [position.netExact, position.costExact] : []),
    ...(position.tradeNetExact != null ? [position.tradeNetExact, position.tradeCostExact] : [])]));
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
  const nativeLegs = Array.from(index.values()).flatMap(rows => rows.flatMap(r => r.fills.filter(leg => nativeSources.has(leg))));
  for (let i = 0; i < nativeLegs.length; i += 128) {
    await Promise.all(nativeLegs.slice(i, i + 128).map(async leg => {
      const e = nativeSources.get(leg);
      // Native transaction and order references stay out of the projection.
      for (const [key, id] of [['idHash', e.id], ['orderHash', e.order], ['positionHash', e.position],
        ['scopedTradeHash', e.position && e.tradeId && JSON.stringify([e.position,e.tradeId])]])
        if (id) leg[key] = await digest(id);
    }));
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

// Use the denomination and original digits printed in the clicked native
// history row. A USD notional is never evidence of a token quantity.
function nativeMatch(row, evidence, fills) {
  const { nativeAmounts, side, entry, exit, id, time } = evidence;
  if (!nativeAmounts || typeof nativeAmounts !== 'object' || Array.isArray(nativeAmounts) ||
      (side != null && side !== row.side) || entry != null || exit != null) return;
  const fields = Object.entries(nativeAmounts);
  if (!fields.length || fields.some(([key, val]) => !['size','filled','notional','price','realized','fee'].includes(key) ||
      !Array.isArray(val) || typeof val[0] !== 'string' || !/^[+-]?\d{1,40}(?:\.\d{1,30})?$/.test(val[0]))) return;
  if (id == null && (side == null || time == null || !Object.hasOwn(nativeAmounts, 'price') ||
      !['size','filled','notional'].some(k => Object.hasOwn(nativeAmounts, k)))) return;
  const matching = fills.filter(f => (time == null || time === f.time) && fields.every(([key, [value, unit]]) => {
    let expected;
    if (key === 'size' || key === 'filled') expected = unit === 'USD' ? f.sizeUsd ?? f.nativeSizeUsd : unit === f.symbol ? f.quantity : null;
    if (key === 'notional' && unit === 'USD') expected = f.sizeUsd ?? f.nativeSizeUsd;
    if (key === 'price' && (unit === 'USD' || unit == null)) expected = f.price;
    if (key === 'realized' && unit === 'USD') expected = f.gross;
    if (key === 'fee' && unit === 'USD') expected = f.reportedFee;
    return numeric(expected) && decimal(value) === decimal(expected);
  }));
  return matching.length === 1 ? row : undefined;
}

function sameIdentifier(e, evidence) {
  const { idKind, id } = evidence;
  if (e.idHash) return idKind === 'order' ? e.orderHash != null && evidence.idHash === e.orderHash :
    evidence.idHash === e.idHash || (e.scopedTradeHash != null && evidence.scopedTradeHash === e.scopedTradeHash);
  return id === (idKind === 'order' ? e.orderId : e.id);
}

function matchPosition(rows, evidence, now) {
  const { id, idKind, time, side, entry, exit, price, quantity, pnl } = evidence;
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
  if (id == null && (time == null || side == null || (!corroborated && !evidence.nativeAmounts))) return;
  const identifier = e => sameIdentifier(e, evidence);
  let candidate;
  for (const row of rows) {
    const matches = row.fills.some(e => (evidence.positionAddress == null ||
      (evidence.positionHash != null && evidence.positionHash === e.positionHash)) &&
      (id != null ? identifier(e) : e.time === time));
    if (!matches) continue;
    if (candidate) return;
    candidate = row;
  }
  if (!candidate || !closedBy(candidate, now)) return;
  if (candidate.candleOnly) return nativeMatch(candidate, evidence, id == null ? candidate.fills : candidate.fills.filter(identifier));
  if (id == null && !corroborated) return;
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
  if ((side != null && side !== p.side) || (pnl != null && (!numeric(p.net) || decimal(pnl) !== decimal(p.net)))) return;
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
    side: p.side, entry: p.entry, exit: p.exit, quantity: p.quantity, net: p.net == null ? null : Number(p.net),
    ...(Object.hasOwn(p, 'tradeNet') && { tradeNet: p.tradeNet == null ? null : Number(p.tradeNet) }),
    openedAt: p.openedAt, closedAt: p.closedAt, simple: !p.candleOnly && p.fills.length === 2,
    ...(p.openedAfterMs && { openedAfterMs: true }), ...(p.closedAfterMs && { closedAfterMs: true }),
  };
}

// A clicked order can contain several fills. Recover a missing timestamp
// only when all matching legs agree. An entry must never inherit its exit.
function fillTime(row, evidence) {
  if (evidence.time != null || evidence.id == null) return null;
  const times = new Set(row.fills.filter(e => sameIdentifier(e, evidence)).map(e => e.time));
  return times.size === 1 ? [...times][0] : null;
}

export function clickSummary(rows, evidence = {}, now = Date.now(), { recent, selected, review, symbol } = {}) {
  if (!rows?.length) return null;
  const latest = [];
  let count = 0, wins = 0, net = 0n;
  // The journal emits newest closes first. Exact IDs can refer to an older
  // position, so uniqueness must still be checked against all imported fills.
  for (const row of rows) {
    if (!closedBy(row, now) || row.net == null) continue;
    if (recent && latest.length < 3 && row.matchKey) latest.push({
      matchKey:row.matchKey, side:row.side, closedAt:row.closedAt, net:Number(row.net), netLabel:reviewUsd(row.net),
      ...(row.symbol && {symbol:row.symbol}),
    });
    const amount = decimal(row.net);
    if (amount > 0n) wins++;
    net += amount;
    if (++count === 100) break;
  }
  const row = selected ? rows.find(p => p.matchKey === selected && closedBy(p, now)) :
    matchPosition(rows, evidence ?? {}, now);
  // Closed positions without settled net P&L still provide timing and
  // direction evidence. Keep the existing net totals and row links intact.
  const trends = recent && globalThis.PerpAtlasTradeTrends.summarize(rows, { source:'import', symbol, now });
  if (!count && !row && !trends) return null;
  return { count, wins, net: displayValue(net), netLabel: reviewUsd(textAmount(net)), ...(row && { matched: publicTrade(row) }),
    ...(recent && {recent:latest}),
    ...(trends && {trends}),
    ...(review && row && {fillTime:selected ? row.closedAt : fillTime(row, evidence)}),
    ...(row?.matchKey && { matchKey: row.matchKey, matchedNetLabel: reviewUsd(row.tradeNet ?? row.net) }) };
}

const installed = () => globalThis.location?.protocol === 'chrome-extension:' && globalThis.chrome?.runtime?.id;
// All journal rows and discarded plan receipts commit together. The marker
// invalidates explanations immediately, including in other open dashboards.
export async function writeReviewHistory(history, stillCurrent, discardReceipts, previous, { scan, deletePages, erase } = {}) {
  if (history.mode === 'demo') throw Error(tr('デモ履歴はライブ口座に保存できません。', 'Demo history cannot be saved to a live account.'));
  if (stillCurrent && !stillCurrent()) throw Error(tr('取込対象が変わりました。再取得してください。', 'Import selection changed. Reload the history.'));
  const old = previous ?? await loadStoredHistory();
  history = { ...history, revision: history.revision && history.revision !== old.revision ? history.revision : crypto.randomUUID() };
  const pending = (erase ? 'pending/erasure/' : 'pending/') + crypto.randomUUID();
  // The marker is tiny even for histories larger than the localStorage quota.
  localStorage.setItem(historyRevisionKey, pending);
  try {
    history.accountRevisions = await saveJournal(history, { expected: old.revision, valid: stillCurrent, discardReceipts, scan, deletePages, erase, purgeGroup: previous?.purgeGroup });
  } catch (error) {
    if (localStorage.getItem(historyRevisionKey) === pending)
      localStorage.setItem(historyRevisionKey, JSON.stringify((await loadStoredHistory()).revision));
    if (error.name === 'QuotaExceededError') throw Error(tr('端末の保存容量が不足しています。空き容量を確認してください。', 'Not enough local storage. Check available space.'));
    throw error;
  }
  useCommittedHistory(history);
  localStorage.setItem(historyRevisionKey, JSON.stringify(history.revision));
  return history;
}

// Upgrade existing profiles whose journals predate transactionally published
// projections. A failed migration leaves the worker unable to read stale rows.
export async function syncClickHistory() {
  try {
    await navigator.locks.request(historyKey, async () => {
      const file = await readJournal();
      if (file && file.derivedRevision !== file.revision) await initializeDerived(file);
      // The independent pre-v3 projection may retain deleted history. The new
      // reader uses only journalDerived. Remove the obsolete DB after upgrade.
      if (installed()) indexedDB.deleteDatabase('perp-atlas-click-history');
    });
  } catch { /* A later dashboard load retries any interrupted migration. */ }
}

async function withProjection(load, read) {
  if (!installed()) return null;
  try {
    return await navigator.locks.request(historyKey, { mode: 'shared' }, async () =>
      read(await load()));
  } catch {
    return null;
  }
}

async function withMarketRows(venue, symbol, read) {
  const key = marketKey(venue, symbol);
  return key ? withProjection(() => readClickProjection(key), read) : null;
}

export async function reviewRowEvidence(evidence) {
  const idHash = typeof evidence?.id === 'string' && evidence.id.length <= 160 ? await digest(evidence.id) : null;
  const address = evidence?.positionAddress;
  const positionHash = typeof address === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) ? await digest(address) : null;
  const scopedTradeHash = positionHash && /^\d{1,20}$/.test(evidence.id) ? await digest(JSON.stringify([address,evidence.id])) : null;
  return { ...evidence, idHash, positionHash, scopedTradeHash };
}

export async function clickHistory(venue, symbol, evidence = {}, options) {
  const verified = await reviewRowEvidence(evidence);
  return withMarketRows(venue, symbol, rows => clickSummary(rows, verified, Date.now(), { ...options, symbol }));
}

function reviewable(rows) {
  // A recent close with verified net P&L opens an individual review. Two
  // dated closes support trends even while their net P&L is unsettled.
  const now = Date.now(), earliest = Date.UTC(2020, 0, 1) + 300_000;
  let dated = 0;
  for (const row of rows ?? []) {
    if (!closedBy(row, now) || row.closedAt < earliest) continue;
    if ((row.matchKey && row.net != null) || ++dated >= 2) return true;
  }
  return false;
}

export async function clickHistoryAvailable(venue, symbol) {
  return Boolean(await withMarketRows(venue, symbol, reviewable));
}

// The venue-wide list never attempts a match. Row selection goes back
// through the exact market and match key, including after a journal change.
export async function clickVenueHistory(venue, availabilityOnly) {
  if (!venues.has(venue)) return null;
  return withProjection(() => readVenueClickProjection(venue), projection => {
    if (projection?.multiple) return { multiple:true, ...(availabilityOnly && {available:false}) };
    if (availabilityOnly) return { available:reviewable(projection?.rows) };
    return { summary:clickSummary(projection?.rows, {}, Date.now(), { recent:true }) };
  });
}

export async function clickReviewTarget(venue, { symbol, matchKey, evidence }) {
  if (typeof matchKey !== 'string' || !/^[a-f0-9]{64}$/.test(matchKey) ||
      !isOrderAsset(symbol)) return null;
  const verified = evidence === undefined ? undefined : await reviewRowEvidence(evidence);
  return withMarketRows(venue, symbol, rows => {
    if (!rows?.length) return null;
    const now = Date.now();
    // A candle supplies an exact key. A native history row must also still
    // match the independent evidence from the exchange's selected row.
    const row = evidence === undefined ? rows.find(r => r.matchKey === matchKey) : matchPosition(rows, verified, now);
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
    ...(row.matchKey && closedBy(row, now) && {matchKey:row.matchKey}),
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
