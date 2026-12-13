import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';
import { distinctPageRows, pageBounds } from './history-pages.js';
import { reconciliationMismatch, createSyncPoint, syncFailed, verifyRetained, watchCoverage } from './history-sync.js';
// BULK's paginated account endpoint reports quantities in base units and fees as signed receipts.
import { bulkReceipt, bulkReviewLane, bulkSubaccount, completeBulkPages, loadBulkPositions, publicKey, request } from './account.js';
import { UNIT, decimal, numeric, textAmount } from './decimal.js';
import { parseHistory, reconstructPositions } from './review.js';
import { bulkDailyEvidence } from './bulk-daily.js';

export function isBulkMarket(id) {
  return typeof id === 'string' && id.endsWith('-USD') && isOrderAsset(id.slice(0, -4));
}

function signedCost(receipt) {
  return textAmount(-decimal(bulkReceipt(receipt)));
}

const endpoint = 'https://mainnet-api1.bulk.trade/api/v1/account';
const receiptFields = new Set(['amount', 'price', 'fee', 'payment', 'size', 'makerFee', 'takerFee', 'realizedPnl', 'fees', 'funding']);
const invalid = (field) => {
  throw new Error(tr('BULKの' + field + 'を照合できません。', 'Could not verify the BULK ' + field + '.'));
};
function u64(value) {
  if (!/^\d{1,20}$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value)))
    invalid(tr('スロット・順序・時刻', 'slot, sequence or timestamp'));
  const integer = BigInt(value);
  if (integer > 0xffffffffffffffffn) invalid(tr('スロット・順序・時刻', 'slot, sequence or timestamp'));
  return integer;
}

async function records(type, owner, fetcher, startSlot, scan, allowUnknownScope) {
  const rows = [],
    seen = new Set(),
    cursors = new Set();
  let cursor, range, coverage, complete = true;
  const previous = new Map();
  do {
    const load = () => request(fetcher, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, user: owner, limit: 500, ...(cursor ? { cursor } : { startSlot }) }),
    }, undefined, receiptFields);
    const mark = cursor;
    function accept(result) {
      const page = result?.page;
      if (!Array.isArray(result?.data) || !page || !['unknown', 'partial', 'complete'].includes(page.coverage))
        invalid(tr('履歴の範囲', 'history coverage'));
      const lower = u64(page.startSlot),
        upper = u64(page.endSlot);
      const asOf = u64(page.asOfSlot);
      const key = [lower, upper, asOf].join('/');
      if ((range && (range !== key || coverage !== page.coverage)) || upper < lower || upper > asOf)
        invalid(tr('履歴のページ境界', 'history page boundaries'));
      if (page.coverage !== 'complete' || upper !== asOf ||
          (page.minAvailableSlot != null && u64(page.minAvailableSlot) > lower)) complete = false;
      range = key;
      coverage = page.coverage;
      const data = scan ? distinctPageRows(result.data, r =>
        JSON.stringify([r.slot, r.sequence, bulkReviewLane(r, owner, { requireFlag: true }, allowUnknownScope), r.symbol]), previous) : result.data;
      for (const row of data) {
        const slot = u64(row.slot),
          seq = u64(row.sequence);
        const id = slot + ':' + seq;
        const lane = bulkReviewLane(row, owner, { requireFlag: true }, allowUnknownScope);
        const fill = type === 'fills';
        const address = lane === '?' ? null : lane;
        const identity = JSON.stringify([id, lane, row.symbol]);
        if (
          seen.has(identity) ||
          slot < lower ||
          slot > upper ||
          (fill
            ? ![owner, address].some((address) => address && (row.maker === address || row.taker === address))
            : row.owner !== owner && (!address || row.owner !== address))
        )
          invalid(tr('所有者・イベントID', 'owner or event ID'));
        seen.add(identity);
        const nano = u64(row.timestamp);
        const subMs = String(nano % 1000000n).padStart(6, '0').replace(/0+$/, '');
        const event = {
          venue: 'bulk',
          account: owner,
          subaccount: lane,
          symbol: row.symbol,
          id,
          time: Number(nano / 1000000n),
          ...(subMs && { subMs }),
        };
        if (fill) {
          if (typeof row.isBuy !== 'boolean' || !numeric(row.fee)) invalid(tr('約定と費用', 'fills and fees'));
          Object.assign(event, {
            type: 'fill',
            side: row.isBuy ? 'buy' : 'sell',
            quantity: row.amount,
            price: row.price,
            orderId: row.maker === owner || (lane && row.maker === lane) ? row.orderIdMaker : row.orderIdTaker,
            fee: signedCost(row.fee), receiptField: 'fills.fee', receiptRaw: String(row.fee),
          });
        } else {
          if (!numeric(row.payment)) invalid(tr('資金調達額', 'funding amount'));
          Object.assign(event, { type: 'funding', amount: signedCost(row.payment), receiptField: 'fundingHistory.payment', receiptRaw: String(row.payment) });
        }
        const ownFee = (row.maker === owner || (lane && lane === row.maker)) ? row.makerFee : row.takerFee;
        const feeConflict = fill && ownFee != null && (!numeric(ownFee) || !numeric(row.fee) ||
          decimal(ownFee) !== decimal(row.fee));
        const unsupported = fill && (row.maker === row.taker ||
          row.reasonCode !== 0 || (row.reason != null && row.reason !== 'normal') ||
          feeConflict);
        rows.push({ nano, slot, seq, event, unsupported, feeConflict, fundingSize: fill ? null : row.size,
          liquidation: fill && lane == null && row.taker === owner && row.maker !== owner &&
            row.reasonCode === 1 && row.reason === 'liquidation' && ownFee != null && !feeConflict,
          ...(fill && row.maker === row.taker && { otherOrderId: row.orderIdTaker }) });
      }
      if (!scan && rows.length > 30000) invalid(tr('取得上限（3万明細）', 'import limit (30,000 records)'));
      cursor = page.nextCursor;
      if (!(page.hasMore === false && cursor == null) && (
        page.hasMore !== true ||
        !result.data.length ||
        typeof cursor !== 'string' ||
        !cursor ||
        cursors.has(cursor)
      ))
        invalid(tr('継続カーソル', 'pagination cursor'));
      if (cursor != null) cursors.add(cursor);
      return { next: cursor, missing: !complete, sourceRange:{unit:'slot',from:String(lower),to:String(asOf)}, ...pageBounds(data, r => Number(u64(r.timestamp) / 1000000n)) };
    }
    if (scan) await scan.read(type, mark, load, accept);
    else accept(await load());
  } while (cursor);
  return { rows, range, interval: complete ? range : null };
}

