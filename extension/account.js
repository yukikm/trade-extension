import { completePage, partialResponse } from './read-response.js';
import { receiptTerms } from './order-intent.js';
import { pacificaFillTotal } from './pacifica-order-match.js';
import { bulkGapPanel } from './bulk-gaps.js';
import { jupiterBoundary, savedJupiter, verifyJupiterUpdate } from './jupiter-sync.js';
import { jupiterMints } from './markets.js';
import { tr } from './i18n.js';
import { journalBaseline } from './review-history.js';
import { describeScan, distinctPageRows, openHistoryScan, pageBounds, scanProgress } from './history-pages.js';
import { checkFullHistory, createSyncPoint, prepareSync, syncPoint, syncFailed, verifyRetained, watchCoverage } from './history-sync.js';
// Read-only public schemas from pacifica-fi/pacifica-mcp (account.ts, orders.ts)
// and Bulk-trade/bulk-client (bulk_api/messages/history.py).
import { decimal as fixedDecimal, numeric, textAmount } from './decimal.js';
import { canonicalAmount, historyTimestamp } from './review.js';
import './order-decision.js';
import { jupiterImport } from './jupiter-import.js';
import { groupJupiterPositions } from './jupiter-history.js';
import { comparePhoenixTradeKeys, nativePositionList, phoenixReplayPosition } from './native-position-review.js';

const PACIFICA = 'https://api.pacifica.fi/api/v1/';
const BULK = 'https://mainnet-api1.bulk.trade/api/v1/account';
const MAX_ROWS = 30_000;

function fail(message) {
  throw new Error(message);
}

export function publicKey(input) {
  const key = String(input).trim();
  if (globalThis.PerpAtlasOrderDecision.validPublicKey(key)) return key;
  fail(tr('32バイトのSolana公開アドレスを入力してください。', 'Enter a 32-byte public Solana address.'));
}

const nativeAmounts = new Set([
  'size', 'price', 'fee', 'borrowFee', 'pnl', 'collateralUsdDelta', 'fees', 'fundingPayment',
  'realizedPnl', 'netPnl', 'avgEntryPrice', 'avgExitPrice', 'entrySize', 'exitSize', 'peakSize', 'sizeAfter', 'funding',
]);
const phoenixAmounts = new Set([...nativeAmounts, 'value']);
const pacificaAmounts = new Set(['price', 'amount', 'fee', 'payout', 'pnl']);
const bulkSettlementAmounts = new Set([
  'realizedPnl', 'avgOpenPrice', 'avgClosePrice', 'quantity', 'totalVolume',
]);
const bulkReceipts = new Set(['fees', 'funding']);

// BULK publishes some receipts with 19–20 fractional digits. Use the same
// 18-place USD rounding for individual postings and the settlement check.
export function bulkReceipt(value) {
  if (!numeric(value)) fail(tr('BULKの受払額を確認できません。', 'Invalid BULK receipt amount.'));
  const raw = fixedDecimal(value), step = 10n ** 12n;
  return textAmount(((raw + (raw < 0n ? -step / 2n : step / 2n)) / step) * step);
}

// A missing response is distinct from conflicting or malformed account data.
export class ExchangeRequestError extends Error {}

export async function request(fetcher, url, init = {}, amountFields, rawFields) {
  let response, raw;
  try {
    response = await fetcher(url, {
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      signal: AbortSignal.timeout(15_000),
      ...init,
    });
    if (partialResponse(response) && new URL(url).origin === 'https://perp-api.phoenix.trade') throw new ExchangeRequestError(tr('取引所APIから部分応答を受信しました。再取得してください。',
      'Incomplete exchange response. Reload the history.'));
    if (response.ok) raw = await response.text();
  } catch (error) {
    if (error instanceof ExchangeRequestError) throw error;
    throw new ExchangeRequestError(tr('取引所APIに接続できません。通信と拡張のサイト権限を確認してください。', 'Could not reach the exchange API. Check your connection and the extension’s site permissions.'));
  }
  if (!response.ok) {
    const error = new ExchangeRequestError(tr(
      `取引所APIの取得に失敗しました（HTTP ${response.status}）。`,
      `Exchange API request failed (HTTP ${response.status}).`
    ));
    if (response.status === 404 && new URL(url).origin === 'https://perp-api.phoenix.trade') {
      try { error.phoenixUserMissing = (await response.json())?.error === 'User not found'; }
      catch { /* A missing route or an unreadable response is an API failure. */ }
    }
    throw error;
  }
  try {
    // BULK timestamps are u64 nanoseconds. Preserve large integer literals before conversion.
    return JSON.parse(raw, (key, value, context) => {
      // BULK receipts may carry more than 18 fractional digits. Keep the
      // original token until the ledger rounds the individual posting.
      if (typeof value === 'number' && rawFields?.has(key)) return context?.source ?? value;
      // Preserve native close boundaries and fee discrepancies down to 18 decimal places.
      if (typeof value === 'number' && amountFields?.has(key))
        return canonicalAmount(context?.source ?? value, key);
      if (Number.isInteger(value) && !Number.isSafeInteger(value)) {
        if (context?.source && /^\d+$/.test(context.source)) return context.source;
        throw new Error('unsupported integer');
      }
      return value;
    });
  } catch {
    fail(tr('APIの数値または応答形式を読み取れません。', 'Could not read the API response format or numeric values.'));
  }
}

// Only this read-only path can stop at a page boundary. Keep the option
// private so normal loads, scans and risk checks always follow every cursor.
const previewOnly = Symbol('first history page');
export async function loadFirstHistoryPage(venue, account, fetcher) {
  const page = { partial: false, limit: venue === 'bulk' || venue === 'pacifica' ? 200 : 100 };
  const options = { fetcher, [previewOnly]: page };
  let data;
  switch (venue) {
    case 'bulk': data = await loadBulkPositions(account, options); break;
    case 'phoenix': data = await loadPhoenixPositions(account, 0, options); break;
    case 'pacifica': data = await loadPacificaHistory(account, options); break;
    case 'jupiter': data = await loadJupiterTrades(account, options); break;
    default: throw Error('Unsupported history venue');
  }
  return { data, partial: page.partial };
}

async function collectPages(readPage, decode, keepRow, { scan, stream, getTime, identity, preview } = {}) {
  const rows = [], cursors = new Set();
  const previous = new Map();
  let cursor = null;
  for (let page = 0; scan || page < 300; page++) {
    let next;
    function accept(body) {
      const decoded = decode(body);
      next = decoded.next;
      const data = decoded.data;
      if (!Array.isArray(data) || (preview && data.length > preview.limit)) fail(tr('履歴ページの明細が欠けています。', 'A history page is missing records.'));
      if (next != null && (!data.length || typeof next !== 'string' || !next || cursors.has(next)))
        fail(tr('履歴のページ送りを完了できません。', 'Could not load all history pages.'));
      const selected = keepRow ? data.filter(keepRow) : data;
      if (!scan && rows.length + selected.length > MAX_ROWS) fail(tr('履歴が取込上限を超えています。', 'History exceeds the import limit.'));
      const distinct = scan && identity ? distinctPageRows(selected, identity, previous) : selected;
      for (const row of distinct) rows.push(row);
      return { next, missing: decoded.missing,sourceRange:decoded.sourceRange, ...pageBounds(distinct, getTime ?? (() => null)) };
    }
    if (scan) {
      try { await scan.read(stream, cursor, () => readPage(cursor), accept); }
      catch (error) {
        if (!scan.onUnavailablePage || !(error instanceof ExchangeRequestError) || error.phoenixUserMissing || !rows.length) throw error;
        scan.onUnavailablePage(error);
        return rows;
      }
    }
    else accept(await readPage(cursor));
    if (next == null) return rows;
    if (preview) {
      preview.partial = true;
      return rows;
    }
    cursor = next;
    cursors.add(next);
  }
  fail(tr('履歴ページ数が上限に達しました。', 'History page limit reached.'));
}

function nextCursor(more, next) {
  if (more === false && next == null) return null;
  if (more === true && typeof next === 'string' && next) return next;
  fail(tr('APIのページ送り情報が不完全です。', 'The API returned incomplete pagination details.'));
}

function decimal(value, field, positive = false) {
  if (typeof value !== 'number' && typeof value !== 'string')
    fail(field + tr(' の数値を確認できません。', ' has an invalid numeric value.'));
  let str = String(value);
  if (typeof value === 'number' && Number.isFinite(value) && /e/i.test(str)) {
    if (Math.abs(value) < 1e-18) fail(field + tr(' の精度が取込上限を超えています。', ' exceeds the supported decimal precision.'));
    str = textAmount(fixedDecimal(value));
  }
  if (!/^-?\d{1,32}(?:\.\d{1,18})?$/.test(str) || (positive && !(Number(str) > 0)))
    fail(field + tr(' の数値を確認できません。', ' has an invalid numeric value.'));
  return str;
}

function units(str) {
  const [whole, fraction = ''] = str.split('.');
  return BigInt(whole + fraction.padEnd(18, '0'));
}

function bigint(value, field) {
  if ((typeof value !== 'string' && !Number.isSafeInteger(value)) || !/^\d{1,20}$/.test(String(value)))
    fail(field + tr(' が不正です。', ' is invalid.'));
  return BigInt(value);
}

function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < Date.UTC(2000, 0) || value > 8.64e15)
    fail(tr('履歴の日時を読み取れません。', 'Could not read the history timestamp.'));
  return value;
}

function instrument(row) {
  if (typeof row?.symbol !== 'string' || !row.symbol.trim() || row.symbol.length > 100)
    fail(tr('銘柄が不明です。', 'Unknown market symbol.'));
  return row.symbol;
}

export function pacificaScope(row, account) {
  return row && (row.account == null || row.account === account) && (row.owner == null || row.owner === account) &&
    (row.subaccount ?? 0) === 0;
}

function pacificaPage(body, account, orders = false) {
  // The order picker may contain other subaccounts. Validate individual
  // orders after testing ID uniqueness, before they can become evidence.
  if (!pacificaScope(body,account) || (!orders && Array.isArray(body.data) && body.data.some(row=>!pacificaScope(row,account))))
    fail(tr('Pacifica明細の口座が照会した口座と異なります。', 'The Pacifica record belongs to a different account.'));
  if (body?.success !== true) fail(tr('Pacificaが履歴取得に失敗しました。', 'Pacifica could not load the history.'));
  return { data: body.data, next: nextCursor(body.has_more, body.next_cursor) };
}

export async function pacificaOrders(owner,fetcher=fetch,signal=AbortSignal.timeout(20000),keep) {
  const account = publicKey(owner);
  const coverage = watchCoverage(fetcher);
  const fields = new Set(['initial_amount','filled_amount','cancelled_amount','price']);
  return collectPages(async cursor => {
    const url = new URL('orders/history', PACIFICA);
    url.searchParams.set('account',account);
    url.searchParams.set('limit','100');
    if (cursor) url.searchParams.set('cursor',cursor);
    const page = await request(coverage.read,url.href,signal ? {signal} : {},fields);
    if (coverage.partial || page.error || page.code || (page.account != null && page.account !== account))
      fail(tr('注文履歴の照会範囲を確認できません。','Could not verify the order history coverage.'));
    return page;
  },body => pacificaPage(body,account,true),keep);
}