const positionKey = (p) => JSON.stringify([p.subaccount ?? null, p.symbol, p.closedAt,
  p.closedSubMs ?? p.events?.at(-1).subMs ?? '', p.closeSlot ?? p.events?.at(-1).id.split(':')[0]]);
const scope = (p) => JSON.stringify([p.symbol, p.subaccount ?? null]);
const marketKey = (p) => JSON.stringify([p.venue, p.account, p.subaccount ?? null, p.symbol]);
const eventKey = (e) => JSON.stringify([marketKey(e), e.type, e.id]);

// The API covers a bounded slot range. Keep saved lifecycles outside the
// returned window, and refuse to replace a partially overlapping lifecycle.
export function keepBulkHistory(saved, imported) {
  const windows = new Map();
  for (const event of imported.events) {
    if (event.allocation === 'account') continue;
    const key = marketKey(event);
    const window = windows.get(key) ?? { first: event.time, last: event.time };
    window.first = Math.min(window.first, event.time);
    window.last = Math.max(window.last, event.time);
    windows.set(key, window);
  }
  // An incoming open tail extends past its last fill. A newer saved lifecycle
  // must not be appended to it, which would silently join different positions.
  for (const position of reconstructPositions(imported).open) windows.get(marketKey(position)).last = Infinity;
  const incoming = new Set(imported.events.map(eventKey));
  const overlapping = new Set();
  const { closed, open } = reconstructPositions(saved);
  for (const position of [...closed, ...open]) {
    const window = windows.get(marketKey(position));
    if (!window || position.openedAt > window.last ||
        (position.closedAt != null && position.closedAt < window.first)) continue;
    for (const event of position.events) overlapping.add(eventKey(event));
  }
  const missing = saved.events.filter(event => overlapping.has(eventKey(event)) && !incoming.has(eventKey(event)));
  if (missing.length) throw reconciliationMismatch(missing, tr(
    '取得した期間に既存の建玉の一部しか含まれないため、保存済みの履歴を維持しました。',
    'The requested period covers only part of an existing position. Saved history is unchanged.'));
  return saved.events.filter(event => !incoming.has(eventKey(event)));
}
// The venue publishes USD PnL and fees to a limited precision.
const agrees = (a, b, tolerance) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= tolerance;

function nanoseconds(ms, subMs = '') {
  return BigInt(ms) * 1_000_000n + BigInt(subMs.padEnd(6, '0'));
}

function matchesOpening(position, settlement) {
  const first = position.events[0];
  const reported = nanoseconds(settlement.openedAt, settlement.openedSubMs);
  if (reported === nanoseconds(first.time, first.subMs)) return true;

  // BULK can report a quantity-weighted openTime. Each increase truncates
  // to whole nanoseconds. A reduction leaves the time of the remaining lots
  // unchanged. Reversals already have separate close and entry legs here.
  let remaining = 0n;
  let average = 0n;
  for (const event of position.events) {
    if (event.type !== 'fill') continue;
    const quantity = decimal(event.quantity);
    if (event.action === '新規' || event.action === '増玉') {
      const time = nanoseconds(event.time, event.subMs);
      average = (average * remaining + time * quantity) / (remaining + quantity);
      remaining += quantity;
    } else {
      remaining -= quantity;
    }
  }
  return reported === average;
}

// A partial liquidation can report a fractional lot. Never round that fill
// into a flat boundary. Infer a reduction only from two adjacent, independently
// recorded funding balances, then check ALL balances in the same market.
function liquidationReductions(all, offGrid, increments) {
  const lanes = new Map(), reductions = new Map();
  for (const row of all) {
    const key = scope(row.event);
    if (!offGrid.has(key)) continue;
    if (!lanes.has(key)) lanes.set(key, []);
    lanes.get(key).push(row);
  }
  const exact = value => numeric(value) ? decimal(value, { exact: true }) : null;
  for (const [key, rows] of lanes) {
    const bad = rows.filter(r => r.offGrid);
    if (bad.length !== 1 || !bad[0].liquidation) continue;
    const [fill] = bad, i = rows.indexOf(fill);
    const prev = rows[i - 1], next = rows[i + 1];
    if (prev?.event.type !== 'funding' || next?.event.type !== 'funding' ||
        !(prev.slot < fill.slot && fill.slot < next.slot && prev.nano < fill.nano && fill.nano < next.nano)) continue;
    const before = exact(prev.fundingSize), after = exact(next.fundingSize);
    const step = increments.get(fill.event.symbol), reported = exact(fill.event.quantity);
    if (!before || !after || !reported || reported % (UNIT / 10n ** 18n) ||
        before * after <= 0n || before % step || after % step ||
        (before > 0n) !== (fill.event.side === 'sell')) continue;
    const quantity = before > 0n ? before - after : after - before;
    if (quantity <= 0n || reported <= quantity || (reported - quantity) * 2n >= step) continue;
    let balance = 0n;
    const consistent = rows.every(row => {
      if (row.event.type === 'funding') return exact(row.fundingSize) === balance;
      const size = row === fill ? quantity : decimal(row.event.quantity);
      balance += row.event.side === 'buy' ? size : -size;
      return true;
    });
    if (consistent && balance === 0n) reductions.set(key, {
      ...fill.event, quantity: textAmount(quantity),
      liquidation: { reported: textAmount(reported), before: textAmount(before), after: textAmount(after) },
    });
  }
  return reductions;
}

function verifiesReduction(p, row) {
  if (!p.events.some(e => e.liquidation)) return true;
  if (!row.scopeKnown || !p.events.some(e => e.liquidation && e.action === '部分決済')) return false;
  const volume = p.events.reduce((sum, e) => e.type === 'fill' ? sum + decimal(e.quantity) : sum, 0n);
  if (row.volume == null || volume !== decimal(row.volume, { exact: true })) return false;
  // Compare the replay, before applying any settlement overrides.
  const gross = decimal(row.realized), fees = decimal(row.fees), funding = decimal(row.funding);
  return [decimal(p.grossExact) - gross, decimal(p.feesExact) + fees, decimal(p.fundingExact) + funding,
    decimal(p.netExact) - gross - fees - funding].every(d => d > -UNIT / 200n && d < UNIT / 200n);
}

function snapshotReceipts(source) {
  const result = {};
  for (const field of ['realizedPnl', 'fees', 'funding']) {
    if (source?.[field] == null) continue;
    if (!numeric(source[field])) return null;
    result[field] = decimal(source[field]);
  }
  return result;
}

export async function bulkMasterState(owner, fetcher, masterOnly = true) {
  const payload = await request(fetcher, endpoint, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ type: 'fullAccount', user: owner }),
  }, undefined, receiptFields);
  return parseBulkMasterState(payload, owner, masterOnly);
}