// orders/history is scoped by account. history_by_id omits the owner.
export async function pacificaOrderStatus(plan, fetcher = fetch, signal, getHistory) {
  const unknown = {state:'unknown'};
  const account = publicKey(plan.account), orderId = plan.entryReference;
  if (plan.venue !== 'pacifica' || plan.mode !== 'live' || plan.dataMode !== 'live-order' ||
      !['SOL','BTC','ETH'].includes(plan.symbol) || !['long','short'].includes(plan.side) ||
      !['open','increase','open-or-increase'].includes(receiptTerms(plan)?.purpose) ||
      !Number.isSafeInteger(plan.time) || (plan.subaccount ?? 0) !== 0 ||
      typeof orderId !== 'string' || !/^[1-9]\d{0,19}$/.test(orderId)) return unknown;
  if (!['market','limit'].includes(receiptTerms(plan).orderType)) return {...unknown, reason:'missingType'};
  const rows = await pacificaOrders(account,fetcher,signal,row => row && String(row.order_id) === orderId);
  if (rows.length !== 1) return unknown;
  const [row] = rows;
  if (row.order_type !== receiptTerms(plan).orderType) return {...unknown,reason:'orderType'};
  if (!pacificaScope(row,account) ||
      row.symbol !== plan.symbol || row.side !== (plan.side === 'long' ? 'bid' : 'ask') ||
      row.reduce_only !== false || !Number.isSafeInteger(row.created_at) || row.created_at < plan.time ||
      !Number.isSafeInteger(row.updated_at) || row.updated_at < row.created_at || row.updated_at > Date.now()) return unknown;
  if (plan.entryReferenceRegisteredAt != null && (!Number.isSafeInteger(plan.entryReferenceRegisteredAt) ||
      plan.entryReferenceRegisteredAt < plan.time || row.created_at > plan.entryReferenceRegisteredAt))
    return {...unknown,reason:'registration'};
  const price = receiptTerms(plan).limitPrice;
  const limitPrice = row.order_type === 'limit' ? row.price : null;
  if (limitPrice != null && (typeof limitPrice !== 'string' || !/^\d{1,32}(?:\.\d{1,18})?$/.test(limitPrice) ||
      fixedDecimal(limitPrice) <= 0n)) return unknown;
  if (price != null && (limitPrice == null || !numeric(price) || fixedDecimal(limitPrice) !== fixedDecimal(price,{exact:true}))) return unknown;
  const amounts = [row.initial_amount,row.filled_amount,row.cancelled_amount];
  if (!amounts.every(v => typeof v === 'string' && /^\d{1,20}(?:\.\d{1,18})?$/.test(v))) return unknown;
  const [initial,filled,cancelled] = amounts.map(v => fixedDecimal(v));
  const remaining = initial - filled - cancelled;
  if (initial <= 0n || remaining < 0n) return unknown;
  if (plan.inputUnit === plan.symbol) {
    const wanted = receiptTerms(plan).rawQuantity;
    if (typeof wanted !== 'string' || !/^\d{1,20}(?:\.\d{1,18})?$/.test(wanted) || fixedDecimal(wanted) !== initial) return unknown;
  }
  let state;
  switch (row.order_status) {
    case 'open': if (filled === 0n && cancelled === 0n) state = 'accepted'; break;
    case 'partially_filled': if (filled > 0n && remaining > 0n) state = 'partial'; break;
    case 'filled': if (filled === initial) state = 'filled'; break;
    case 'cancelled': if (remaining === 0n && cancelled > 0n) state = filled ? 'partialCancel' : 'cancelled'; break;
    case 'rejected': if (filled === 0n && (cancelled === 0n || cancelled === initial)) state = 'rejected'; break;
  }
  if (!state) return unknown;
  const proof = pacificaOrderFills(getHistory?.(), plan, row, filled);
  if (proof.reason) return {...unknown, ...proof};
  // The API reports the registered order's state. It does not echo this
  // extension's plan ID, even when the two creation times are identical.
  return {state,orderId,association:'registered',createdAt:row.created_at, ...proof,
    ...(limitPrice != null && {limitPrice:textAmount(fixedDecimal(limitPrice))}),
    initial:textAmount(initial),filled:textAmount(filled),cancelled:textAmount(cancelled),
    remaining:state === 'rejected' ? '0' : textAmount(remaining),unit:plan.symbol,updatedAt:row.updated_at};
}

function pacificaOrderFills(file,plan,row,filled) {
  if (!file) return {journal:'unavailable'};
  const point = syncPoint(file,'pacifica',plan.account);
  const direct = file.events.filter(e => e.venue === 'pacifica' && e.account === plan.account &&
    e.importSource !== 'file' && (e.importSource === 'exchange' || point));
  const fills = direct.filter(e => e.type === 'fill' && e.orderId === plan.entryReference);
  const total = pacificaFillTotal(fills,{unit:row.symbol,side:row.side === 'bid' ? 'buy' : 'sell',
    createdAt:row.created_at,updatedAt:row.updated_at,limitPrice:row.order_type === 'limit' ? row.price : null});
  if (total == null) return {reason:'fillDetails'};
  const complete = point && point.count === direct.length && point.from <= row.created_at &&
    point.checkedAt >= row.updated_at && point.through >= row.updated_at;
  if (total > filled || (complete && total !== filled)) return {reason:'fillAmount'};
  return {journal:complete ? 'checked' : fills.length ? 'partial' : 'unavailable', journalFilled:textAmount(total)};
}

function pacificaInstrumentTypes(body) {
  if (body?.success !== true || !Array.isArray(body.data)) fail(tr('Pacificaの市場種別を取得できません。', 'Could not load Pacifica market types.'));
  const types = new Map();
  for (const row of body.data) {
    const symbol = instrument(row);
    if (types.has(symbol)) fail(tr('Pacificaの市場種別を一意に確認できません。', 'The Pacifica market type is ambiguous.'));
    types.set(symbol, row.instrument_type);
  }
  return types;
}

function positions(envelope, account) {
  if (!pacificaScope(envelope,account) || envelope.success !== true || !Array.isArray(envelope.data) || envelope.next_cursor != null ||
      (envelope.has_more != null && envelope.has_more !== false)) fail(tr('現在の建玉を照合できません。', 'Could not verify current positions.'));
  const values = new Map();
  for (const row of envelope.data) {
    const symbol = instrument(row);
    if (!pacificaScope(row,account) || values.has(symbol) || !['bid', 'ask'].includes(row.side)) fail(tr('建玉の区分を特定できません。', 'Could not identify the position type.'));
    const qty = units(decimal(row.amount, tr('建玉数量', 'Position size'), true));
    values.set(symbol, [row.side === 'bid' ? qty : -qty, timestamp(row.updated_at)]);
  }
  return values;
}

function pacificaRecords(account, fills, funding, prefix = [], staged = false) {
  if (!staged && fills.length + funding.length + prefix.length > MAX_ROWS) fail(tr('履歴が取込上限を超えています。', 'History exceeds the import limit.'));
  const records = [],
    ids = new Set();
  // Only the verified fill prefix is reused. Funding is always fetched in
  // full because that endpoint does not expose a time filter.
  for (const event of prefix) {
    ids.add('fill/' + event.id);
    records.push({ event, qty: units(event.quantity) * (event.side === 'buy' ? 1n : -1n) });
  }
  const base = (row, type) => {
    if (row.account != null && row.account !== account)
      fail(tr('Pacifica明細の口座が照会した口座と異なります。', 'The Pacifica record belongs to a different account.'));
    const symbol = instrument(row);
    const id = bigint(row.history_id, tr('履歴ID', 'Record ID')).toString();
    const identity = type + '/' + id;
    if (ids.has(identity)) fail(tr('履歴のページ間でIDが重複しました。再取得してください。', 'Duplicate IDs across history pages. Reload the history.'));
    ids.add(identity);
    return { type, account, venue: 'pacifica', symbol, time: timestamp(row.created_at), id };
  };
  for (const row of fills) {
    if (!['open_long', 'open_short', 'close_long', 'close_short'].includes(row.side))
      fail(tr('約定の増減区分が不明です。', 'Could not determine whether the fill added to or reduced the position.'));
    const buy = row.side === 'open_long' || row.side === 'close_short';
    const quantity = decimal(row.amount, tr('約定数量', 'Fill quantity'), true);
    const event = {
      ...base(row, 'fill'),
      side: buy ? 'buy' : 'sell',
      quantity,
      price: decimal(row.price, tr('約定価格', 'Fill price'), true),
      fee: decimal(row.fee, tr('手数料', 'Fee')), receiptField: 'trades/history.fee', receiptRaw: String(row.fee),
      ...(row.pnl != null && { reportedGross: decimal(row.pnl, tr('取引損益', 'Trade P&L')) }),
      ...(row.order_id != null ? {orderId:bigint(row.order_id,tr('注文ID', 'Order ID')).toString()} : {}),
    };
    records.push({ event, qty: units(quantity) * (buy ? 1n : -1n), opening: row.side.startsWith('open_') });
  }
  for (const row of funding) {
    if (!['bid', 'ask'].includes(row.side)) fail(tr('資金調達履歴の保有方向が不明です。', 'Unknown position side in funding history.'));
    const payout = decimal(row.payout, tr('資金調達額', 'Funding amount'));
    const amount = payout.startsWith('-') ? payout.slice(1) : '-' + payout;
    records.push({
      event: { ...base(row, 'funding'), amount, receiptField: 'funding/history.payout', receiptRaw: String(row.payout) },
      qty: units(decimal(row.amount, tr('資金調達時の建玉', 'Position at funding'), true)) * (row.side === 'bid' ? 1n : -1n),
    });
  }
  records.sort((a, b) => a.event.time - b.event.time || (BigInt(a.event.id) < BigInt(b.event.id) ? -1 : 1));
  return records;
}

function normalizePacifica(account, fills, funding, balance, prefix, staged) {
  const records = pacificaRecords(account, fills, funding, prefix, staged);
  const held = new Map(),
    last = new Map();
  for (const { event: e, qty, opening } of records) {
    const before = held.get(e.symbol) ?? 0n;
    const prev = last.get(e.symbol);
    if (prev && prev.time === e.time && prev.type !== e.type)
      fail(tr('同時刻の約定と資金調達の順序を確認できません。', 'Could not determine the order of fills and funding at the same timestamp.'));
    last.set(e.symbol, e);
    if (e.type === 'funding') {
      if (before !== qty) fail(tr('資金調達時の建玉と復元した数量が一致しません。', 'The position at funding does not match the reconstructed quantity.'));
    } else {
      const after = before + qty;
      if (opening === true ? before * qty < 0n :
          before * after < 0n || (opening === false && before * qty >= 0n))
        fail(tr('建玉ゼロの開始点から約定を復元できません。', 'Could not reconstruct fills from a zero position.'));
      held.set(e.symbol, after);
    }
  }
  for (const symbol of new Set([...held.keys(), ...balance.keys()])) {
    if ((held.get(symbol) ?? 0n) !== (balance.get(symbol)?.[0] ?? 0n))
      fail(tr('現在の建玉と履歴の数量が一致しません。', 'Current position sizes do not match the history.'));
  }
  return { version: 1, startsFlat: true, events: records.map((record) => record.event) };
}