export function parseBulkMasterState(payload, owner, masterOnly = true) {
  const state = Array.isArray(payload) && payload.length === 1 && payload[0]?.fullAccount;
  if (state?.kind !== 'MasterEOA' || state.parent != null || (state.owner != null && state.owner !== owner) ||
      !Array.isArray(state.positions) || bulkSubaccount(state, owner) != null) return null;
  // Only unprefixed receipts describe the master. Aggregate and unrealized
  // values can change independently of today's master-account postings.
  const margin = masterOnly ? snapshotReceipts(state.margin) : {};
  if (!margin) return null;
  const positions = new Map(), otherLanes = [];
  for (const p of state.positions) {
    if (typeof p?.symbol !== 'string' || !p.symbol) return null;
    const lane = bulkReviewLane(p, owner, {}, !masterOnly);
    if (p.owner != null && p.owner !== owner && p.owner !== lane) return null;
    if (lane) {
      if (!masterOnly) otherLanes.push({ symbol: p.symbol, subaccount: lane });
      continue;
    }
    if (positions.has(p.symbol) ||
        !numeric(p.size) || !numeric(p.price) || decimal(p.price) <= 0n || !decimal(p.size)) return null;
    const receipts = snapshotReceipts(p);
    if (!receipts) {
      if (masterOnly) return null;
      otherLanes.push({symbol:p.symbol,subaccount:null,reason:'receipts'});
      continue;
    }
    positions.set(p.symbol, { size: decimal(p.size), price: decimal(p.price), ...receipts });
  }
  return { positions, margin, otherLanes, openOrders: state.openOrders };
}

// An account read gives today's remaining basis, not the VWAP of all entries.
// A complete stream from genesis starts flat. A bounded stream needs an
// independently matched closure or the verified state of a previous sync.
function openMismatch(p, previous, fromGenesis, refreshFlat, before, after, started, raw) {
  if (p.subaccount != null) return 'scope';
  const firstEvent = p.events[0], boundary = previous?.events.at(-1);
  if (boundary && (firstEvent.time < boundary.time ||
      (firstEvent.time === boundary.time && (firstEvent.subMs ?? '') <= (boundary.subMs ?? '')) ||
      u64(firstEvent.id.split(':')[0]) < u64(boundary.id.split(':')[0]))) return 'start';
  if (!boundary && !fromGenesis && !refreshFlat) return 'start';
  const first = before?.positions.get(p.symbol), last = after?.positions.get(p.symbol);
  if (!first || !last || ['size','price','funding','fees','realizedPnl'].some(k => first[k] !== last[k])) return 'snapshot';
  let quantity = 0n, value = 0n, funding = 0n, fees = 0n, realized = 0n;
  let lastSlot = boundary && u64(boundary.id.split(':')[0]);
  let lastSeq = boundary && u64(boundary.id.split(':')[1]);
  const sign = p.side === 'long' ? 1n : -1n;
  for (const e of p.events) {
    const [slot, seq] = e.id.split(':').map(u64);
    if (lastSlot != null && (slot < lastSlot || (slot === lastSlot && seq <= lastSeq)) ||
        e.time > started || (e.time === started && e.subMs)) return 'range';
    lastSlot = slot;
    lastSeq = seq;
    if (e.type === 'funding') {
      const record = raw.get(eventKey(e));
      if (record?.fundingSize != null && (!numeric(record.fundingSize) || decimal(record.fundingSize) !== sign * quantity) ||
          first.funding == null && record?.fundingSize == null && !record?.verifiedPrefix) return 'funding';
      funding += decimal(e.amount);
      continue;
    }
    const q = decimal(e.quantity), price = decimal(e.price);
    fees += decimal(e.fee);
    if (e.action === '部分決済') {
      const released = value * q / quantity;
      realized += sign * (price * q - released) / UNIT;
      value -= released;
      quantity -= q;
    } else {
      quantity += q;
      value += q * price;
    }
  }
  const abs = n => n < 0n ? -n : n;
  const tolerance = decimal('0.00000001');
  if (first.funding != null && abs(first.funding + funding) > tolerance) return 'funding';
  if ((first.fees != null && abs(first.fees + fees) > tolerance) ||
      (first.realizedPnl != null && abs(first.realizedPnl - realized) > tolerance)) return 'receipts';
  const diff = abs(first.price * quantity - value);
  return first.size === sign * quantity && diff <= decimal('0.000001') * quantity &&
    diff * 10000000n <= value ? null : 'balance';
}