export async function loadPacificaHistory(input, { fetcher = globalThis.fetch, withRiskEvidence = false, refresh, scan, [previewOnly]: preview } = {}) {
  const account = publicKey(input);
  if (refresh && (withRiskEvidence || refresh.point.venue !== 'pacifica' || refresh.point.account !== account)) syncFailed();
  const coverage = watchCoverage(fetcher);
  const get = (path, cursor, paginated = false) => {
    const url = new URL(path, PACIFICA);
    url.searchParams.set('account', account);
    if (paginated) url.searchParams.set('limit', '200');
    if (refresh && path === 'trades/history') url.searchParams.set('start_time', refresh.boundary);
    if (cursor) url.searchParams.set('cursor', cursor);
    return request(coverage.read, url, {}, pacificaAmounts).then(body => {
      if (scan && coverage.partial) fail(tr('Pacificaの応答が一部しか届いていません。', 'Partial Pacifica response.'));
      return body;
    });
  };
  const [before, types] = await Promise.all([
    get('positions').then(body => positions(body, account)),
    request(coverage.read, new URL('info', PACIFICA)).then(pacificaInstrumentTypes),
  ]);
  const isPerpetual = (row) => {
    const symbol = instrument(row);
    const type = types.get(symbol);
    if (type === 'spot') return false;
    if (type !== 'perpetual') fail(symbol + tr(' の市場種別を確認できません。', ' has an unverified market type.'));
    return true;
  };
  const [fills, funding] = await Promise.all([
    collectPages((cursor) => get('trades/history', cursor, true), body => pacificaPage(body,account), isPerpetual,
      { scan, preview, stream: 'fills', getTime: row => timestamp(row.created_at), identity: row => bigint(row.history_id).toString() }),
    collectPages((cursor) => get('funding/history', cursor, true), body => pacificaPage(body,account), null,
      { scan, preview, stream: 'funding', getTime: row => timestamp(row.created_at), identity: row => bigint(row.history_id).toString() }),
  ]);
  const after = positions(await get('positions'), account);
  if (coverage.partial) fail(tr('Pacificaの応答が一部しか届いていません。再取得してください。', 'Partial Pacifica response. Reload the history.'));
  for (const symbol of new Set([...before.keys(), ...after.keys()])) {
    const a = before.get(symbol),
      b = after.get(symbol);
    if (!a || !b || a[0] !== b[0] || a[1] !== b[1])
      fail(tr('取得中に建玉が更新されました。再取得してください。', 'Positions changed during the request. Reload the history.'));
  }
  if (refresh && fills.some(row => timestamp(row.created_at) < refresh.boundary)) syncFailed();
  // Missing earlier fills preclude a flat start and funding allocation.
  // Expose only individually checked fills, in a non-journal shape.
  if (preview?.partial) return { fills: pacificaRecords(account, fills, []) };
  const prefix = refresh?.events.filter(e => e.type === 'fill' && e.time < refresh.boundary);
  if (prefix?.some(e => types.get(e.symbol) !== 'perpetual')) syncFailed();
  const history = normalizePacifica(account, fills, funding, after, prefix, Boolean(scan));
  if (refresh) verifyRetained(refresh.events, history.events);
  if (withRiskEvidence) {
    const cashflows = fills.map(row => ({
      time:timestamp(row.created_at),
      amount:row.pnl == null ? null : textAmount(fixedDecimal(decimal(row.pnl, tr('取引損益', 'Trade P&L'))) - fixedDecimal(decimal(row.fee, tr('手数料', 'Fee')))),
    }));
    for (const row of funding) cashflows.push({time:timestamp(row.created_at),amount:decimal(row.payout, tr('資金調達額', 'Funding amount'))});
    return { history, cashflows };
  }
  return history;
}

function bulkTime(value) {
  // Published closed-position openTime/closeTime are epoch nanoseconds.
  const ns = bigint(value, tr('建玉の日時', 'Position timestamp'));
  return [timestamp(Number(ns / 1_000_000n)), String(ns % 1_000_000n).padStart(6, '0').replace(/0+$/, '')];
}

// Legacy settlements and fullAccount can omit the flag on master rows.
// An isolated key must always be explicit and distinct from the master.
export function bulkSubaccount(row, account, { requireFlag = false } = {}) {
  if (row.iso === true) {
    const key = publicKey(row.isoPubkey);
    if (key !== account) return key;
  } else if ((row.iso === false || (!requireFlag && row.iso === undefined)) && row.isoPubkey == null) {
    return null;
  }
  fail(tr('BULKの口座区分を照合できません。', 'Could not verify the BULK account type.'));
}

// Retain an owner-authenticated fragment whose account lane is ambiguous.
// This sentinel is never admitted to the economic ledger.
export function bulkReviewLane(row, account, options, allowUnknown) {
  try { return bulkSubaccount(row, account, options); }
  catch (error) { if (allowUnknown) return '?'; throw error; }
}

export function completeBulkPages(fetcher) {
  return async (...args) => {
    const response = await fetcher(...args);
    if (partialResponse(response)) {
      const error = new ExchangeRequestError(tr('BULKの応答が一部しか届いていません。',
        'Partial BULK response. Reload the history.'));
      error.partialBulk = true;
      throw error;
    }
    return response;
  };
}

export async function loadBulkPositions(input, { fetcher = globalThis.fetch, scan, stream = 'settlements', allowUnknownScope = false, [previewOnly]: preview } = {}) {
  const account = publicKey(input);
  let coverage, interval;
  const rows = await collectPages(
    (cursor) =>
      request(completeBulkPages(fetcher), BULK, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ type: 'positions', user: account, limit: 200, ...(cursor && { cursor }) }),
      }, bulkSettlementAmounts, bulkReceipts),
    (body) => {
      // Older BULK API returns a bounded list, without a continuation token.
      if (Array.isArray(body)) {
        if (interval) fail(tr('BULKの履歴形式が取得中に変化しました。', 'The BULK history format changed during the request.'));
        coverage = 'unknown';
        return { data: body.map((item) => item.positions), next: null, missing: true };
      }
      const p = body?.page;
      if (!['complete', 'partial', 'unknown'].includes(p?.coverage)) fail(tr('BULKの履歴範囲を読み取れません。', 'Could not read BULK history coverage.'));
      const start = bigint(p.startSlot, tr('開始スロット', 'Start slot')),
        end = bigint(p.endSlot, tr('終了スロット', 'End slot')),
        asOf = bigint(p.asOfSlot, tr('基準スロット', 'Reference slot'));
      const min = p.minAvailableSlot == null ? null : bigint(p.minAvailableSlot, tr('最古のスロット', 'Earliest slot'));
      if (start > end || end > asOf || (p.coverage === 'complete' && min !== null && min > start))
        fail(tr('BULKの履歴期間が一致しません。', 'BULK history periods do not match.'));
      const range = [start, end, asOf].join('/');
      if (interval != null && (interval !== range || coverage !== p.coverage))
        fail(tr('BULKの履歴範囲が取得中に変化しました。', 'BULK history coverage changed during the request.'));
      coverage = p.coverage;
      interval = range;
      return { data: body.data, next: nextCursor(p.hasMore, p.nextCursor), missing: p.coverage !== 'complete' || end !== asOf,sourceRange:{unit:'slot',from:String(start),to:String(asOf)} };
    }, null, { scan, preview, stream, getTime: row => bulkTime(row.closeTime)[0],
      identity: row => JSON.stringify([row.owner, bulkReviewLane(row, account, {}, allowUnknownScope), row.symbol, row.closeSlot ?? row.closeTime, row.sequence ?? row.openTime]) }
  );
  const seen = new Set();
  const positions = rows
    .map((row) => {
      if (row?.owner !== account) fail(tr('BULKから異なる口座の履歴が返されました。', 'BULK returned history for another account.'));
      const symbol = instrument(row);
      const subaccount = bulkReviewLane(row, account, {}, allowUnknownScope);
      const [openedAt, openedSubMs] = bulkTime(row.openTime),
        [closedAt, closedSubMs] = bulkTime(row.closeTime);
      if (closedAt < openedAt || (closedAt === openedAt && closedSubMs < openedSubMs))
        fail(tr('決済日時が開始日時より前です。', 'The close time precedes the opening time.'));
      if (interval) {
        const slot = bigint(row.closeSlot, tr('決済スロット', 'Closing slot')),
          seq = bigint(row.sequence, tr('決済の順序', 'Closing sequence'));
        const [start, end] = interval.split('/').map(BigInt);
        if (slot < start || slot > end) fail(tr('BULKの取得期間外の明細です。', 'A BULK record falls outside the requested period.'));
        const identity = [subaccount ?? account, symbol, slot, seq].join('/');
        if (seen.has(identity)) fail(tr('BULKの決済履歴が重複しています。', 'Duplicate BULK close records.'));
        seen.add(identity);
      }
      return {
        symbol,
        subaccount,
        volume: row.totalVolume == null ? null : decimal(row.totalVolume, tr('往復数量', 'Round-trip quantity')),
        closeSlot: row.closeSlot == null ? null : bigint(row.closeSlot, tr('決済スロット', 'Closing slot')).toString(),
        signedQuantity: row.quantity == null ? null : decimal(row.quantity, tr('数量', 'Quantity')),
        openedAt, openedSubMs,
        closedAt, closedSubMs,
        scopeKnown: typeof row.iso === 'boolean',
        reason: typeof row.closeReason === 'string' ? row.closeReason : '不明',
        realized: decimal(row.realizedPnl, tr('確定損益', 'Realized P&L')),
        fees: decimal(bulkReceipt(row.fees), tr('手数料', 'Fee')),
        funding: decimal(bulkReceipt(row.funding), tr('資金調達', 'Funding')),
        entry: decimal(row.avgOpenPrice, tr('平均建値', 'Average entry price'), true),
        exit: decimal(row.avgClosePrice, tr('平均決済値', 'Average exit price'), true),
      };
    })
    .sort((a, b) => b.closedAt - a.closedAt);
  return { coverage, interval, positions };
}

const el = (tag, text) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
};

function rowsByHundred(container, rows, draw) {
  if (!rows.length) return;
  const list = el('div'),
    more = el('button', tr('次の100件', 'Next 100'));
  more.type = 'button';
  let offset = 0;
  function appendPage() {
    const chunk = rows.slice(offset, offset + 100);
    for (const row of chunk) list.append(draw(row));
    offset += chunk.length;
    more.hidden = offset >= rows.length;
  }
  more.addEventListener('click', appendPage);
  container.append(list, more);
  appendPage();
}

function showBulk(container, result) {
  const coverageText = {
    complete: tr('API指定期間の全ページを取得', 'All pages loaded for the requested period'),
    partial: tr('一部期間の記録が欠損', 'Some periods have missing records'),
    unknown: tr('取得可能な範囲のみ・全期間の網羅性は不明', 'Available records only. Full coverage is unknown.'),
  };
  container.replaceChildren(
    el('p', tr('BULK決済済み建玉 ', 'BULK closed positions ') + result.positions.length + tr('件 ｜ ', ' · ') + coverageText[result.coverage])
  );
  if (result.interval) {
    const [from, to] = result.interval.split('/');
    container.append(el('small', tr('対象スロット ', 'Slots ') + from + tr(' 〜 ', ' – ') + to));
  }
  if (!result.positions.length) return;
  container.append(el('p', tr('確定損益・手数料・資金調達は取引所が返した各項目です（USD）。', 'Realized P&L, fees and funding are shown separately as reported by the exchange (USD).')));
  rowsByHundred(container, result.positions, (p) => {
    const details = el('details');
    details.append(
      el(
        'summary',
        p.symbol +
          tr(' ｜ ', ' · ') +
          new Date(p.closedAt).toISOString().slice(0, 16).replace('T', ' ') +
          tr(' UTC ｜ 確定損益 $', ' UTC · Realized P&L $') +
          p.realized
      )
    );
    details.append(
      el('p', tr('BULK集計の開始時刻 ', 'BULK settlement open time ') + new Date(p.openedAt).toISOString() + tr('　決済 ', ' · Closed ') + new Date(p.closedAt).toISOString()),
      el(
        'p',
        tr('平均建値 $', 'Avg. entry $') +
          p.entry +
          tr('　平均決済値 $', ' · Avg. exit $') +
          p.exit +
          tr('　手数料 $', ' · Fee $') +
          p.fees +
          tr('　資金調達 $', ' · Funding $') +
          p.funding +
          tr('　決済理由 ', ' · Close reason ') +
          (p.reason === '不明' ? tr('不明', 'Unknown') : p.reason)
      )
    );
    return details;
  });
}

const bulkSymbols = (symbols) => symbols.slice(0, 5).join(tr('、', ', ')) + (symbols.length > 5 ? tr(' ほか', ' and more') : '');