// A bounded window may start during a position and contain funding before
// any of its fills. Keep that entire market out of the import, but replay its
// fills for candidate counts and let unrelated markets reconcile normally.
function reviewEvents(history, excluded, unassignedFunding, unassigned) {
  const balances = new Map();
  return history.events.filter(event => {
    const key = scope(event);
    const balance = balances.get(key) ?? 0n;
    if (event.type === 'fill') {
      const size = decimal(event.quantity);
      balances.set(key, balance + (event.side === 'buy' ? size : -size));
    } else if (!balance) {
      excluded.add(key);
      unassignedFunding.add(event.symbol);
      unassigned.add(eventKey(event));
      return false;
    }
    return true;
  });
}

// Rebuild only previously verified exchange records. Prior settlement data
// is never carried into replay. All closed positions are checked afresh.
function prependVerified(refresh, fills, payments) {
  const blocked = new Set(refresh.point.blocked);
  for (const { settlement, ...event } of refresh.events) {
    const [slot, seq] = event.id.split(':').map(u64);
    if (slot >= BigInt(refresh.boundary)) continue;
    const nano = nanoseconds(event.time, event.subMs);
    const stream = event.type === 'fill' ? fills : payments;
    stream.rows.push({ nano, slot, seq, event, verifiedPrefix: true, unsupported: blocked.has(event.orderId) });
  }
}