function bulkOpenSummary({ importedOpenCount, openReview }) {
  const { snapshotsComplete, candidateCount, heldSymbols } = openReview;
  const symbols = bulkSymbols(heldSymbols);
  if (!snapshotsComplete)
    return tr(
      ' 履歴取得の前後で現在の建玉を確認できず、保有中の総件数は不明です。' +
        '保有中の建玉' + (symbols ? '（' + symbols + '）' : '') + 'の取り込みを保留しました。',
      ' Could not verify positions before and after loading history. The total number of open positions is unknown. ' +
        'Open positions' + (symbols ? ' (' + symbols + ')' : '') + ' were not imported.'
    );
  if (!candidateCount) return '';
  const summary = tr(
    ` 保有中 ${importedOpenCount} / ${candidateCount}件を照合。`,
    ` Verified ${importedOpenCount} of ${candidateCount} open positions.`
  );
  if (importedOpenCount === candidateCount) return summary;
  const remaining = candidateCount - importedOpenCount;
  return summary + tr(
    `取得前後の建玉と履歴から見つかった候補のうち、残り${remaining}件（${symbols}）は取り込みを保留しました。` +
      '照合保留の明細で不足範囲を確認できます。',
    ` Skipped ${remaining} candidates (${symbols}). See the unresolved records for coverage details.`
  );
}

// Saving is separate from lookup. A change of account, PDA or tab invalidates
// the button as well as any ongoing per-position requests.
function nativeImportControls(output, venue, data, account, index, active, onNativeImport, getHistory, atStart, scan, openNext) {
  if (!onNativeImport) return;
  const phoenix = venue === 'phoenix';
  const rows = phoenix ? data : data.positions;
  if (!rows.length) return;
  const controls = el('div'), message = el('p'), help = el('small');
  controls.className = 'review-tools';
  message.className = 'review-status';
  message.setAttribute('role', 'status');
  const save = el('button', tr('取引レビューに取り込む', 'Import into Trade review'));
  const update = el('button', tr('差分を照合して取り込む', 'Verify and import updates'));
  update.type = 'button';
  const previous = new Set((atStart?.nativePositions ?? []).filter(p => p.venue === 'phoenix' &&
    p.account === account && p.subaccount.startsWith('PDA ' + index + ' / ') && p.phoenixSummaryHash).map(p => p.nativeId));
  const cancel = el('button', tr('照合を中断', 'Stop verification'));
  save.type = cancel.type = 'button';
  save.dataset.nativeImport = venue;
  cancel.hidden = true;
  const scope = el('select');
  if (phoenix && rows.length > 100) {
    const label = el('label', tr('取込範囲', 'Import range'));
    scope.append(new Option(tr('直近100件', 'Last 100 closes'), '100'),
      new Option(tr('取得した全期間', 'All loaded history'), 'all'));
    label.append(scope);
    controls.append(label);
  }
  const selected = () => scope.value === '100' ? rows.slice(0, 100) : rows;
  const jupiter = phoenix ? null : jupiterImport(account, data);
  function describe() {
    const n = phoenix ? selected().filter(p => p.complete).length : jupiter.positions.length;
    help.textContent = (phoenix
      ? tr(`全サブ口座の対象建玉${n}件を1件ずつ追加照会し、約定と決済額が合うものを保存します。`,
        `Fetch fills for ${n} positions across subaccounts and save reconciled closes. `)
      : tr(`取引所の最新建玉と照合した決済${n}件が対象です。過去の未照合分は保存しません。`,
        `Eligible closes verified against the latest positions · ${n}. Earlier unverified periods are excluded. `)) +
      tr('表示の絞り込みにかかわらず、同じ建玉は更新し、ほかの保存済み履歴は残します。',
        'View filters do not apply. Matching positions are updated and other saved history is kept.');
    save.disabled = !n;
    update.hidden = !phoenix || !n || journalBaseline(atStart,venue,account) !== journalBaseline(getHistory?.(),venue,account) ||
      !selected().some(row => row.complete && previous.has(row.id));
    if (!update.hidden) help.textContent += tr(
      ' 差分取込では、選択範囲の新規・変更分と各サブ口座で保存済みの直近1件の約定を再取得します。他の決済集計が同じ建玉は保存済みの約定を使います。',
      ' Updates fetch fills for new or changed closes and the most recent saved close per subaccount in the selected range. Other unchanged summaries reuse saved fills.'
    );
  }
  scope.onchange = () => { message.textContent = ''; describe(); };
  describe();
  controls.append(save, ...(phoenix ? [update] : []), cancel);
  output.prepend(help, controls, message);
  let savedBaseline, savedScan;
  const runImport = async incremental => {
    if (save.disabled || active.aborted) return;
    const controller = new AbortController();
    const signal = AbortSignal.any([active, controller.signal]);
    const current = () => save.isConnected && !signal.aborted;
    update.disabled = save.disabled = scope.disabled = true;
    cancel.hidden = !phoenix;
    cancel.onclick = () => controller.abort();
    const progress = (n, total) => {
      if (current()) message.textContent = tr(`約定を照合中　${n} / ${total}件`, `Verifying fills · ${n} of ${total}`);
    };
    try {
      const batch = selected();
      const checkRevision = () => {
        if (incremental && (!atStart || journalBaseline(getHistory?.(),venue,account) !== journalBaseline(atStart,venue,account))) syncFailed();
      };
      checkRevision();
      if (savedScan) {
        const baseline = journalBaseline(getHistory?.(), venue, account);
        if (baseline !== savedBaseline) syncFailed();
        scan = await openNext(savedScan, baseline);
        savedScan = null;
      }
      if (phoenix) progress(0, batch.length);
      const result = phoenix ? await (await import('./phoenix-import.js')).phoenixImport(account, index, batch,
        { signal, onProgress: progress, saved: incremental ? atStart.nativePositions : undefined,
          limited: batch.length < rows.length, scan }) : jupiter;
      if (!current()) return;
      checkRevision();
      cancel.hidden = true;
      if (!result.positions.length) throw Error(tr('照合できた決済がありません。保存済みの履歴は変わりません。',
        'No verified closes. Saved history is unchanged.'));
      message.textContent = tr('端末に保存中…', 'Saving on this device…');
      await scan?.assertCurrent();
      const jump = await onNativeImport(result, current, scan);
      await scan?.finish();
      savedScan = scan?.id;
      savedBaseline = journalBaseline(getHistory?.(), venue, account);
      if (current()) message.textContent = tr(`決済済み建玉${result.positions.length}件を保存しました。照合保留${result.excluded}件。`,
        `Saved closed positions · ${result.positions.length}. Excluded · ${result.excluded}.`);
      if (current() && incremental) message.append(tr(
        ` 保存済みの約定を再利用した建玉${result.reused}件。`,
        ` Reused saved fills for ${result.reused} positions.`));
      if (current() && jump) message.append(' ', jump);
    } catch (error) {
      if (!active.aborted && save.isConnected) message.textContent = signal.aborted
        ? tr('照合を中断しました。保存済みの履歴は変わりません。', 'Verification stopped. Saved history is unchanged.')
        : error.message;
    } finally {
      cancel.hidden = true;
      update.disabled = save.disabled = scope.disabled = false;
      if (current()) describe();
    }
  };
  save.onclick = () => runImport(false);
  update.onclick = () => runImport(true);
}

export function renderAccount(container, { venue, getHistory, onHistory, onNativeImport, spot = [], signal, renderExit, selection, spotCache, onSpotChange }) {
  const name = { pacifica: 'Pacifica', bulk: 'BULK', jupiter: 'Jupiter Perps', phoenix: 'Phoenix Perp' }[
    venue
  ];
  if (!name) return;
  const details = el('details');
  details.append(el('summary', name + tr(' 公開アドレスで履歴を読む', ' · Look up history by public address')));
  const form = el('form'),
    label = el('label', tr('Solana公開アドレス ', 'Public Solana address '));
  const input = el('input'),
    button = el('button', tr('履歴を取得', 'Load history'));
  const output = el('div'),
    status = el('p');
  input.type = 'text';
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.required = true;
  input.maxLength = 44;
  button.type = 'submit';
  status.setAttribute('role', 'status');
  label.append(input);
  form.append(label);
  const index = el('input');
  if (venue === 'phoenix') {
    const indexLabel = el('label', 'Trader PDA index ');
    index.type = 'number';
    index.min = '0';
    index.max = '255';
    index.value = '0';
    index.required = true;
    indexLabel.append(index);
    form.append(indexLabel);
  }
  const preview = el('button', tr('保存せずに履歴を見る', 'View history without saving'));
  preview.type = 'submit';
  preview.dataset.historyPreview = '';
  const resume = el('button', tr('保存位置から再開', 'Resume from saved page'));
  resume.type = 'submit';
  resume.dataset.historyResume = '';
  resume.hidden = true;
  form.append(preview, button, resume);
  const checkpoint = el('p');
  checkpoint.setAttribute('role', 'status');
  const scanScope = () => ['live', venue, input.value.trim(), venue === 'phoenix' ? String(index.value) : '', 'account-api'];
  async function showProgress() {
    const scope = scanScope(), key = JSON.stringify(scope);
    resume.hidden = true;
    checkpoint.textContent = '';
    if (!globalThis.PerpAtlasOrderDecision.validPublicKey(scope[2])) return;
    try {
      const info = await scanProgress(scope);
      if (JSON.stringify(scanScope()) !== key) return;
      resume.hidden = !info?.pages || info.complete || info.baseline !== journalBaseline(getHistory?.(), venue, scope[2]);
      checkpoint.textContent = describeScan(info);
    } catch (error) {
      if (JSON.stringify(scanScope()) === key) checkpoint.textContent = error.message;
    }
  }
  input.addEventListener('input', showProgress);
  index.addEventListener('input', showProgress);
  const delta = el('button', tr('差分を照合して取り込む', 'Verify and import updates'));
  delta.type = 'submit';
  const syncInfo = el('p');
  const updates = ['bulk', 'pacifica', 'jupiter'].includes(venue);
  function showSyncInfo() {
    if (venue === 'jupiter') {
      const saved = savedJupiter(getHistory?.(), input.value.trim());
      delta.hidden = syncInfo.hidden = !onNativeImport || !saved.length;
      syncInfo.textContent = !saved.length ? '' : tr(
        '前回の最終決済と、各建玉アドレスの最新の取引を開始時点から再照合します。それ以前の訂正は「履歴を取得」で確認してください。',
        'Updates recheck your last saved close and the latest cycle of each position address from entry. Use Load history for earlier corrections.');
      return;
    }
    const point = syncPoint(getHistory?.(), venue, input.value.trim());
    delta.hidden = syncInfo.hidden = !point;
    if (!point) {
      syncInfo.textContent = '';
      return;
    }
    const checked = new Date(point.checkedAt).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
    const range = venue === 'bulk' ? tr('スロット ', 'slots ') + point.from + '–' + point.through
      : [point.from, point.through].map(t => new Date(t).toISOString()).join(' – ');
    syncInfo.textContent = tr(
      `前回の照合 ${checked}（${range}）。${venue === 'bulk' ? '約定と資金調達' : '約定'}の直近分を重ねて取り込みます。それ以前の訂正は「履歴を取得」で確認してください。`,
      `Last checked ${checked} (${range}). Updates recheck recent ${venue === 'bulk' ? 'fills and funding' : 'fills'}. Use Load history to check older corrections.`
    );
  }
  if (updates) {
    form.append(delta);
    input.addEventListener('input', showSyncInfo);
    showSyncInfo();
  }
  details.append(
    el(
      'p',
      tr('入力した公開アドレスを', 'Your public address is sent to the ') +
        name +
        tr('の公開APIに送ります。', ' public API. ') +
        (venue === 'pacifica'
          ? tr('数量を照合できた約定と資金調達履歴は、この端末に取り込みます。', 'Fills and funding records with verified quantities are imported on this device.')
          : venue === 'bulk' ? tr('取り込み時に、この口座の注文操作の記録があれば、注文履歴と未約定注文も照会し、該当する注文を端末に保存します。',
            'If this account has saved order clicks, importing also checks order history and open orders and saves relevant orders on this device.')
          : tr('取引所の履歴をこの画面に表示します。', 'Exchange history is displayed here.')) +
        tr(' 途中から再開するため、取得したページをこの端末に保存します。', ' Pages are saved on this device so you can resume an interrupted import.')
    ),
    el('p', tr('「保存せずに履歴を見る」では取引所に直接照会し、取得した明細と再開用ページを保存しません。ファイルは不要です。',
      'View history without saving reads directly from the exchange. It saves neither records nor resume pages. No file is needed.')),
    form, checkpoint,
    ...(updates ? [syncInfo] : []),
    status,
    output
  );
  container.replaceChildren(details);
  let inquiry, updatePositions, viewing = false;
  const clearResult = () => {
    const hadBulkPreview = venue === 'bulk' && output.childElementCount > 0;
    inquiry?.abort();
    viewing = false;
    updatePositions = null;
    output.replaceChildren();
    status.textContent = hadBulkPreview
      ? tr('アドレスが変わりました。履歴を取得し直してください。', 'The address changed. Reload the history.') : '';
  };
  globalThis.addEventListener?.('perp-account-erasing', ({detail}) => {
    if (detail.venue !== venue || detail.account !== input.value.trim()) return;
    input.value = '';
    clearResult();
    showProgress();
    showSyncInfo();
  }, { signal });
  input.addEventListener('input', clearResult);
  if (venue === 'phoenix') index.addEventListener('input', clearResult);
  // This path never opens a durable scan or enters the journal import code.
  // In particular the Pacifica preview must not implicitly commit a full sync.
  const dismiss = () => {
    if (!viewing) return;
    clearResult();
    status.textContent = '';
    input.value = '';
    checkpoint.textContent = syncInfo.textContent = '';
    resume.hidden = delta.hidden = true;
  };
  details.addEventListener('toggle', () => { if (!details.open) dismiss(); });
  signal?.addEventListener('abort', dismiss, {once:true});
  async function showPreview() {
    if (button.disabled || !form.reportValidity()) return;
    clearResult();
    viewing = true;
    inquiry = new AbortController();
    const active = signal ? AbortSignal.any([signal, inquiry.signal]) : inquiry.signal;
    const scope = JSON.stringify(scanScope());
    const current = () => !active.aborted && container.isConnected && scope === JSON.stringify(scanScope());
    const fetcher = (url, init = {}) => fetch(url, {...init,
      signal:init.signal ? AbortSignal.any([active,init.signal]) : active});
    const clear = el('button', tr('表示を消す', 'Clear preview'));
    clear.type = 'button';
    clear.onclick = dismiss;
    const results = el('div');
    output.append(clear, results);
    status.textContent = tr('履歴を照会中…', 'Loading history…');
    try {
      const owner = publicKey(input.value);
      if (venue === 'bulk') {
        const data = await loadBulkPositions(owner, {fetcher:completeBulkPages(fetcher), allowUnknownScope:true});
        if (!current()) return;
        showBulk(results, data);
        const orders = el('button',tr('通常口座の注文履歴と未約定注文を見る','View standard account orders and open orders'));
        orders.type = 'button';
        const list = el('div');
        results.prepend(orders,list);
        orders.onclick = async () => {
          if (!current() || orders.disabled) return;
          orders.disabled = true;
          try {
            const {loadBulkOrders} = await import('./bulk-orders.js');
            if (!current()) return;
            const data = await loadBulkOrders(owner, {fetcher,signal:active});
            if (!current()) return;
            list.replaceChildren(el('p',tr('通常注文（SOL・BTC・ETH）','Standard orders (SOL, BTC, ETH)')+' · '+data.orders.length));
            rowsByHundred(list,data.orders, o => nativeDetails((o.symbol ?? 'SOL')+' · '+o.side+' · '+o.status,
              [o.orderId, (o.status==='open' ? tr('作成 ', 'Created ') : tr('終了 ', 'Ended '))+iso(o.time),
                tr('予定 / 成立 ', 'Ordered / filled ')+o.quantity+' / '+o.filled]));
          } catch (error) {
            if (current()) { list.textContent = error.message; orders.disabled = false; }
          }
        };
      } else if (venue === 'pacifica') {
        const history = await loadPacificaHistory(owner,{fetcher});
        if (!current()) return;
        results.append(el('p',tr('約定・資金調達','Fills and funding')+' · '+history.events.length));
        rowsByHundred(results, history.events.slice().reverse(), row => nativeDetails(
          iso(row.time)+' · '+row.symbol+' · '+(row.type==='fill' ? row.side : tr('資金調達','Funding')),
          row.type==='fill' ? [row.quantity+' × '+row.price, tr('手数料 ', 'Fee ')+row.fee,
            tr('注文ID ', 'Order ID ')+(row.orderId ?? '—'), tr('約定ID ', 'Fill ID ')+row.id]
            : [tr('費用（受取は負） ', 'Cost (negative for credits) ')+row.amount]));
      } else if (venue === 'jupiter') {
        const rows = await loadJupiterTrades(owner,{fetcher});
        if (!current()) return;
        results.append(el('p',tr('約定・担保の変動','Fills and collateral changes')+' · '+rows.length));
        rowsByHundred(results,rows,row=>nativeDetails(row.title,row.lines));
      } else {
        const pda = Number(index.value);
        const rows = await loadPhoenixPositions(owner,pda,{fetcher,signal:active});
        if (!current()) return;
        results.append(el('p',tr('決済済み建玉 ', 'Closed positions ')+rows.length+' · PDA '+pda));
        rowsByHundred(results,rows,row=>showPhoenixPosition(owner,pda,row,null,active));
      }
      if (current()) status.textContent = tr('表示のみ。履歴を保存していません。','Preview only. History was not saved.');
    } catch (error) { if (current()) status.textContent = error.message; }
  }
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (button.disabled) return;
    if (!e.submitter || e.submitter === preview) return showPreview();
    viewing = false;
    inquiry?.abort();
    updatePositions = null;
    inquiry = new AbortController();
    const active = signal ? AbortSignal.any([signal, inquiry.signal]) : inquiry.signal;
    delta.disabled = button.disabled = true;
    input.disabled = true;
    index.disabled = true;
    output.replaceChildren();
    status.textContent = tr('履歴を照会中…', 'Loading history…');
    let scan;
    try {
      const owner = publicKey(input.value), atStart = getHistory?.();
      const selectedScope = scanScope();
      const options = {
        signal: active,
        onProgress: info => {
          if (!active.aborted) {
            checkpoint.textContent = describeScan(info);
            resume.hidden = info.complete === true;
          }
        },
      };
      scan = await openHistoryScan(selectedScope, { ...options, resume: e.submitter === resume,
        kind: e.submitter === delta ? 'update' : 'full', baseline: journalBaseline(atStart, venue, owner) });
      const openNext = (after, baseline) => openHistoryScan(selectedScope, { ...options, after, baseline });
      const refresh = scan.kind !== 'update' ? null : venue === 'jupiter'
        ? savedJupiter(atStart, owner) : await prepareSync(atStart, venue, owner);
      const current = () => !active.aborted && container.isConnected && input.value.trim() === owner;
      if (!current()) return;
      if (venue === 'bulk') {
        if (!refresh) {
          const data = await loadBulkPositions(owner, { scan, stream: 'preview-settlements', allowUnknownScope: true });
          if (!current()) return;
          showBulk(output, data);
          status.textContent = tr('取得しました。', 'History loaded.');
        }
        const sync = el('button', tr('約定・資金調達を照合して取引レビューに取り込む', 'Verify fills and funding, then import into Trade review'));
        sync.type = 'button';
        output.prepend(sync);
        const importBulk = async (update) => {
          if (sync.disabled || active.aborted || !sync.isConnected) return;
          const sourceFile = update ?? getHistory?.();
          const revision = sourceFile?.revision;
          const baseline = journalBaseline(update ? atStart : sourceFile,venue,owner);
          if (owner !== input.value.trim()) {
            status.textContent = tr('アドレスが変わりました。履歴を取得し直してください。', 'The address changed. Reload the history.');
            return;
          }
          delta.disabled = sync.disabled = button.disabled = input.disabled = true;
          try {
            status.textContent = tr('約定・決済履歴と現在の建玉を照合中…', 'Verifying fills, closes and current positions…');
            const { loadBulkHistory, keepBulkHistory } = await import('./bulk-history.js');
            const { allPlans } = await import('./storage.js');
            const { trackedPlan } = await import('./bulk-plan-match.js');
            const plans = (await allPlans()).filter(p => p.account === owner && trackedPlan(p));
            if (!sync.isConnected || active.aborted || owner !== input.value.trim()) return;
            // Stop both paginated walks if the source view closes or another
            // tab invalidates it. A failed ledger read also cancels the order walk.
            const run = new AbortController();
            const signal = AbortSignal.any([active, run.signal]);
            const fetcher = (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, signal]) });
            let orderFailure;
            const [r, orders] = await Promise.all([
              loadBulkHistory(owner, { includeOpen: true, fetcher, refresh: update, scan, previousCheckpoint: syncPoint(getHistory?.(), venue, owner) }),
              plans?.length ? import('./bulk-orders.js').then(m => m.loadBulkOrders(owner, { signal, scan })).catch(error => {
                orderFailure = error;
                return null;
              }) : null,
            ]).finally(() => run.abort());
            if (!sync.isConnected || active.aborted || owner !== input.value.trim()) return;
            // A delta must keep its original overlap until all streams agree.
            // If the order walk fails, suspend old matches but retain the sync point.
            if (update && orderFailure) {
              if (getHistory?.()?.bulkOrders?.some(book => book.account === owner))
                await onHistory(r.confirmedHistory, null, { account: owner, partial: true }, { revision, owner, baseline, current, scan });
              throw orderFailure;
            }
            if (r.partial) {
              if (getHistory?.()?.bulkOrders?.some(book => book.account === owner))
                await onHistory(r.confirmedHistory, null, { account: owner, partial: true }, { revision, owner, baseline, current, scan });
              throw Error(tr('BULKの応答が一部しか届いていません。約定・資金調達の履歴を維持しました。再取得してください。',
                'Partial BULK response. Saved fills and funding are unchanged. Reload the history.'));
            }
            // The first preview can predate a close that the import just fetched.
            showBulk(output, r.native);
            output.prepend(sync);
            if (r.gaps.length) output.append(bulkGapPanel(r.gaps));
            let summary = bulkOpenSummary(r);
            const derived = r.confirmedHistory.events.filter(e => e.liquidation).length;
            if (derived) summary += tr(
              ` 部分清算${derived}件の数量を前後の資金調達明細と決済集計で照合しました。元の数量は取引詳細に表示します。`,
              ` Verified ${derived} partial liquidation size(s) against funding balances and settlements. Original sizes appear in trade details.`);
            if (r.unassignedFundingSymbols.length) {
              const symbols = bulkSymbols(r.unassignedFundingSymbols);
              summary += tr(
                ` 建玉への帰属が未確認の資金調達は口座明細に記録し、市場の建玉履歴を保留しました（${symbols}）。`,
                ` Recorded unattributed funding on the account; position histories remain unresolved for (${symbols}).`
              );
            }
            if (r.offGridSymbols.length) {
              const symbols = bulkSymbols(r.offGridSymbols);
              summary += tr(
                ` 約定数量が最小単位に合わない口座・市場の履歴は保留しました（${symbols}）。`,
                ` Skipped accounts and markets with fill sizes outside the quantity increment (${symbols}).`
              );
            }
            if (!update && r.checkedRange)
              checkFullHistory(getHistory?.()?.events ?? [], r.confirmedHistory.events, { venue, account: owner }, r.checkedRange);
            const hasEvents = r.confirmedHistory.events.length > 0;
            if (!hasEvents && !plans?.length && !r.gaps.length)
              throw new Error(tr('取り込める照合済みの建玉がありません。', 'No verified positions are available to import.') + summary);
            await scan.assertCurrent();
            await onHistory(r.confirmedHistory, keepBulkHistory, { account: owner, orders, plans,
              orderFills: r.orderFills, gaps: r.gaps }, { revision, owner, baseline, current, scan, point: r.checkpoint });
            if (!orderFailure) await scan.finish();
            await showProgress();
            showSyncInfo();
            if (update) {
              const added = r.confirmedHistory.events.length - update.events.length;
              summary += tr(` 差分を反映しました（追加${added}件）。`, ` Updates verified. New records: ${added}.`);
            }
            if (plans.length) {
              summary += orders ? tr(' 注文状況を更新しました。「保存した計画」で注文IDを確認できます。',
                ' Order status updated. Review order IDs in Saved plans.')
                : tr(' 注文状況は照合できません。再取得してください。', ' Order status is unavailable. Reload the history.');
              if (orderFailure) summary += ' ' + orderFailure.message;
            }
            if (plans?.length && orders) {
              const link = el('a', tr('保存した計画で注文IDを確認 →', 'Review order IDs in Saved plans →'));
              link.href = '#plans';
              sync.after(link);
            }
            status.textContent = (hasEvents ? r.importedCount + ' / ' + r.native.positions.length +
              tr('件の決済済み建玉を照合し、約定・資金調達の明細を取り込みました。', ' closed positions verified. Fills and funding imported.')
              : tr('今回取り込める照合済みの建玉はありません。', 'No verified positions to import this time.')) + summary;
          } catch (error) {
            if (!sync.isConnected) return;
            let message = error.message;
            if (error.reconciliation && current()) await scan.recordMismatch(error.reconciliation);
            if (error.partialBulk && current()) {
              if (update) {
                message = tr('差分の連続性を確認できません。履歴を取得し直してください。',
                  'Could not verify continuity. Reload the history.');
              } else if (getHistory?.()?.bulkOrders?.some(book => book.account === owner)) {
                try {
                  await scan.assertCurrent();
                  await onHistory({ version: 1, startsFlat: true, events: [] }, null,
                    { account: owner, partial: true }, { revision, owner, baseline, current, scan });
                } catch (failure) { message = failure.message; }
              }
            }
            status.textContent = message;
            await showProgress();
          } finally { delta.disabled = sync.disabled = button.disabled = input.disabled = false; }
        };
        sync.onclick = () => importBulk(null);
        if (refresh) await importBulk(refresh);
      } else if (venue === 'jupiter') {
        const review = await loadJupiterPositionReview(owner, {
          fetcher: (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, active]) }),
          saved: refresh, now: scan.started, scan,
        });
        if (!current()) return;
        if (refresh) {
          const valid = () => current() && journalBaseline(atStart,venue,owner) === journalBaseline(getHistory(),venue,owner);
          if (!valid()) syncFailed();
          const batch = review.updates;
          if (batch.positions.length) {
            await scan.assertCurrent();
            const jump = await onNativeImport(batch, valid, scan);
            if (!current()) return;
            if (jump) output.append(jump);
          }
          await scan.finish();
          const count = batch.positions.filter(p => !refresh.some(s => s.id === p.id)).length;
          status.textContent = tr('差分照合の開始 ' + iso(review.from) + '。新しい決済 ' + count + '件。',
            'Rechecked from ' + iso(review.from) + '. New closes · ' + count + '.');
          showSyncInfo();
          return;
        }
        updatePositions = showJupiterReview(output, review, { spot, signal:active, selection, spotCache, onSpotChange });
        if (!review.positions.length) await scan.finish();
        nativeImportControls(output, venue, review, review.account, null, active, onNativeImport &&
          (async (...args) => { const jump = await onNativeImport(...args); showSyncInfo(); return jump; }), getHistory, atStart, scan, openNext);
        status.textContent = tr('取得しました。', 'History loaded.');
      } else if (venue === 'phoenix') {
        const account = publicKey(input.value),
          pdaIndex = Number(index.value);
        const rows = await loadPhoenixPositions(account, pdaIndex, { scan, signal: active });
        if (active.aborted) return;
        output.append(el('p', tr('Phoenix 決済済み建玉 ', 'Phoenix closed positions ') + rows.length + tr('件 ｜ Trader PDA index ', ' · Trader PDA index ') + pdaIndex));
        updatePositions = nativePositionList(output, { venue, positions:rows, spot, signal:active, selection, spotCache, onSpotChange,
          draw:(row) => showPhoenixPosition(account, pdaIndex, row, renderExit) });
        if (!rows.length) await scan.finish();
        nativeImportControls(output, venue, rows, account, pdaIndex, active, onNativeImport, getHistory, atStart, scan, openNext);
        status.textContent = tr('取得しました。', 'History loaded.');
      } else {
        const fetcher = (url, init) => fetch(url, { ...init, signal: AbortSignal.any([init.signal, active]) });
        const history = await loadPacificaHistory(owner, { refresh, fetcher, scan });
        if (!current()) return;
        if (!refresh) checkFullHistory(atStart?.events ?? [], history.events, { venue, account: owner });
        if (history.events.length) {
          const point = await createSyncPoint(venue, owner, history.events, { from: refresh?.boundary, checkedAt: scan.started });
          await scan.assertCurrent();
          await onHistory(history, null, null, { point, revision: atStart?.revision, owner, baseline:journalBaseline(atStart,venue,owner), current, scan });
          showSyncInfo();
          const added = history.events.length - (refresh?.events.length ?? 0);
          status.textContent = refresh ? tr(`差分を反映しました（追加${added}件）。`, `Updates verified. New records: ${added}.`)
            : tr(`${history.events.length}件の履歴を取り込みました。`, `Records imported · ${history.events.length}`);
        } else status.textContent = tr('取引所から取得できた履歴は0件です。', 'The exchange returned no records.');
        await scan.finish();
      }
    } catch (error) {
      if (!active.aborted && error.reconciliation) await scan?.recordMismatch(error.reconciliation);
      if (!active.aborted) status.textContent = error.message;
    } finally {
      delta.disabled = button.disabled = false;
      input.disabled = false;
      index.disabled = false;
      if (!active.aborted) await showProgress();
    }
  });
  return bars => {
    spot = bars;
    updatePositions?.(bars);
  };
}