export async function loadBulkHistory(input, { fetcher = fetch, includeOpen = false, previousCheckpoint, clock = Date.now, dailyStart, refresh, scan } = {}) {
  const owner = publicKey(input);
  // Live balances are freshly sampled on every attempt, including a resume.
  const started = clock();
  const daily = Number.isSafeInteger(dailyStart);
  if (refresh && (daily || !includeOpen || refresh.point.venue !== 'bulk' || refresh.point.account !== owner)) syncFailed();
  const coverage = watchCoverage(scan ? completeBulkPages(fetcher) : fetcher);
  const snapshot = () => bulkMasterState(owner, coverage.read, daily).catch(() => null);
  const before = includeOpen || daily ? await snapshot() : null;
  const [fills, payments, native, markets] = await Promise.all([
    records('fills', owner, coverage.read, refresh?.boundary, scan, includeOpen && !daily),
    records('fundingHistory', owner, coverage.read, refresh?.boundary, scan, includeOpen && !daily),
    loadBulkPositions(owner, { fetcher: coverage.read, scan, allowUnknownScope: includeOpen && !daily }),
    request(coverage.read, 'https://mainnet-api1.bulk.trade/api/v1/exchangeInfo'),
  ]);
  const ranges = [fills.interval, payments.interval, native.interval].map(s => s?.split('/').map(Number));
  const covered = native.coverage === 'complete' && ranges.every(r =>
    r?.length === 3 && r.every(Number.isSafeInteger) && r[1] === r[2]);
  if (refresh) {
    // The venue only permits slot bounds on the first page. All continuation
    // pages must keep exactly that snapshot, including the overlapping tail.
    if (!covered || ranges.slice(0, 2).some(r => r[0] !== refresh.boundary) ||
        ranges.some(r => r[1] < refresh.point.through)) syncFailed();
    prependVerified(refresh, fills, payments);
  }
  const trades = fills.rows, funding = payments.rows;
  if (!Array.isArray(markets)) invalid(tr('銘柄台帳', 'market registry'));
  const increments = new Map();
  for (const m of markets) {
    if (m && increments.has(m.symbol)) invalid(tr('重複する市場', 'market uniqueness'));
    if (
      m &&
      Number.isInteger(m.sizeDecimals) &&
      m.sizeDecimals >= 0 &&
      m.sizeDecimals <= 18 &&
      numeric(m.sizeIncrement) &&
      decimal(m.sizeIncrement) === UNIT / 10n ** BigInt(m.sizeDecimals)
    )
      increments.set(m.symbol, decimal(m.sizeIncrement));
  }
  const unknownMarkets = new Set([...trades, ...funding].filter(row => row.event.subaccount === '?').map(row => row.event.symbol));
  for (const row of native.positions) if (row.subaccount === '?') unknownMarkets.add(row.symbol);
  const offGrid = new Map();
  for (const row of trades) {
    const { event } = row;
    if (event.subaccount === '?') continue;
    const step = increments.get(event.symbol);
    if (!step || !numeric(event.quantity) || Number(event.quantity) <= 0) invalid(tr('銘柄の数量精度', 'quantity precision'));
    const qty = decimal(event.quantity);
    const rounded = ((qty + step / 2n) / step) * step;
    // A material correction anywhere in the lane could manufacture a flat
    // boundary, including at a previously closed position or a reversal.
    const difference = qty > rounded ? qty - rounded : rounded - qty;
    if (!rounded || difference > step / 1000000n) {
      row.offGrid = true;
      offGrid.set(scope(event), event.symbol);
    } else event.quantity = textAmount(rounded);
  }
  const all = [...trades, ...funding].sort((a, b) => {
    for (const k of ['nano', 'slot', 'seq']) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
    return 0;
  });
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1],
      b = all[i];
    if (
      a.nano === b.nano &&
      a.slot === b.slot &&
      a.seq === b.seq &&
      a.event.symbol === b.event.symbol &&
      a.event.subaccount === b.event.subaccount
    )
      invalid(tr('同時刻の明細順序', 'order of simultaneous events'));
  }
  // Keep rejected source rows in the coverage count used by the cooldown.
  // Never replay them, even if a sub-lot quantity would round to zero.
  if (!scan && all.length > 30_000) invalid(tr('取得上限（3万明細）', 'import limit (30,000 records)'));
  const source = all.map(row => row.event);
  // Keep raw gap evidence untouched. A derived quantity is for a full journal
  // replay only, never a live guard, a delta baseline or a verified order.
  const reductions = includeOpen && !daily && !refresh && !coverage.partial && offGrid.size
    ? liquidationReductions(all, offGrid, increments) : new Map();
  const excluded = new Set([...offGrid.keys()].filter(k => !reductions.has(k)));
  const replay = [];
  for (const row of all) {
    if (row.event.subaccount === '?' || excluded.has(scope(row.event))) continue;
    replay.push(row.offGrid ? reductions.get(scope(row.event)) : row.event);
  }
  const history = parseHistory({ version: 1, startsFlat: true, events: replay }, { allowSettlements: true });
  const unassignedFunding = new Set(), unassigned = new Set();
  const events = includeOpen || daily ? reviewEvents(history, excluded, unassignedFunding, unassigned) : history.events;
  const { closed, open } = reconstructPositions({ events });
  const nativeByKey = new Map(native.positions.map((p) => [positionKey(p), p]));
  if (nativeByKey.size !== native.positions.length) invalid(tr('決済済み建玉ID', 'closed position ID'));
  const endCounts = new Map();
  for (const p of closed) endCounts.set(positionKey(p), (endCounts.get(positionKey(p)) ?? 0) + 1);
  const matched = closed.filter((p) => {
    const key = positionKey(p),
      row = nativeByKey.get(key);
    if (
      !row ||
      endCounts.get(key) !== 1 ||
      !matchesOpening(p, row) ||
      (reductions.has(scope(p)) && !verifiesReduction(p, row)) ||
      (daily && !row.scopeKnown) ||
      !row.signedQuantity || decimal(row.signedQuantity) === 0n ||
      Number(row.signedQuantity) > 0 !== (p.side === 'long')
    )
      return false;
    // Round-trip volume, both VWAPs, side and the exact final slot independently
    // bind the fill sequence to the exchange's settlement, including reversals.
    const step = Number(textAmount(increments.get(p.symbol)));
    const volumeTolerance = Math.min(
      step / 2,
      Math.max(step / 1000000, Number(row.volume) * Number.EPSILON * 4)
    );
    // A position cannot be smaller than its final closing leg or larger
    // than all of its entries. Partial exits may precede later increases.
    const size = Math.abs(Number(row.signedQuantity));
    return (
      size + volumeTolerance >= Number(p.events.at(-1).quantity) && size <= p.entryQty + volumeTolerance &&
      agrees(p.entryQty + p.exitQty, row.volume, volumeTolerance) &&
      agrees(p.avgEntry, row.entry, 0.000001) &&
      agrees(p.avgExit, row.exit, 0.000001)
    );
  });
  const confirmedHistory = { version: 1, startsFlat: true, events: [] };
  // An incomplete account read must never replace an existing market history.
  // Keep a whole market/lane only if every native closure and every replayed
  // closure reconciled, and there is no unverified open tail in this window.
  const matchedSet = new Set(matched);
  for (const p of closed) if (!matchedSet.has(p)) excluded.add(scope(p));
  const matchedKeys = new Set(matched.map(positionKey));
  for (const p of native.positions) if (!matchedKeys.has(positionKey(p))) excluded.add(scope(p));
  // An open tail can prevent replacing a saved market history, but it does
  // not undo an earlier matched close. Use the venue's signed receipts,
  // including its allocation of reversal fees, for the cooldown.
  const cooldownCloses = daily && matched
    .filter(p => p.subaccount == null && !excluded.has(scope(p)))
    .map(p => {
      const row = nativeByKey.get(positionKey(p));
      // Guard decisions use integer milliseconds. The first observable
      // instant at or after a fractional close is the following tick.
      const time = p.closedAt + (p.closedAfterMs ? 1 : 0);
      return { time, pnl: textAmount(decimal(row.realized) + decimal(row.fees) + decimal(row.funding)) };
    });
  // Complete coverage of a bounded slot range alone does not show how
  // far back a cooldown can look. Find a dated event inside that range.
  let closesCoveredFrom = Infinity;
  if (daily && native.coverage === 'complete' && native.interval) {
    const [lo, hi, tip] = native.interval.split('/').map(BigInt);
    if (hi > 0n && hi === tip) {
      const first = all.find(r => r.slot >= lo && r.slot <= hi)?.event;
      if (lo === 0n) closesCoveredFrom = 0;
      else if (first) closesCoveredFrom = first.time + (first.subMs ? 1 : 0);
    }
  }
  const interval = native.coverage === 'complete' && native.interval &&
    (refresh ? ranges.every(r => r[1] === ranges[0][1]) :
      fills.interval === native.interval && payments.interval === native.interval);
  // A market can appear only in the second snapshot, even when the fills
  // reconstructed no open positions. Keep both reads independent of coverage.
  const after = includeOpen || daily ? await snapshot() : null;
  if (daily && coverage.partial) invalid(tr('履歴の範囲', 'history coverage'));
  const elapsed = clock() - started;
  const previous = new Map(matched.filter(p => nativeByKey.get(positionKey(p)).scopeKnown).map((p) => [scope(p), p]).reverse());
  const reasons = new Map();
  const retainedOpen = refresh ? reconstructPositions({ events:refresh.events }).open : [];
  const raw = new Map(all.filter(row => row.event.type === 'funding').map(r => [eventKey(r.event), r]));
  const openCandidates = new Map(open.map((p) => [scope(p), p.symbol]));
  for (const snapshot of includeOpen ? [before, after] : []) {
    for (const row of snapshot?.otherLanes ?? []) {
      const key = scope(row);
      excluded.add(key);
      openCandidates.set(key, row.symbol);
      reasons.set(key, row.reason ?? 'scope');
      if (row.subaccount === '?') unknownMarkets.add(row.symbol);
    }
    for (const symbol of snapshot?.positions.keys() ?? []) {
      const key = scope({ symbol });
      if (!openCandidates.has(key)) {
        excluded.add(key);
        openCandidates.set(key, symbol);
      }
    }
  }
  for (const p of open) {
    const key = scope(p), prior = retainedOpen.find(position => scope(position) === key);
    const fromGenesis = interval && (refresh ? (refresh.point.verifiedFrom ?? refresh.point.from) === 0 : ranges[0][0] === 0);
    const refreshFlat = refresh && (prior ? prior.events[0].id === p.events[0].id :
      u64(p.events[0].id.split(':')[0]) > BigInt(refresh.point.through));
    const reason = !includeOpen || !interval ? 'range' : elapsed < 0 || elapsed > 30_000 ? 'snapshot' :
      openMismatch(p, previous.get(key), fromGenesis, refreshFlat, before, after, started, raw);
    if (reason) { excluded.add(key); reasons.set(key, reason); }
  }
  for (const row of [...source, ...native.positions]) {
    if (unknownMarkets.has(row.symbol)) {
      excluded.add(scope(row));
      reasons.set(scope(row), 'scope');
    }
  }
  for (const row of trades) {
    if (row.feeConflict) {
      const key = scope(row.event);
      excluded.add(key);
      reasons.set(key,'receipts');
    }
  }
  const allowed = new Set([...matched, ...open].map(scope).filter((k) => !excluded.has(k)));
  for (const key of reductions.keys()) if (allowed.has(key)) offGrid.delete(key);
  const settlements = new Map();
  for (const p of matched) {
    const row = nativeByKey.get(positionKey(p));
    const event = p.events.at(-1);
    settlements.set(JSON.stringify([scope(p), event.id]), {
      source: 'BULK closed positions',
      ...(!covered && { coverageLimited: true }),
      gross: row.realized,
      fees: signedCost(row.fees),
      funding: signedCost(row.funding),
    });
  }
  for (const event of history.events) {
    if (!allowed.has(scope(event))) {
      // An authenticated market receipt can be valid even when the fill
      // history cannot identify its holding. Never replace the saved fills.
      if (includeOpen && payments.interval && !coverage.partial && unassigned.has(eventKey(event)))
        confirmedHistory.events.push({ ...event, allocation: 'account', coverageHold: true });
      continue;
    }
    const settlement = event.type === 'fill' && settlements.get(JSON.stringify([scope(event), event.id]));
    confirmedHistory.events.push(settlement ? { ...event, settlement } : event);
  }
  const importedCount = coverage.partial ? 0 : matched.filter((p) => allowed.has(scope(p))).length;
  const importedOpenCount = coverage.partial ? 0 : open.filter((p) => allowed.has(scope(p))).length;
  // A settlement can reconcile even if the entry was a liquidation or the
  // account appears on both sides. Check every source leg before associating
  // a normal order click, including rows withheld from the saved ledger.
  const orderFills = new Map();
  if (includeOpen) for (const { event, unsupported, otherOrderId } of trades) {
    if (event.subaccount != null || !isBulkMarket(event.symbol)) continue;
    if (otherOrderId) orderFills.set(otherOrderId, false);
    if (!event.orderId) continue;
    const verified = Boolean(fills.interval && !unsupported && allowed.has(scope(event)) && !reductions.has(scope(event)));
    orderFills.set(event.orderId, verified && orderFills.get(event.orderId) !== false);
  }
  // Even an unsupported second leg of a self-trade can invalidate a link.
  // Preserve that negative evidence until a full lookup replaces it.
  for (const id of refresh?.point.blocked ?? []) orderFills.set(id, false);
  const openReview = includeOpen ? {
    snapshotsComplete: Boolean(before && after),
    candidateCount: openCandidates.size,
    heldSymbols: [...new Set([...openCandidates].filter(([key]) => !allowed.has(key)).map(([, symbol]) => symbol))],
  } : null;
  const gaps = [];
  if (includeOpen) {
    const fragments = new Map();
    for (const e of source) {
      const key = scope(e);
      if (!excluded.has(key)) continue;
      if (!fragments.has(key)) fragments.set(key, []);
      fragments.get(key).push(e);
    }
    for (const key of excluded) {
      const [symbol, subaccount] = JSON.parse(key);
      gaps.push({ venue:'bulk', account:owner, symbol, subaccount, historySource:'exchange', observedAt:started,
        reason:reasons.get(key) ?? (offGrid.has(key) ? 'precision' : !interval ? 'range' :
          unassignedFunding.has(symbol) ? 'funding' : 'snapshot'),
        ranges:[fills.range, payments.range, native.interval],
        complete:[Boolean(fills.interval), Boolean(payments.interval), native.coverage === 'complete' && ranges[2]?.[1] === ranges[2]?.[2]],
        balances:[before, after].map(state => {
          const pos = subaccount == null && state?.positions.get(symbol);
          return pos ? { size:textAmount(pos.size), price:textAmount(pos.price) } : null;
        }), fragments:fragments.get(key) ?? [] });
    }
  }
  const dailyEvidence = daily && bulkDailyEvidence({
    start: dailyStart, asOf: started, before, after, elapsed, all, native,
    intervals: [fills.interval, payments.interval, native.interval],
    events, closed, matched, settlements, scope,
  });
  let checkpoint, checkedRange;
  if (includeOpen && !daily && !coverage.partial && covered && before && after && !excluded.size && !reductions.size &&
      all.length === confirmedHistory.events.length && importedCount === native.positions.length) {
    const through = Math.min(...ranges.map(r => r[1]));
    const from = Math.max(ranges[0][0], ranges[1][0]);
    checkedRange = { from, through };
    if (refresh || all.every(row => row.slot >= BigInt(from)))
      checkpoint = await createSyncPoint('bulk', owner, confirmedHistory.events, {
        from, through, previous: refresh?.point ?? previousCheckpoint, checkedAt: started, blocked: [...orderFills].filter(([, ok]) => !ok).map(([id]) => id),
      });
  }
  if (refresh) {
    if (!checkpoint) syncFailed();
    verifyRetained(refresh.events, confirmedHistory.events);
  }
  // A syntactically complete HTTP fragment is still not an import. The UI
  // may invalidate old order matches, but must not replace any ledger rows.
  if (coverage.partial) {
    confirmedHistory.events = [];
    orderFills.clear();
  }
  return { history, sourceEventCount: all.length, closed, open, matched, native, confirmedHistory,
    ...(checkedRange && { checkedRange }), ...(checkpoint && { checkpoint }), ...(coverage.partial && { partial: true }),
    ...(daily && { dailyEvidence, cooldownCloses, closesCoveredFrom }),
    importedCount, importedOpenCount, openReview, gaps, ...(includeOpen && { orderFills }),
    unassignedFundingSymbols: [...unassignedFunding], offGridSymbols: [...new Set(offGrid.values())] };
}