function nativeDetails(title, lines) {
  const details = el('details');
  details.append(el('summary', title));
  for (const line of lines) details.append(el('p', line));
  return details;
}

const MINTS = Object.fromEntries(Object.entries(jupiterMints).map(([asset, mint]) => [mint, asset]));

const iso = (time) => new Date(time).toISOString().replace('T', ' ').slice(0, 19) + ' UTC';

const jupiterId = value => typeof value === 'string' && /^\S{1,160}$/.test(value);
function jupiterTime(seconds) {
  if (!Number.isSafeInteger(seconds)) fail(tr('履歴の日時を読み取れません。', 'Could not read the history timestamp.'));
  return timestamp(seconds * 1000);
}

// A partial response can appear internally consistent when the missing
// records are outside its own count. Never use it as settlement evidence.
function jupiterRequest(fetcher, url, fields) {
  return request(async (...args) => {
    const response = await fetcher(...args);
    if (partialResponse(response)) throw Error();
    return response;
  }, url, {}, fields);
}

// jup-ag/cli d8d7386, PerpsClient.getTrades and PerpsCommand.history.
// size and price are both in USD. The per-fill ledger preserves reported PnL
// and costs, since base exposure and annualized borrow cannot be inferred from size alone.
export async function loadJupiterTrades(input, { fetcher = globalThis.fetch, now = Date.now(), from, scan, [previewOnly]: preview } = {}) {
  const account = publicKey(input);
  const rows = [],
    ids = new Set(), boundary = new Map();
  const identity = t => JSON.stringify([t.txHash, t.positionPubkey, t.action, t.size, t.price, t.collateralUsdDelta]);
  const until = String(Math.floor(now / 1000));
  let total;
  do {
    const url = new URL('https://perps-api.jup.ag/v2/trades');
    url.search = new URLSearchParams({
      walletAddress: account,
      start: String(rows.length),
      end: String(rows.length + 100),
      createdAtBefore: until,
      ...(from != null && { createdAtAfter: String(from / 1000) }),
    });
    const start = rows.length;
    const load = () => jupiterRequest(fetcher, url, nativeAmounts);
    function accept(body) {
      if (
        !Array.isArray(body?.dataList) ||
        !Number.isSafeInteger(body.count) ||
        body.count < 0 ||
        (preview ? body.dataList.length > preview.limit : !scan && body.count > MAX_ROWS) ||
        (total != null && total !== body.count)
      )
        fail(tr('Jupiterの取引件数が一致しません。', 'Jupiter trade counts do not match.'));
      total = body.count;
      const data = scan ? distinctPageRows(body.dataList, identity, boundary) : body.dataList;
      if ((rows.length + data.length === total && !completePage(body)) ||
          (body.walletAddress != null && body.walletAddress !== account))
        fail(tr('Jupiterの取得範囲を照合できません。','Inconsistent Jupiter history range.'));
      if (rows.length + data.length > total) fail(tr('Jupiterの取引件数が一致しません。', 'Jupiter trade counts do not match.'));
      if (!data.length && rows.length < total) fail(tr('Jupiterの履歴に欠損があります。', 'Jupiter history is incomplete.'));
      for (const t of data) {
        if (
          t?.owner !== account ||
          !['long', 'short'].includes(t.side) ||
          !['Increase', 'Decrease'].includes(t.action) ||
          !jupiterId(t.txHash) || !jupiterId(t.positionPubkey) || !jupiterId(t.mint)
        )
          fail(tr('Jupiterの口座・約定を確認できません。', 'Could not verify the Jupiter account or fills.'));
        const key = identity(t);
        if (ids.has(key)) fail(tr('Jupiterの約定記録が重複しています。', 'Duplicate Jupiter fills.'));
        ids.add(key);
        const time = jupiterTime(t.createdTime);
        const size = decimal(t.size, tr('取引サイズ', 'Trade size'));
        if (units(size) < 0n) fail(tr('JupiterのUSD取引サイズが負になっています。', 'The Jupiter trade size in USD is negative.'));
        if (from != null && (time < from || t.createdTime >= Number(until))) syncFailed();
        if (t.createdTime > Number(until)) fail(tr('Jupiterの取得期間外の明細です。', 'A Jupiter record falls outside the requested period.'));
        let kind = 'fill';
        let action = t.action === 'Increase' ? tr('増加', 'Increase') : tr('減少', 'Decrease');
        let detail, price = null, collateralUsdDelta = null;
        if (units(size) === 0n) {
          const delta = t.collateralUsdDelta == null ? null : decimal(t.collateralUsdDelta, tr('担保変動額', 'Collateral change'));
          if (delta != null && units(delta) !== 0n) {
            kind = 'collateral';
            collateralUsdDelta = delta;
            action = delta.startsWith('-') ? tr('担保追加', 'Add collateral') : tr('担保引出', 'Withdraw collateral');
            detail = action + ' $' + delta.replace(/^-/, '');
          } else {
            kind = 'unclassified';
            action = tr('サイズ変動なし', 'Size unchanged');
            detail = tr('担保の変動額を確認できません。', 'Could not verify the collateral change.');
          }
        } else {
          const pnl = t.pnl == null ? tr('未計上', 'Not reported') : '$' + decimal(t.pnl, tr('取引損益', 'Trade P&L'));
          price = decimal(t.price, tr('価格', 'Price'), true);
          detail = tr(
            `サイズ $${size}　約定価格 $${price}　取引所計上の損益 ${pnl}`,
            `Size $${size} · Fill price $${price} · Exchange P&L ${pnl}`
          );
        }
        rows.push({
          kind, time, positionId: t.positionPubkey, mint: t.mint, symbol: MINTS[t.mint] ?? t.mint,
          action: t.action, side: t.side, size, price, collateralUsdDelta, txHash: t.txHash,
          fee: decimal(t.fee, tr('手数料', 'Fee')), borrowFee: decimal(t.borrowFee, tr('借入料', 'Borrow fee')),
          pnl: t.pnl == null ? null : decimal(t.pnl, tr('取引損益', 'Trade P&L')),
          title:
            (MINTS[t.mint] ?? t.mint) +
            ' ' +
            (t.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) +
            tr('', ' · ') + action +
            tr(' ｜ ', ' · ') +
            iso(time),
          lines: [
            detail,
            tr('手数料 $', 'Fee $') +
              decimal(t.fee, tr('手数料', 'Fee')) +
              tr('　借入料 $', ' · Borrow fee $') +
              decimal(t.borrowFee, tr('借入料', 'Borrow fee')) +
              tr('（各API項目）', ' (as reported by the API)'),
            tr('トランザクション ', 'Transaction ') + t.txHash,
          ],
        });
      }
      return { next: rows.length < total ? rows.length : null, ...pageBounds(data, row => jupiterTime(row.createdTime)) };
    }
    if (scan) await scan.read('trades', start || null, load, accept);
    else accept(await load());
    if (preview) {
      preview.partial = rows.length < total;
      break;
    }
  } while (rows.length < total);
  return rows.sort((a, b) => b.time - a.time);
}

// /positions returns one latest record per PDA even when the same PDA was
// previously closed and reopened. sizeUsd is in micro-USD, /trades.size in USD.
async function jupiterPositionRows(account, fetcher) {
  const url = new URL('https://perps-api.jup.ag/v2/positions');
  url.search = new URLSearchParams({ walletAddress: account, includeClosedPositions: 'true' });
  const data = await jupiterRequest(fetcher, url);
  if (!completePage(data) || (data.walletAddress != null && data.walletAddress !== account) || !Array.isArray(data?.dataList) || data.count !== data.dataList.length || data.count > MAX_ROWS)
    fail(tr('Jupiterの建玉一覧の件数が一致しません。', 'Jupiter position counts do not match.'));
  return data.dataList;
}

// The trade endpoint identifies a market by mint only. For newly listed
// markets use Jupiter's own position metadata, strictly for display. Never
// extend MINTS or use these rows as reconciliation or risk evidence.
export async function loadJupiterPreviewMarkets(input, fetcher) {
  const account = publicKey(input);
  const rows = await jupiterPositionRows(account, fetcher);
  if (rows.length > 100) throw Error('Jupiter preview limit exceeded');
  const ids = new Set();
  return rows.map(r => {
    if (!jupiterId(r?.positionPubkey) || ids.has(r.positionPubkey) ||
        !globalThis.PerpAtlasOrderDecision.validPublicKey(r.assetMint) || !['long', 'short'].includes(r.side) ||
        (r.owner != null && r.owner !== account)) throw Error('Invalid Jupiter preview market');
    ids.add(r.positionPubkey);
    return { id: r.positionPubkey, symbol: r.asset, mint: r.assetMint, side: r.side, updatedAt: jupiterTime(r.updatedTime) };
  });
}

async function jupiterSnapshots(account, fetcher) {
  const rows = await jupiterPositionRows(account, fetcher);
  const ids = new Set();
  return rows.map((r) => {
    if (!jupiterId(r?.positionPubkey) || ids.has(r.positionPubkey) || !jupiterId(r.assetMint) ||
        !Object.hasOwn(MINTS, r.assetMint) || MINTS[r.assetMint] !== r.asset || !['long', 'short'].includes(r.side) ||
        !/^\d{1,32}$/.test(r.sizeUsd) || typeof r.sizeUsd !== 'string' ||
        (r.owner != null && r.owner !== account)) fail(tr('Jupiterの建玉情報を確認できません。', 'Could not verify the Jupiter position details.'));
    ids.add(r.positionPubkey);
    const openedAt = jupiterTime(r.createdTime), updatedAt = jupiterTime(r.updatedTime);
    if (updatedAt < openedAt) fail(tr('Jupiterの建玉の時系列が一致しません。', 'Jupiter position timestamps are inconsistent.'));
    return { id: r.positionPubkey, mint: r.assetMint, side: r.side,
      ...(typeof r.collateralMint === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(r.collateralMint) && { collateralMint: r.collateralMint }), sizeMicros: r.sizeUsd, openedAt, updatedAt };
  }).sort((a, b) => a.id.localeCompare(b.id));
}

export async function loadJupiterPositionReview(input, { fetcher = globalThis.fetch, now = Date.now(), saved, scan } = {}) {
  const account = publicKey(input);
  let before, warning;
  try { before = await jupiterSnapshots(account, fetcher); }
  catch (error) { warning = error.message; }
  const from = saved ? jupiterBoundary(account, saved, before) : undefined;
  const rows = await loadJupiterTrades(account, { fetcher, now, from, scan });
  if (before) {
    try {
      const after = await jupiterSnapshots(account, fetcher);
      if (JSON.stringify(before) !== JSON.stringify(after) || after.some((r) => r.updatedAt > now))
        throw new Error(tr('取得中にJupiterの建玉が更新されました。再取得してください。', 'Jupiter positions changed during the request. Reload the history.'));
    } catch (error) {
      before = null;
      warning = error.message;
    }
  }
  const nativeByPda = new Map((before ?? []).map((s) => [s.id,s]));
  // The endpoint returns the three JLP markets. A new/unrecognized identity,
  // missing position, or a trade after the native update makes broad cashflow
  // coverage uncertain even if some individual positions still reconcile.
  const consistent = rows.every((row) => {
    const p = nativeByPda.get(row.positionId);
    return p && p.mint === row.mint && p.side === row.side && row.time <= p.updatedAt;
  });
  const {cashAnchors, cashFrom, ...grouped} = groupJupiterPositions(rows, before ?? []);
  // An opening and update timestamp alone do not prove the USD balance.
  // Only the latest lifecycle per PDA has an authoritative micro-USD anchor.
  const cashReconciled = Boolean(before) && consistent && before.every(p => cashAnchors.has(p.id));
  // The latest verified PDA coordinates date hedge increases, including when
  // a gap before reopening limits only the earlier cash interval.
  let stateSource = null;
  for (const position of before ?? []) if (!stateSource || position.updatedAt > stateSource.sourceAt)
    stateSource = { sourceAt:position.updatedAt,sequence:null,verified:cashReconciled,kind:'position_update' };
  const result = { account, rows, warning, scopeComplete:cashReconciled && cashFrom == null, stateSource,
    cashFrom:cashReconciled ? cashFrom : null, ...grouped };
  if (!saved) return result;
  const reconciled = new Set([...grouped.open, ...grouped.positions.filter(p => p.verified)].map(p => p.id));
  const batch = verifyJupiterUpdate({...result, scopeComplete: Boolean(before) && consistent &&
    before.every(p => reconciled.has(p.id))}, saved, before, from);
  // A bounded update must never be accepted for a full daily guard calculation.
  return { ...result, scopeComplete: false, cashFrom: null, updates: batch, from };
}

function showJupiterReview(output, { rows, positions, open, unmatched, warning }, options) {
  const confirmed = positions.filter((p) => p.verified).length;
  const fills = rows.filter((r) => r.kind === 'fill').length;
  const collateral = rows.filter((r) => r.kind === 'collateral').length;
  output.append(el('p', tr(
    `Jupiter 決済済み建玉：取引所の建玉と照合 ${confirmed}件・表示USDサイズから復元 ${positions.length - confirmed}件。`,
    `Jupiter closed positions · Verified against exchange records ${confirmed} · Reconstructed from displayed USD sizes ${positions.length - confirmed}.`
  )));
  output.append(el('p', tr(
    `保有中の照合 ${open.length}件・建玉への帰属未確定の明細 ${unmatched}件。取得した明細 ${rows.length}件（約定 ${fills}件・担保移動 ${collateral}件）。`,
    `Verified open positions ${open.length} · Unmatched records ${unmatched} · Loaded ${rows.length} records (fills ${fills}, collateral transfers ${collateral}).`
  )));
  if (warning) output.append(el('p', warning));
  if (positions.length) output.append(el('p', tr(
    '取引純損益は取引所の費用控除前損益から各明細の合計手数料を一度控除したUSD額です。借入料は内訳です。ウォレットのネットワーク費用・外部スワップ費用は集計対象外です。',
    'Net P&L in USD deducts each record’s total fee once from the exchange’s gross P&L. ' +
      'Borrow fees are included. Wallet network fees and external swap fees are excluded.'
  )));
  const updatePositions = nativePositionList(output, { venue:'jupiter', positions, ...options, draw(p) {
    const title = p.symbol + (p.side === 'long' ? tr(' ロング', ' Long') : tr(' ショート', ' Short')) + tr(' ｜ ', ' · ') + iso(p.closedAt);
    const position = nativeDetails(title + tr(' ｜ 取引純損益 ', ' · Net P&L ') + (p.net == null ? tr('未確定', 'Unconfirmed') : '$' + p.net), [
      p.verified
        ? tr('取引所の最新建玉の残高ゼロ・決済時刻を照合', 'Verified zero balance and close time against the latest exchange position.')
        : tr('取引所のUSDサイズ明細の表示精度で復元。過去の決済境界は未照合。', 'Reconstructed from displayed USD sizes. Earlier closing boundaries are unverified.'),
      tr('初回約定 ', 'First fill ') + iso(p.openedAt) + tr(' ｜ 建玉 ', ' · Position ') + p.id,
      tr('明細の損益（費用前） ', 'Gross P&L ') + (p.gross == null ? tr('未確定', 'Unconfirmed') : '$' + p.gross) +
        tr(' ｜ 合計手数料 $', ' · Total fees $') + p.fees + tr(' ｜ 借入料（内訳） $', ' · Borrow fee (included) $') + p.borrow,
    ]);
    for (const { row, kind, remaining } of p.events) {
      const label = tr(kind, {
        '新規': 'Open', '増玉': 'Add', '部分決済': 'Reduce', '決済': 'Close',
        '担保移動': 'Collateral transfer', '用途未確認': 'Unknown action',
      }[kind] ?? kind);
      position.append(nativeDetails(label + tr(' ｜ ', ' · ') + iso(row.time), [...row.lines, tr('取引後のUSDサイズ $', 'Size after trade $') + remaining]));
    }
    position.append(el('h4',tr('実際の入口で出口を変える', 'Compare exits using actual entries')),
      el('p', tr(
        '試算保留　Jupiterの約定明細はUSD建てのサイズ変動です。入口の原資産数量と出口の約定出来高を確認できません。',
        'Estimate unavailable. Jupiter reports changes in USD size. The underlying entry quantity and exit trading volume cannot be verified.'
      )));
    return position;
  } });
  if (options.selection) return updatePositions;
  const trades = el('details');
  trades.append(el('summary', tr('全約定・担保移動の元明細を見る', 'View all fill and collateral records')));
  rowsByHundred(trades, rows, (row) => nativeDetails(row.title, row.lines));
  output.append(trades);
  return updatePositions;
}

function dateValue(str) {
  if (typeof str !== 'string') fail(tr('日時のタイムゾーンを確認できません。', 'Could not verify the timestamp’s time zone.'));
  return historyTimestamp(str);
}

// @ellipsis-labs/rise 0.14.1 src/api/positions/client.ts and types.ts.
export async function phoenixPages(input, index, suffix, params, fetcher, signal, scan, { [previewOnly]: preview } = {}) {
  const account = publicKey(input);
  if (!Number.isInteger(index) || index < 0 || index > 255) fail(tr('Trader PDA index は0〜255の整数です。', 'Trader PDA index must be an integer from 0 to 255.'));
  const read = async (url, options) => {
    const response = await fetcher(url, { ...options,
      signal: signal ? AbortSignal.any([options.signal, signal]) : options.signal });
    if (partialResponse(response))
      throw new Error('Incomplete Phoenix response');
    return response;
  };
  return collectPages(
    (cursor) => {
      signal?.throwIfAborted();
      const url = new URL('https://perp-api.phoenix.trade/v1/users/' + account + '/positions' + suffix);
      url.search = new URLSearchParams({
        ...params,
        traderPdaIndex: String(index),
        limit: '100',
        ...(cursor && { cursor }),
      });
      return request(read, url, {}, phoenixAmounts);
    },
    (body) => ({ data: body?.data, next: nextCursor(body?.hasMore, body?.nextCursor) }), null,
    { scan, preview, stream: 'positions' + suffix, getTime: row => Date.parse(row.closedAt ?? row.timestamp),
      identity: row => suffix.endsWith('/events') ? row.eventId : suffix ? JSON.stringify([row.slot, row.slotIndex, row.eventIndex]) : row.positionId }
  );
}

export async function phoenixState(account, index, fetcher) {
  const url = new URL('https://perp-api.phoenix.trade/v1/trader/state/' + publicKey(account));
  url.searchParams.set('traderPdaIndex', String(index));
  const data = await request(fetcher, url);
  if (data?.authority !== account || data.traderPdaIndex !== index ||
      !Number.isSafeInteger(data.slot) || data.slot <= 0 || !Number.isSafeInteger(data.slotIndex) ||
      data.slotIndex < 0 || data.snapshot?.version !== 1 || !Array.isArray(data.snapshot.subaccounts))
    fail(tr('Phoenixの取引口座とスナップショットを照合できません。', 'The Phoenix trading account does not match the snapshot.'));
  return {...data.snapshot,slot:data.slot,slotIndex:data.slotIndex};
}

export async function loadPhoenixPositions(input, index = 0, options = {}) {
  const { fetcher = globalThis.fetch, signal, scan } = options;
  const account = publicKey(input),
    ids = new Set();
  let rows;
  try {
    rows = await phoenixPages(account, index, '', { status: 'closed' }, fetcher, signal, scan, options);
  } catch (error) {
    if (!error.phoenixUserMissing) throw error;
    const state = await phoenixState(account, index, fetcher);
    if (state.capabilities?.state === 'uninitialized' && state.subaccounts.length === 0) return [];
    throw error;
  }
  return rows
    .map((p) => {
      if (
        p?.userPubkey !== account ||
        p.traderPdaIndex !== index ||
        !Number.isSafeInteger(p.subaccountIndex) ||
        p.subaccountIndex < 0 ||
        p.status !== 'closed' ||
        !['long', 'short'].includes(p.side) ||
        typeof p.marketSymbol !== 'string' ||
        !p.marketSymbol || p.marketSymbol.trim() !== p.marketSymbol ||
        typeof p.positionId !== 'string' ||
        !p.positionId || p.positionId.trim() !== p.positionId ||
        ids.has(p.positionId) ||
        typeof p.complete !== 'boolean'
      )
        fail(tr('Phoenixの口座・決済記録を照合できません。', 'Could not verify the Phoenix account or closing records.'));
      ids.add(p.positionId);
      const { time: closed, subMs: closedSubMs } = dateValue(p.closedAt),
        { time: opened, subMs: openedSubMs } = dateValue(p.openedAt);
      if (opened > closed || (opened === closed && openedSubMs > closedSubMs))
        fail(tr('開閉時刻の順序が不正です。', 'The opening and closing timestamps are out of order.'));
      const completeness = p.complete ? tr('純損益', 'Net P&L') : tr('一部履歴の純損益', 'Net P&L (partial history)');
      return {
        id: p.positionId, account, traderPdaIndex: index,
        reversedFrom: p.reversedFrom, reversedInto: p.reversedInto,
        avgEntryPrice: p.avgEntryPrice, avgExitPrice: p.avgExitPrice,
        symbol:p.marketSymbol, side:p.side, openedAt:opened, closedAt:closed,
        openedSubMs, closedSubMs, closedAfterMs: Boolean(closedSubMs),
        openKey:p.openKey, closeKey:p.closeKey,
        entrySize:p.entrySize == null ? null : decimal(p.entrySize, tr('建玉の新規・増玉数量', 'Entry size')),
        exitSize:p.exitSize == null ? null : decimal(p.exitSize, tr('建玉の決済数量', 'Exit size')),
        ...(p.peakSize !== undefined && { peakSize: decimal(p.peakSize, tr('最大保有数量', 'Peak size')) }),
        totalFees:decimal(p.fees, tr('手数料', 'Fee')), funding:decimal(p.fundingPayment, tr('資金調達', 'Funding')),
        gross:decimal(p.realizedPnl, tr('価格損益', 'Price P&L')),
        closed, subaccount: p.subaccountIndex, complete:p.complete,
        net:p.complete ? decimal(p.netPnl, tr('純損益', 'Net P&L')) : null,
        title:
          p.marketSymbol +
          ' ' +
          (p.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) +
          tr(' ｜ ', ' · ') +
          iso(closed) +
          tr(' ｜ ', ' · ') +
          completeness +
          ' $' +
          decimal(p.netPnl, tr('純損益', 'Net P&L')),
        lines: [
          tr('開始 ', 'Opened ') + iso(opened) + tr('　サブ口座 ', ' · Subaccount ') + p.subaccountIndex,
          tr('平均建値 $', 'Avg. entry $') +
            decimal(p.avgEntryPrice, tr('平均建値', 'Average entry price'), true) +
            tr('　平均決済値 $', ' · Avg. exit $') +
            decimal(p.avgExitPrice, tr('平均決済値', 'Average exit price'), true),
          tr('価格損益 $', 'Price P&L $') +
            decimal(p.realizedPnl, tr('価格損益', 'Price P&L')) +
            tr('　資金調達の受払 $', ' · Net funding $') +
            decimal(p.fundingPayment, tr('資金調達', 'Funding')) +
            tr('　手数料 $', ' · Fee $') +
            decimal(p.fees, tr('手数料', 'Fee')),
          p.complete
            ? tr('取引所が建玉の記録を完全と判定', 'The exchange marked this position history as complete.')
            : tr('取引所の記録に欠損があります。金額は取得できた部分の合計です。', 'Exchange records are incomplete. Totals cover the available records only.'),
        ],
      };
    })
    .sort((a, b) => b.closed - a.closed ||
      (a.closedSubMs < b.closedSubMs ? 1 : a.closedSubMs > b.closedSubMs ? -1 : 0) ||
      comparePhoenixTradeKeys(b.closeKey, a.closeKey));
}

export async function phoenixTrades(account, index, id, { fetcher = globalThis.fetch, signal, position, scan } = {}) {
  if (typeof id !== 'string' || !id.trim() || id === '.' || id === '..')
    fail(tr('Phoenixの建玉IDが不正です。', 'Invalid Phoenix position ID.'));
  const records = await phoenixPages(
    account,
    index,
    '/' + encodeURIComponent(id) + '/trades',
    {},
    fetcher,
    signal, scan
  );
  const seen = new Set();
  return records.map((t) => {
    if ((t.positionId != null && t.positionId !== id) ||
        (t.userPubkey != null && t.userPubkey !== account) ||
        (position && t.marketSymbol != null && t.marketSymbol !== position.symbol) ||
        (position && t.subaccountIndex != null && t.subaccountIndex !== position.subaccount) ||
        (t.traderPdaIndex != null && t.traderPdaIndex !== index))
      fail(tr('Phoenixの建玉と約定を照合できません。', 'The Phoenix fills do not match the position.'));
    const key = [t.slot, t.slotIndex, t.eventIndex].map((n) => bigint(n, tr('約定の識別子', 'Fill ID'))).join('/');
    if (seen.has(key)) fail(tr('Phoenixの約定履歴が重複しています。', 'Duplicate Phoenix fills.'));
    seen.add(key);
    const action =
      { open: tr('新規', 'Open'), increase: tr('増玉', 'Add'), reduce: tr('部分決済', 'Reduce'), close: tr('決済', 'Close') }[t.action] ?? tr('区分不明', 'Unknown action');
    const { time, subMs } = dateValue(t.timestamp), quantity = decimal(t.size, tr('約定数量', 'Fill quantity'), true),
      price = decimal(t.price, tr('約定価格', 'Fill price'), true), fee = decimal(t.fees, tr('手数料', 'Fee')),
      sizeAfter = decimal(t.sizeAfter, tr('約定後数量', 'Size after fill')),
      funding = decimal(t.funding, tr('資金調達', 'Funding'));
    return {
      slot:t.slot, slotIndex:t.slotIndex, eventIndex:t.eventIndex, time, subMs, action:t.action, quantity, price, fee, sizeAfter, funding,
      ...(Object.hasOwn(t, 'value') && { value: decimal(t.value, tr('約定金額', 'Fill notional'), true) }),
      ...(Object.hasOwn(t, 'realizedPnl') && { realizedPnl: decimal(t.realizedPnl, tr('価格損益', 'Price P&L')) }),
      title:
        iso(time) +
        tr('　', ' · ') +
        action +
        tr('　', ' · ') +
        quantity +
        tr(' 原資産単位 × $', ' base units × $') +
        price,
      lines: [
        tr('約定後の建玉 ', 'Position after fill ') +
          sizeAfter +
          tr('　手数料 $', ' · Fee $') +
          fee +
          tr('　次の約定までの資金調達 $', ' · Funding until next fill $') +
          funding,
      ],
    };
  });
}

function showPhoenixPosition(account, index, row, renderExit, signal) {
  const details = nativeDetails(row.title, row.lines);
  const button = el('button', tr('この建玉の約定を取得', 'Load fills for this position'));
  const output = el('div');
  const scenario = el('div');
  function held(message) {
    scenario.replaceChildren(el('h4',tr('実際の入口で出口を変える', 'Compare exits using actual entries')), el('p',tr('試算保留　', 'Estimate unavailable · ') + message));
  }
  held(row.symbol === 'SOL' && row.complete ? tr('この建玉の約定を取得すると、全入口の数量・価格・手数料を照合します。', 'Load fills to verify quantities, prices and fees for all entries.') :
    tr('開始から完全なSOL建玉が必要です。', 'A complete SOL position history from entry is required.'));
  button.type = 'button';
  output.setAttribute('role', 'status');
  button.addEventListener('click', async () => {
    button.disabled = true;
    output.textContent = tr('約定を取得中…', 'Loading fills…');
    try {
      const trades = await phoenixTrades(account, index, row.id, { position: row, signal });
      if (!details.isConnected || signal?.aborted) return;
      output.replaceChildren(el('p', tr(`${trades.length}件の約定`, trades.length === 1 ? '1 fill' : `${trades.length} fills`)));
      rowsByHundred(output, trades, (t) => nativeDetails(t.title, t.lines));
      const checked = phoenixReplayPosition(row,trades);
      if (checked.position && renderExit) scenario.replaceChildren(renderExit(checked.position));
      else held(checked.reason || tr('出口の価格足を利用できません。', 'Exit candles are unavailable.'));
      button.remove();
    } catch (error) {
      output.textContent = error.message;
      button.disabled = false;
    }
  });
  details.append(button, output);
  if (renderExit) details.append(scenario);
  return details;
}
