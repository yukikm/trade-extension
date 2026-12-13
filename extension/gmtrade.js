import { partialResponse, rpcResult } from './read-response.js';
import { needsPayment, observePayment, paidFunding } from './gmtrade-funding-paid.js';
import { PROGRAM, AUTHORITY, base58, base58Bytes, validKey } from './gmtrade-wire.js';
import { verifyFunding, fundingReceipt, hasFundingClaim, tokenFor } from './gmtrade-funding.js';
import { tr } from './i18n.js';
import { checkFileImport, fileImportFences } from './account-erasure.js';
import { baselineForScan, describeScan, openHistoryScan, pageBounds, rpcOwnerTag, scanProgress } from './history-pages.js';
// GMTrade Store IDL and SDK revision 15bedeb8be949184e248bd502a2d46b154176e0b.
// See docs/gmtrade-history.md for the wire format and conversion sources.
import { UNIT, decimal, textAmount, displayValue } from './decimal.js';
import { reviewUsd } from './review-money.js';
import { gmtradeCashPostings } from './native-cash-postings.js';
import { SOL_POOLS, GMTRADE_POOLS, gmtradeSymbol, gmtradeSettlement, sameGmtradeEconomics,
  gmtradeScopeNote, gmtradeHoldReason, gmtradeRecordKey as recordKey } from './gmtrade-settlement.js';
import { compareGmtradeEvents, gmtradeDisplayOrder } from './gmtrade-order.js';
import { backfillReviewSpot } from './review-spot.js';
import { nativeEntry, nativeScope, nativeSpotSource, selectionNote } from './native-position-review.js';

const TRADE_TAG = [228, 69, 165, 46, 81, 203, 154, 29, 189, 219, 127, 211, 78, 230, 97, 238];
const RPC = 'https://api.mainnet-beta.solana.com';
const INDEXER = 'https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql';
const PAGE = 8;
const DISPLAY_PAGE = 100;

function fixedUsd(raw) {
  const unsigned = raw < 0n ? -raw : raw;
  const digits = unsigned.toString().padStart(21, '0');
  const fraction = digits.slice(-20).replace(/0+$/, '');
  return (raw < 0n ? '-' : '') + digits.slice(0, -20) + (fraction ? '.' + fraction : '');
}

function decodeTrade(bytes, signature, slot) {
  if (!TRADE_TAG.every((byte, i) => bytes[i] === byte)) return null;
  if (bytes.length !== 1248) throw new Error(tr('TradeEventのサイズが対応版と異なります。', 'The TradeEvent size does not match the supported version.'));
  let offset = 16;
  const skip = (count) => {
    offset += count;
  };
  const key = () => {
    const value = base58(bytes.subarray(offset, offset + 32));
    offset += 32;
    return value;
  };
  function integer(size, signed = false) {
    let n = 0n;
    for (let i = offset + size - 1; i >= offset; i--) n = n * 256n + BigInt(bytes[i]);
    offset += size;
    return signed ? BigInt.asIntN(size * 8, n) : n;
  }
  function state() {
    const id = integer(8);
    skip(24);
    const tokens = integer(16),
      collateral = integer(16),
      usd = integer(16);
    skip(4 * 16 + 128);
    return { id, tokens, collateral, usd };
  }
  const flags = Number(integer(1));
  skip(7);
  const trade = integer(8);
  skip(32); // keeper authority
  const store = key(),
    market = key(),
    user = key(),
    position = key(),
    order = key();
  const finalMint = key();
  const ts = integer(8, true),
    tradeSlot = integer(8);
  const before = state(),
    after = state();
  if (tradeSlot !== BigInt(slot)) throw new Error(tr('イベントのスロットが一致しません。', 'Event slots do not match.'));
  const transferOut = { executed: Number(integer(1)), finalMint };
  skip(7);
  for (const field of ['final', 'secondary', 'long', 'short', 'userLong', 'userShort', 'holdingLong', 'holdingShort'])
    transferOut[field] = String(integer(8));
  skip(8);
  const prices = {};
  for (const token of ['index', 'long', 'short']) prices[token] = { min: integer(16), max: integer(16) };
  const execution = integer(16),
    impact = integer(16, true),
    impactDiff = integer(16);
  const pnl = integer(16, true),
    uncappedPnl = integer(16, true);
  const receiver = integer(16),
    pool = integer(16),
    liquidation = integer(16),
    liquidationReceiver = integer(16);
  const borrow = integer(16),
    borrowReceiver = integer(16),
    funding = integer(16),
    claimLong = integer(16),
    claimShort = integer(16);
  return tradeView({
    signature, slot, flags, trade, store, market, user, position, order, ts, before, after, prices, transferOut,
    execution, impact, impactDiff, pnl, uncappedPnl, receiver, pool, liquidation,
    liquidationReceiver, borrow, borrowReceiver, funding, claimLong, claimShort,
  });
}

function tradeView({
  signature, recordId, slot, flags, trade, store, market, user, position, order, ts, before, after,
  prices, transferOut, execution, impact, impactDiff, pnl, uncappedPnl, receiver, pool, liquidation,
  liquidationReceiver, borrow, borrowReceiver, funding, claimLong, claimShort,
}) {
  if (
    flags > 7 ||
    trade !== after.id ||
    trade <= before.id ||
    ts < 0n ||
    ts > 8640000000000n
  )
    throw new Error(tr('イベントの時刻・スロット・建玉の版が不整合です。', 'The event timestamp, slot and position version are inconsistent.'));
  const increase = (flags & 4) !== 0;
  if (
    increase
      ? after.tokens < before.tokens || after.usd < before.usd
      : after.tokens > before.tokens || after.usd > before.usd
  ) {
    throw new Error(tr('イベントの方向と数量の増減が一致しません。', 'The change in quantity does not match the event direction.'));
  }
  if (liquidationReceiver > liquidation || borrowReceiver > borrow)
    throw new Error(tr('費用の小計が総額を超えています。', 'The fee subtotal exceeds the total.'));
  const collateral = (flags & 2) !== 0 ? 'long' : 'short';
  const cost = (amount, token = collateral) => ({
    atoms: String(amount),
    token,
    valueUsd: amount === 0n ? '0' : prices[token].min > 0n &&
      (prices[token].max == null || prices[token].max >= prices[token].min)
      ? fixedUsd(amount * prices[token].min) : null,
  });
  const action =
    after.tokens === before.tokens
      ? '担保等の変更'
      : increase
        ? before.tokens === 0n
          ? '新規'
          : '増玉'
        : after.tokens === 0n
          ? '最終決済'
          : '部分決済';
  return {
    ...(recordId ? { recordId } : { signature }),
    slot,
    time: Number(ts) * 1000,
    store,
    market,
    user,
    position,
    order,
    ...(SOL_POOLS.has(market) ? { symbol: 'SOL', marketName: SOL_POOLS.get(market),
      quantitySol: textAmount((increase ? after.tokens - before.tokens : before.tokens - after.tokens) * UNIT / 1000000000n),
      executionUsd: textAmount(decimal(fixedUsd(execution)) * 1000000000n) } : {}),
    tradeId: String(trade),
    previousId: String(before.id),
    side: flags & 1 ? 'long' : 'short',
    action,
    beforeAtoms: String(before.tokens),
    afterAtoms: String(after.tokens),
    deltaAtoms: String(increase ? after.tokens - before.tokens : before.tokens - after.tokens),
    beforeUsd: fixedUsd(before.usd),
    afterUsd: fixedUsd(after.usd),
    executionPerAtom: fixedUsd(execution),
    impact: fixedUsd(impact),
    impactDiff: fixedUsd(impactDiff),
    pnl: fixedUsd(pnl),
    uncappedPnl: fixedUsd(uncappedPnl),
    feeOracle: { token: collateral, min: String(prices[collateral].min),
      max: prices[collateral].max == null ? null : String(prices[collateral].max) },
    ...(funding && action === '担保等の変更' && increase ? {fundingIncrease:true} : {}),
    ...((claimLong || claimShort || (funding && !increase)) ? {
      ...(transferOut && (claimLong || claimShort) ? {transferOut} : {}),
      claimOracles: Object.fromEntries(['long', 'short'].map(side => [side, {
        min: String(prices[side].min), max: prices[side].max == null ? null : String(prices[side].max),
      }])),
    } : {}),
    fees: {
      order: cost(receiver + pool),
      liquidation: cost(liquidation),
      borrowing: cost(borrow),
      funding: cost(funding),
      claimLong: cost(claimLong, 'long'),
      claimShort: cost(claimShort, 'short'),
    },
  };
}

/** Extract actual Store CPI events from Solana getTransaction (encoding=json). */
export function decodeGmtradeTransaction(input) {
  const tx = input?.jsonrpc === '2.0' ? input.result : input;
  if (!tx?.meta || !Object.hasOwn(tx.meta, 'err'))
    throw new Error(tr('トランザクションの成否を確認できません。', 'Could not verify the transaction status.'));
  if (tx.meta.err !== null) return { failed: true, events: [] };
  if (tx.version !== undefined && tx.version !== 'legacy' && tx.version !== 0)
    throw new Error(tr('対応するトランザクション版はlegacyとv0です。', 'Only legacy and v0 transactions are supported.'));
  const message = tx.transaction?.message;
  const sig = tx.transaction?.signatures?.[0];
  if (base58Bytes(sig, 88).length !== 64 || !Number.isSafeInteger(tx.slot) || tx.slot < 0)
    throw new Error(tr('署名またはスロットが不正です。', 'Invalid signature or slot.'));
  if (!Array.isArray(message?.accountKeys) || !Array.isArray(tx.meta.innerInstructions))
    throw new Error(tr('encoding=jsonのアカウント・内部命令が必要です。', 'Account keys and inner instructions with encoding=json are required.'));
  const loaded = tx.meta.loadedAddresses;
  if (
    message.addressTableLookups?.length &&
    (!Array.isArray(loaded?.writable) || !Array.isArray(loaded?.readonly))
  ) {
    throw new Error(tr('v0の参照先アドレスが不足しています。', 'Missing lookup addresses for the v0 transaction.'));
  }
  const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  if (keys.some((k) => typeof k !== 'string'))
    throw new Error(tr('getTransactionのencoding=jsonを使用してください。', 'Use getTransaction with encoding=json.'));
  const events = [];
  for (const group of tx.meta.innerInstructions) {
    if (!Number.isSafeInteger(group?.index) || group.index < 0 || !Array.isArray(group.instructions))
      throw new Error(tr('内部命令の位置を照合できません。', 'Could not verify the inner instruction offsets.'));
    const start = events.length;
    for (const [index, ix] of group.instructions.entries()) {
      if (
        keys[ix.programIdIndex] !== PROGRAM ||
        ix.accounts?.length !== 1 ||
        keys[ix.accounts[0]] !== AUTHORITY
      )
        continue;
      const event = decodeTrade(base58Bytes(ix.data, 32000), sig, tx.slot);
      if (event) events.push({ ...event, instruction: group.index + '.' + index });
    }
    observePayment(events.slice(start),group,keys,message);
  }
  return { failed: false, events };
}

const eventKey = (e) => e.recordId ?? e.signature + '/' + e.instruction;
class GmtradeConflict extends Error {}

function orderAndCheck(events) {
  const identity = new Map(), bySlot = new Map(), last = new Map();
  for (const e of events) {
    const key = eventKey(e);
    if (identity.has(key)) {
      // Page overlap can change the continuity flag, never the event itself.
      const prior = identity.get(key);
      if (!sameGmtradeEconomics(prior,e))
        throw new GmtradeConflict(tr('同じIDのGMTradeイベントに矛盾があります。', 'Conflicting GMTrade events share an ID.'));
      if (e.fundingReceipts) prior.fundingReceipts = {...prior.fundingReceipts,...e.fundingReceipts};
      if (e.fundingPayment) prior.fundingPayment = e.fundingPayment;
      if (e.transferOut) prior.transferOut = e.transferOut;
      if (e.claimOracles) prior.claimOracles = e.claimOracles;
      continue;
    }
    const copy = {...e};
    identity.set(key, copy);
    // The indexer orders the entire slot. For RPC, an ambiguous transaction
    // order should affect only the position address that needs that order.
    const group = e.recordId ? e.slot : e.position + '/' + e.slot;
    if (!bySlot.has(group)) bySlot.set(group, []);
    bySlot.get(group).push(copy);
  }
  const groups = [...bySlot.values()].sort((a, b) => a[0].slot - b[0].slot);
  return groups.flatMap(group => {
    const ordered = group.every(e => compareGmtradeEvents(group[0], e) !== null);
    if (!ordered && group[0].recordId)
      throw new GmtradeConflict(tr('同じスロットのGMTradeブロックIDに矛盾があります。', 'Conflicting GMTrade block IDs in the same slot.'));
    if (ordered) group.sort(compareGmtradeEvents);
    return group.map(e => {
      const prior = last.get(e.position);
      const continuous = ordered && (!prior || e.action === '新規'
        ? e.beforeAtoms === '0' && e.beforeUsd === '0'
        : prior.store === e.store &&
          prior.market === e.market &&
          prior.user === e.user &&
          prior.side === e.side && prior.time <= e.time &&
          prior.afterAtoms === e.beforeAtoms &&
          prior.afterUsd === e.beforeUsd &&
          prior.tradeId === e.previousId);
      last.set(e.position, e);
      return { ...e, continuous };
    });
  });
}

export function importGmtrade(input) {
  const rows = Array.isArray(input) ? input : [input];
  if (!rows.length || rows.length > 2000)
    throw new Error(tr('一度に1〜2,000件のトランザクションを読み込めます。', 'Load 1 to 2,000 transactions at a time.'));
  let failed = 0;
  const events = [];
  rows.forEach((r, i) => {
    try {
      const decoded = decodeGmtradeTransaction(r);
      if (decoded.failed) failed++;
      else events.push(...decoded.events.map(({fundingPayment,...event}) => event));
    } catch (e) {
      throw new Error(tr('取引 ', 'Transaction ') + (i + 1) + tr('　', ' · ') + e.message);
    }
  });
  return { events: orderAndCheck(events), failed, examined: rows.length };
}

function finalizedRpc(fetcher, signal) {
  return async function rpc(method, params) {
    const response = await fetcher(RPC, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
    if (!response.ok || partialResponse(response))
      throw new Error('Solana RPC HTTP ' + response.status + tr('。時間を空けて再試行してください。', '. Please try again later.'));
    const data = await response.json();
    if (!rpcResult(data, 1))
      throw new Error(tr('Solana RPC で履歴を取得できません。', 'Could not load history from Solana RPC.'));
    return data.result;
  };
}

async function fundingEvents(events, enabled, fetcher, signal) {
  if (!enabled || !events.some(e => hasFundingClaim(e) || needsPayment(e))) return events;
  return verifyFunding(events, finalizedRpc(fetcher, signal), decodeGmtradeTransaction, sameGmtradeEconomics, signal);
}

export async function gmtradePage(position, { before, fetcher = fetch, signal, checkFunding = true } = {}) {
  if (!validKey(position)) throw new Error(tr('32バイトの建玉アドレスを入力してください。', 'Enter a 32-byte position address.'));
  const rpc = finalizedRpc(fetcher, signal);
  const list = await rpc('getSignaturesForAddress', [
    position,
    { limit: PAGE, commitment: 'finalized', ...(before ? { before } : {}) },
  ]);
  if (!Array.isArray(list) || list.length > PAGE) throw new Error(tr('署名一覧の形式が不正です。', 'Invalid signature list format.'));
  const events = [];
  let examined = 0,
    failed = 0,
    unavailable = 0,
    stopReason = null,
    cursor = before;
  const missingRefs=[],verifiedRefs=[], seen = new Set([before]);
  for (const entry of list) {
    if (
      !entry ||
      !Object.hasOwn(entry, 'err') ||
      (Object.hasOwn(entry,'confirmationStatus') && entry.confirmationStatus !== 'finalized') ||
      base58Bytes(entry.signature, 88).length !== 64 ||
      seen.has(entry.signature)
    )
      throw new Error(tr('署名の形式またはページ送りが不正です。', 'Invalid signature format or pagination.'));
    seen.add(entry.signature);
    if (entry.err !== null) { failed++; verifiedRefs.push(entry.signature); }
    else {
      let tx;
      try {
        tx = await rpc('getTransaction', [
          entry.signature,
          { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
        ]);
      } catch (e) {
        if (!examined) throw e;
        stopReason = e.message;
        break;
      }
      if (!tx) { unavailable++; missingRefs.push(entry.signature); }
      else {
        if (tx.transaction?.signatures?.[0] !== entry.signature ||
            (Object.hasOwn(entry, 'slot') && entry.slot !== tx.slot))
          throw new GmtradeConflict(tr('署名一覧と取引の署名またはスロットが一致しません。',
            'Transaction signature or slot differs from the signature list.'));
        verifiedRefs.push(entry.signature);
        const decoded = decodeGmtradeTransaction(tx);
        if (decoded.failed) failed++;
        else events.push(...decoded.events.filter((e) => e.position === position));
      }
    }
    cursor = entry.signature;
    examined++;
  }
  return {
    events: orderAndCheck(await fundingEvents(events, checkFunding, fetcher, signal)),
    examined,
    failed,
    unavailable,missingRefs,verifiedRefs,
    stopReason,
    next: stopReason || list.length === PAGE ? cursor : null,
  };
}

const historyQuery = `query AccountTradeEvents($owner: String!, $before: String!) {
  tradeEvents(where: { user_eq: $owner, id_lt: $before }, orderBy: id_DESC, limit: 100) {
    id user store marketToken position order slot ts flags tradeId beforeTradeId afterTradeId
    beforeSizeInTokens afterSizeInTokens beforeSizeInUsd afterSizeInUsd executionPrice
    priceImpactValue priceImpactDiff pnlPnl pnlUncappedPnl pricesLongMin pricesLongMax pricesShortMin pricesShortMax
    feesOrderFeeForReceiverAmount feesOrderFeeForPoolAmount feesLiquidationFeeAmount
    feesLiquidationFeeForReceiverAmount feesTotalBorrowingFeeAmount feesBorrowingFeeForReceiverAmount
    feesFundingFeeAmount feesClaimableFundingFeeLongTokenAmount feesClaimableFundingFeeShortTokenAmount
  }
}`;

function indexedTrade(row, owner) {
  if (row?.user !== owner || ![row.store, row.marketToken, row.position, row.order].every(validKey))
    throw new Error(tr('GMTradeの口座または建玉を照合できません。', 'Could not verify the GMTrade account or position.'));
  function integer(key, signed = false, bits = 128) {
    const raw = row[key];
    if (typeof raw !== 'string' || !(signed ? /^-?\d{1,39}$/ : /^\d{1,39}$/).test(raw))
      throw new Error(tr('GMTradeイベントの数値を確認できません。', 'Could not verify the numeric values in the GMTrade event.'));
    const value = BigInt(raw);
    if ((signed ? BigInt.asIntN(bits, value) : BigInt.asUintN(bits, value)) !== value)
      throw new Error(tr('GMTradeイベントの数値が記録範囲を超えています。', 'A GMTrade event value is outside its on-chain range.'));
    return value;
  }
  const slot = Number(integer('slot'));
  const time = typeof row.ts === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.0+)?Z$/.test(row.ts)
    ? Date.parse(row.ts) : NaN;
  if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(time) ||
      new Date(time).toISOString().slice(0, 19) !== row.ts.slice(0, 19) || Number(row.id.split('-')[0]) !== slot)
    throw new Error(tr('GMTradeイベントの時刻・スロットが不正です。', 'Invalid timestamp or slot in a GMTrade event.'));
  const state = (prefix) => ({
    id: integer(prefix + 'TradeId', false, 64), tokens: integer(prefix + 'SizeInTokens'), usd: integer(prefix + 'SizeInUsd'),
  });
  return tradeView({
    recordId: row.id, slot, flags: Number(integer('flags')), trade: integer('tradeId', false, 64), user: owner,
    market: row.marketToken, position: row.position, store: row.store, order: row.order, ts: BigInt(time / 1000),
    before: state('before'), after: state('after'),
    prices: {
      long: { min: integer('pricesLongMin'), max: row.pricesLongMax == null ? null : integer('pricesLongMax') },
      short: { min: integer('pricesShortMin'), max: row.pricesShortMax == null ? null : integer('pricesShortMax') },
    },
    execution: integer('executionPrice'), impact: integer('priceImpactValue', true), impactDiff: integer('priceImpactDiff'),
    pnl: integer('pnlPnl', true), uncappedPnl: integer('pnlUncappedPnl', true),
    receiver: integer('feesOrderFeeForReceiverAmount'), pool: integer('feesOrderFeeForPoolAmount'),
    liquidation: integer('feesLiquidationFeeAmount'), liquidationReceiver: integer('feesLiquidationFeeForReceiverAmount'),
    borrow: integer('feesTotalBorrowingFeeAmount'), borrowReceiver: integer('feesBorrowingFeeForReceiverAmount'),
    funding: integer('feesFundingFeeAmount'), claimLong: integer('feesClaimableFundingFeeLongTokenAmount'),
    claimShort: integer('feesClaimableFundingFeeShortTokenAmount'),
  });
}

export async function gmtradeOwnerPage(owner, { before = null, fetcher = fetch, signal, checkFunding = false } = {}) {
  if (!validKey(owner) || (before !== null && !recordKey.test(before)))
    throw new Error(tr('GMTradeの口座アドレスまたはページ位置が不正です。', 'Invalid GMTrade account address or page cursor.'));
  const response = await fetcher(INDEXER, {
    method: 'POST', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: historyQuery, variables: { owner, before: before ?? '~' } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
  });
  if (!response.ok || partialResponse(response)) throw new Error(tr('GMTrade口座履歴 HTTP ', 'GMTrade account history HTTP ') + response.status);
  const payload = await response.json();
  const rows = payload?.data?.tradeEvents;
  if (payload?.errors?.length || !Array.isArray(rows) || rows.length > 100)
    throw new Error(tr('GMTradeの口座履歴の形式を確認できません。', 'Unexpected GMTrade account history format.'));
  let cursor = before ?? '~';
  const parsed = rows.map((row) => {
    if (typeof row?.id !== 'string' || !recordKey.test(row.id) || row.id >= cursor)
      throw new Error(tr('GMTradeの取得順・イベントIDを照合できません。', 'Could not verify the GMTrade event order or IDs.'));
    cursor = row.id;
    return indexedTrade(row, owner);
  });
  return { events: orderAndCheck(await fundingEvents(parsed, checkFunding, fetcher, signal)), examined: rows.length, next: rows.length === 100 ? cursor : null,
    unavailable: 0, failed: 0 };
}

async function readGmtradePage(query, key, before, options, scan, verifyOwners) {
  const fetchPage = () => query(key, { ...options, before });
  if (!scan) return fetchPage();
  let fresh = false;
  const page = await scan.read('events', before, () => {
    fresh = true;
    return fetchPage();
  }, async page => {
    const owners = query === gmtradePage ? [...new Set(page.events.map(event => event.user))] : null;
    if (owners?.length) await verifyOwners?.(owners);
    return {
      ...pageBounds(page.events, event => event.time),
      ownerTags: owners ? await Promise.all(owners.map(rpcOwnerTag)) : undefined,
      count: page.examined,
      missing: page.unavailable > 0,missingRefs:page.missingRefs,verifiedRefs:page.verifiedRefs,
      next: page.next,
    };
  });
  // A partially fetched RPC page ends immediately before the failed signature.
  // On replay, continue at that cursor rather than repeating the old error.
  return fresh ? page : { ...page, stopReason: null, fromCheckpoint: true };
}

function latestIndexerClose(history, owner) {
  let latest;
  for (const p of history?.nativePositions ?? []) {
    if (p.venue !== 'gmtrade' || p.account !== owner || p.historySource !== 'indexer') continue;
    const end = p.events.at(-1);
    if (end?.action !== '最終決済' || !recordKey.test(end.recordId) || end.recordId !== end.id) return null;
    if (!latest || latest.recordId < end.recordId) latest = end;
  }
  return latest;
}

function refreshConflict() {
  throw new GmtradeConflict(tr('差分を照合できません。保存済み履歴は変わりません。「口座の全期間を照会」で再確認してください。',
    'Could not verify changes. Saved history is unchanged. Use Load all account history to recheck.'));
}

// Read newest-first using the indexer's strict id_lt cursor. Look through
// the saved close to its opening AND the opening of every newer close. A
// position closed today may have opened well before the last saved close.
export async function gmtradeOwnerChanges(owner, history, { fetcher = fetch, signal, scan, checkFunding = false } = {}) {
  const anchor = latestIndexerClose(history, owner);
  if (!anchor || !validKey(owner)) refreshConflict();
  const byId = new Map(), pending = new Set();
  const nextByPosition = new Map(), predecessor = new Map();
  let before = null;
  do {
    const page = await readGmtradePage(gmtradeOwnerPage, owner, before, { fetcher, signal, checkFunding }, scan);
    if (signal?.aborted) signal.throwIfAborted();
    for (const e of [...page.events].reverse()) {
      if (e.recordId < anchor.recordId && !byId.has(anchor.recordId)) refreshConflict();
      byId.set(e.recordId, e);
      // Advancing past an unverified close would permanently hide it on
      // subsequent refreshes. A reused address must have gone flat first.
      const next = nextByPosition.get(e.position);
      if (next?.action === '新規' && next.recordId > anchor.recordId &&
          (e.afterAtoms !== '0' || e.afterUsd !== '0')) refreshConflict();
      if (next) predecessor.set(next.recordId, e.recordId);
      nextByPosition.set(e.position, e);
      if (e.action === '最終決済') {
        if (pending.has(e.position) || (e.recordId >= anchor.recordId && e.afterUsd !== '0')) refreshConflict();
        if (e.recordId >= anchor.recordId) pending.add(e.position);
      } else if (e.action === '新規') pending.delete(e.position);
    }
    before = page.next;
    if (byId.has(anchor.recordId) && !pending.size) break;
    if (!before) refreshConflict();
  } while (true);

  // Check every retained observation covered by the response, not just the
  // boundary timestamp. A partial or contradicted refresh must never be saved.
  for (const p of history.nativePositions) {
    if (p.venue !== 'gmtrade' || p.account !== owner || p.historySource !== 'indexer') continue;
    for (const [i, e] of p.events.entries()) {
      if (before && e.recordId < before) continue;
      // An inserted close/reopen can leave every saved ID and value intact.
      // Check the observed predecessor even if the old opening is off-page.
      const fresh = byId.get(e.recordId), previous = predecessor.get(e.recordId);
      if (!sameGmtradeEconomics(e, fresh) || (e.feeOracle?.max != null && fresh.feeOracle?.max == null) ||
          (i && previous && previous !== p.events[i - 1].recordId)) refreshConflict();
    }
  }
  const closes = gmtradePositions([...byId.values()]).filter(p => p.closed &&
    p.events.at(-1).recordId >= anchor.recordId);
  if (!closes.some(p => p.events.at(-1).recordId === anchor.recordId) || closes.some(p => !p.complete))
    refreshConflict();
  const newer = closes.filter(p => p.events.at(-1).recordId > anchor.recordId);
  return { events: orderAndCheck(newer.flatMap(p => p.events)), examined: byId.size };
}

// Keep each opening-to-flat lifecycle independent, even when the same position
// address is reused. A missing opening or an intermediate gap invalidates the
// lifecycle totals. Claimable funding stays separate from actual paid costs.
export function gmtradePositions(events, source) {
  const current = new Map(), positions = [];
  for (const e of orderAndCheck(events)) {
    const key = [e.store, e.market, e.user, e.position, e.side].join('/');
    let p = current.get(key);
    if (!p || (e.action === '新規' && e.beforeAtoms === '0')) {
      if (p) p.complete = false;
      p = { position: e.position, user: e.user, market: e.market, marketName: GMTRADE_POOLS.get(e.market), symbol: gmtradeSymbol(e.market),
        side: e.side, openedAt: e.time,
        complete: e.action === '新規' && e.continuous, closed: false, events: [] };
      positions.push(p);
      current.set(key, p);
    } else p.complete &&= e.continuous;
    p.events.push(e);
    p.lastAt = e.time;
    if (e.action === '最終決済' && e.afterUsd === '0') {
      p.closed = true;
      current.delete(key);
    }
  }
  return positions.map((p) => {
    const total = (amounts) => amounts.some((x) => x == null) ? null :
      textAmount(amounts.reduce((sum, value) => sum + decimal(value), 0n));
    const complete = p.closed && p.complete;
    const gross = complete ? total(p.events.map((e) => e.pnl)) : null;
    const fees = Object.fromEntries(['order','liquidation','borrowing','funding','claimLong','claimShort'].map((name) =>
      [name, complete ? total(p.events.map(e => name === 'funding' && e.fundingPayment?.instruction ?
        total(paidFunding(e).legs.map(leg => leg.valueUsd)) : e.fees[name].valueUsd)) : null]
    ));
    const paid = total([fees.order, fees.liquidation, fees.borrowing, fees.funding]);
    const afterCosts = gross !== null && paid !== null ? textAmount(decimal(gross) - decimal(paid)) : null;
    const historySource = p.events[0].recordId ? 'indexer' : source;
    const settlement = complete ? gmtradeSettlement(p.events, historySource) : { reason: 'history' };
    return { ...p, historySource, gross, fees, afterCosts, knownCost: settlement.knownCost, tradeNetExact: settlement.net ?? null,
      tradeCostExact: settlement.cost ?? null, tradeHoldReason: settlement.reason ?? null };
  }).sort((a, b) => b.lastAt - a.lastAt || gmtradeDisplayOrder(b.events.at(-1), a.events.at(-1)));
}

// Only the three identified pools have a verified base unit. Keep event P&L
// separate from the notional at execution and the oracle-valued costs.
function executionTotals(events, opening) {
  let units = 0n, value = 0n, priced = true;
  for (const e of events) {
    if (e.action === '担保等の変更' || (e.action === '新規' || e.action === '増玉') !== opening) continue;
    if (!e.quantitySol) return { quantity: null, average: null, value: null };
    const quantity = decimal(e.quantitySol);
    units += quantity;
    if (!e.executionUsd || decimal(e.executionUsd) <= 0n) priced = false;
    else value += quantity * decimal(e.executionUsd);
  }
  return { quantity: displayValue(units), average: priced && units ? displayValue(value / units) : null,
    value: priced ? displayValue(value / UNIT) : null };
}

// Use the opening event's on-chain identity across both the indexer and RPC.
// The position address can be reused, and each source has its own event ID.
export function gmtradeImport(positions, source) {
  const account = positions[0]?.user;
  if (!validKey(account) || positions.some(p => p.user !== account || p.events.some(e => e.user !== account)))
    return { positions: [], excluded: positions.length };
  const imported = [];
  const seen = new Set();
  for (const p of positions) {
    if (!p.complete || !p.closed || p.gross == null || p.events.length < 2) continue;
    const first = p.events[0], last = p.events.at(-1);
    if (first.action !== '新規' || first.beforeAtoms !== '0' || first.beforeUsd !== '0' ||
        first.time !== p.openedAt || last.action !== '最終決済' || last.afterAtoms !== '0' ||
        last.afterUsd !== '0' || last.time !== p.lastAt ||
        p.events.some((e, i) => e.position !== p.position || e.store !== first.store || e.market !== p.market ||
          e.side !== p.side || (i && !e.continuous))) continue;
    const nativeId = JSON.stringify([first.store, p.position, first.order, first.slot, first.tradeId]);
    if (seen.has(nativeId)) throw Error(tr('GMTradeの建玉が重複しています。', 'Duplicate GMTrade position.'));
    seen.add(nativeId);
    const entry = executionTotals(p.events, true), exit = executionTotals(p.events, false);
    const historySource = first.recordId ? 'indexer' : source === 'rpc' ? 'rpc' : 'file';
    const settlement = gmtradeSettlement(p.events, historySource);
    imported.push({
      id: JSON.stringify(['native', 'gmtrade', account, null, nativeId]),
      native: true, venue: 'gmtrade', nativeId, account, subaccount: null,
      historySource, tradeNetExact: settlement.net ?? null, tradeCostExact: settlement.cost ?? null,
      tradeHoldReason: settlement.reason ?? null,
      position: p.position, market: p.market, marketName: p.marketName,
      symbol: gmtradeSymbol(p.market) ?? p.market, side: p.side,
      openedAt: p.openedAt, closedAt: p.lastAt, quantity: 0,
      entryQty: entry.quantity, avgEntry: entry.average, entryValue: entry.value,
      exitQty: exit.quantity, avgExit: exit.average, exitValue: exit.value,
      grossExact: p.gross, gross: Number(p.gross), feeEstimates: p.fees, afterCosts: p.afterCosts,
      fees: null, feesExact: null, funding: null, fundingExact: null, borrow: null, borrowExact: null,
      net: null, netExact: null, cost: null, costExact: null,
      events: p.events.map(e => ({ ...e, type: 'gmtrade', id: eventKey(e) })),
    });
  }
  return { positions: imported, excluded: positions.length - imported.length };
}

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function eventDetails(e) {
  const action = tr(e.action, {
    '新規': 'Open', '増玉': 'Add', '部分決済': 'Reduce', '最終決済': 'Close', '担保等の変更': 'Collateral or other change',
  }[e.action] ?? e.action);
  const details = element('details'),
    time = new Date(e.time).toISOString().slice(0, 19).replace('T', ' ');
  details.append(
    element(
      'summary',
      time +
        ' UTC · ' +
        (e.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) +
        ' ' +
        action +
        tr(' · 約定PnL ', ' · Fill P&L ') +
        reviewUsd(e.pnl)
    )
  );
  const fields = [
    [
      tr('履歴の接続', 'History continuity'),
      e.continuous ? tr('読込範囲内で開始または前回の残高と一致', 'Opened within the loaded history or matches the previous balance') : tr('開始前の状態または中間イベントが未確認', 'Unverified opening balance or missing intermediate events'),
    ],
    [tr('建玉 / 口座', 'Position / Account'), e.position + ' / ' + e.user],
    [tr('市場トークン / 注文', 'Market token / Order'), e.market + ' / ' + e.order],
    [tr('取引ID / スロット', 'Trade ID / Slot'), e.tradeId + ' / ' + e.slot],
    [
      tr('建玉（指数トークン最小単位）', 'Position (smallest index token units)'),
      e.beforeAtoms + ' → ' + e.afterAtoms + tr('（約定数量 ', ' (filled quantity ') + e.deltaAtoms + tr('）', ')'),
    ],
    [tr('建玉（USD）', 'Position (USD)'), e.beforeUsd + ' → ' + e.afterUsd],
    [tr('約定価格（USD / 指数トークン最小単位）', 'Fill price (USD per smallest index token unit)'), e.executionPerAtom],
    [tr('約定PnL / 上限適用前（USD）', 'Fill P&L / Uncapped P&L (USD)'), e.pnl + ' / ' + e.uncappedPnl],
    [tr('価格影響 / 差額（USD）', 'Price impact / Difference (USD)'), e.impact + ' / ' + e.impactDiff],
  ];
  if (e.symbol === 'SOL') fields.push([tr('SOL建玉の約定', 'SOL position fill'), e.marketName + ' · ' + e.quantitySol + ' SOL @ ' + e.executionUsd + ' USD / SOL']);
  for (const [key, label] of Object.entries({
    order: tr('注文手数料', 'Order fee'),
    liquidation: tr('清算手数料', 'Liquidation fee'),
    borrowing: tr('借入料', 'Borrow fee'),
    funding: tr('記録上の資金調達費用', 'Recorded funding fee'),
    claimLong: tr('請求可能額（long token）', 'Claimable (long token)'),
    claimShort: tr('請求可能額（short token）', 'Claimable (short token)'),
  })) {
    const fee = e.fees[key];
    fields.push([
      label,
      fee.atoms + ' ' + fee.token + tr(' token 最小単位（参考換算 ', ' token base units (est. ') + (fee.valueUsd ?? '—') + tr(' USD）', ' USD)') +
        (['funding','claimLong','claimShort'].includes(key) && fee.atoms !== '0' ? ' · mint ' + (tokenFor(e,fee.token)?.mint ?? '—') : ''),
    ]);
  }
  if (needsPayment(e)) {
    const payment = paidFunding(e);
    fields.push([tr('資金調達の実支払', 'Actual funding paid'),payment.verified ?
      payment.legs.map(leg => leg.atoms + ' ' + leg.token + tr(' 最小単位',' atoms') + ' · ' + (leg.valueUsd ?? '—') + ' USD').join(' / ') + ' · ' +
      e.fundingPayment.signature + '/' + (e.fundingPayment.instruction ?? e.fundingPayment.trade) : gmtradeHoldReason('payment')]);
  }
  if (hasFundingClaim(e)) {
    for (const [role,key] of [['long','claimLong'],['short','claimShort']]) {
      if (e.fees[key].atoms === '0') continue;
      const receipt = fundingReceipt(e,role);
      fields.push([tr('資金調達の受領 ', 'Funding receipt · ') + role, receipt ?
        receipt.atoms + tr(' 最小単位 · mint ', ' atoms · mint ') + receipt.mint + ' · ' +
        new Date(receipt.time).toISOString() + ' · ' + (receipt.usd == null ? gmtradeHoldReason('receipt_oracle') :
          receipt.usd + ' USD') + ' · ' + receipt.id + tr(' · 約定 ', ' · Trade ') + receipt.execution +
          '/' + receipt.executionGroup + '.' + receipt.trade : gmtradeHoldReason('claim')]);
    }
  }
  const list = element('dl');
  for (const [label, value] of fields) {
    const term = element('dt', label), item = element('dd', value);
    term.style.marginTop = '0.6rem';
    term.style.fontWeight = '600';
    item.style.marginInlineStart = '0';
    item.style.fontVariantNumeric = 'tabular-nums';
    item.style.overflowWrap = 'anywhere';
    list.append(term, item);
  }
  details.append(list);
  const link = element('a', tr('Solana Explorerで照合', 'Verify in Solana Explorer'));
  link.href = e.signature ? 'https://explorer.solana.com/tx/' + e.signature :
    'https://explorer.solana.com/address/' + e.position;
  if (e.recordId) {
    details.append(element('p', tr('GMTradeインデクサーのイベントID ', 'GMTrade indexer event ID ') + e.recordId));
    link.textContent = tr('Solana Explorerで建玉アドレスを開く', 'Open position address in Solana Explorer');
  }
  link.target = '_blank';
  link.rel = 'noreferrer';
  details.append(link);
  return details;
}

function marketLabel(p, c) {
  return p.marketName + (c ? tr(' · 開始直前の現物値幅 ', ' · Spot range before entry ') + c.rangePct.toFixed(2) + '%' +
    (c.volumeRatio == null ? '' : tr(' · 出来高は直前12本の中央値の', ' · Volume vs. median of prior 12 candles ') + c.volumeRatio.toFixed(2) + tr('倍', '×')) : tr(' · 開始直前の現物は未照合', ' · No spot match before entry'));
}

function positionDetails(p, marketContext, labels) {
  const outer = element('details');
  const stamp = new Date(p.lastAt).toISOString().slice(0, 19).replace('T', ' ');
  const state = !p.complete ? tr('履歴不完全', 'Incomplete history') : p.closed ? tr('決済済み', 'Closed') : tr('建玉継続', 'Open');
  outer.append(element('summary', stamp + ' UTC · ' + (p.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) +
    ' · ' + state + tr(' · 約定PnL ', ' · Fill P&L ') + (p.gross ?? tr('未確定', 'Unconfirmed')) + (p.gross === null ? '' : ' USD')));
  if (p.marketName) {
    const label = element('p', nativeEntry('gmtrade',p) ? marketLabel(p, marketContext) : p.marketName);
    if (nativeEntry('gmtrade',p)) labels.set(p, label);
    outer.append(label);
  }
  appendTradeDetails(outer, p, p.closed && p.complete ? p.fees : null);
  return outer;
}

// Preview events acquire their journal IDs on import. Use the same IDs and
// cash postings before and after saving. Keep each nonzero payment leg and
// receipt separate, including simultaneous holds that a net cannot explain.
export function gmtradeFundingRows(p) {
  if (!['indexer','rpc'].includes(p.historySource) ||
      ['history','market','source'].includes(p.tradeHoldReason) ||
      !p.events.some(e => hasFundingClaim(e) || e.fees?.funding?.atoms !== '0')) return [];
  const events = p.events.map(e => e.id == null ? {...e,id:eventKey(e)} : e);
  return gmtradeCashPostings({...p,venue:'gmtrade',events})
    .filter(r => r.kind === 'funding' && r.sourceAmount !== '0')
    .map(row => {
      const receipt = row.field === 'CloseOrderV2.TransferChecked';
      const state = row.reason === 'unverified_claim' ? 'claim' :
        row.reason === 'funding_payment_unverified' ? 'payment' :
        row.originalAmount == null ? 'unknown' :
        receipt ? (row.usdAmount == null ? 'receipt_oracle' : 'received') :
          (row.usdAmount == null ? 'payment_oracle' : 'paid');
      return {...row,state};
    });
}

function appendFundingRows(outer,p) {
  const rows = gmtradeFundingRows(p);
  if (!rows.length) return;
  const labels = {
    paid:tr('支払', 'Paid'), received:tr('受取', 'Received'),
    receipt_oracle:tr('受取済み・換算保留', 'Received, USD value pending'),
    payment_oracle:tr('支払済み・換算保留', 'Paid, USD value pending'),
    claim:tr('請求可能・受領未確認', 'Claimable, receipt unverified'),
    payment:tr('記録額・実支払未確認', 'Recorded fee, payment unverified'),
    unknown:tr('照合保留', 'Unverified'),
  };
  const converted = rows.filter(row => row.usdAmount != null).length;
  const details = element('details', undefined, 'gmtrade-funding');
  details.append(element('summary',tr('資金調達の受払明細 · USD換算済み ', 'Funding entries · valued in USD ') +
    converted + '/' + rows.length));
  for (const row of rows) {
    const at = row.postedAt ?? row.observedAt;
    const leg = row.field === 'paidInCollateralAmount' ? tr('（担保）',' (collateral)') :
      row.field === 'paidInSecondaryOutputAmount' ? tr('（二次トークン）',' (secondary token)') : '';
    const values = [labels[row.state] + leg,row.originalAmount == null ?
      (row.sourceAmount ?? '—') + ' ' + row.currency + tr(' 最小単位',' atoms') :
      row.originalAmount + ' ' + row.currency];
    if (row.usdAmount != null) values.push(row.usdAmount + ' USD');
    if (row.conversion.rate != null) values.push(tr('最低オラクル価格 ', 'Minimum oracle price ') +
      row.conversion.rate + ' USD / ' + row.currency);
    if (at != null) values.push((row.originalAmount == null ? tr('記録時刻 ', 'Recorded at ') : '') +
      new Date(at).toISOString());
    values.push(row.sourceId);
    const line = element('p',values.join(' · '));
    line.style.overflowWrap = 'anywhere';
    details.append(line);
  }
  outer.append(details);
}

function appendTradeDetails(outer, p, fees) {
  outer.append(element('p', tr('建玉 ', 'Position ') + p.position + tr(' · 市場トークン ', ' · Market token ') + p.market));
  if (fees) {
    const usd = (v) => v == null ? tr('換算不能', 'Unavailable') : reviewUsd(v, false);
    outer.append(element('p', p.tradeNetExact != null
      ? tr('取引純損益 ', 'Trade net P&L ') + reviewUsd(p.tradeNetExact) +
        tr(' · 控除した費用 ', ' · Costs deducted ') + usd(p.tradeCostExact)
      : tr('純損益は未確定です。', 'Net P&L is unavailable. ') + gmtradeHoldReason(p.tradeHoldReason)));
    if (p.tradeNetExact == null) {
      const known = p.knownCost ?? (p.historySource && gmtradeSettlement(p.events,p.historySource).knownCost);
      if (known != null) outer.append(element('p',tr('換算済み費用の小計 ', 'Subtotal of verified costs ') + usd(known)));
    }
    outer.append(element('p', tr('注文手数料 ', 'Order fee ') + usd(fees.order) + tr(' · 清算料 ', ' · Liquidation fee ') + usd(fees.liquidation) +
      tr(' · 借入料 ', ' · Borrow fee ') + usd(fees.borrowing) + tr(' · 記録上の資金調達費用 ', ' · Recorded funding costs ') + usd(fees.funding)),
      element('p', (p.tradeNetExact != null ? '' :
        tr('記録済み費用控除後（参考） ', 'After recorded costs (estimate) ') + usd(p.afterCosts) + ' · ') +
      tr('別途請求可能な資金調達額 ', 'Separately claimable funding ') + usd(fees.claimLong) + tr('（long token） / ', ' (long token) / ') + usd(fees.claimShort) + tr('（short token）', ' (short token)')));
    appendFundingRows(outer,p);
  }
  outer.append(...p.events.map(eventDetails));
}

export function gmtradeReviewDetails(p) {
  const outer = element('div');
  const origin = p.historySource === 'indexer' ? tr('GMTradeインデクサー', 'GMTrade indexer') :
    p.historySource === 'rpc' ? 'Solana RPC' : tr('ローカル取引JSON（ネットワークとの照合なし）', 'Local transaction JSON (not verified on-chain)');
  outer.append(element('p', tr('取得元 ', 'Source · ') + origin));
  if (p.marketName) outer.append(element('p', p.marketName));
  outer.append(element('p', tr('費用控除前の損益 ', 'Gross P&L ') + reviewUsd(p.grossExact)));
  if (p.entryQty != null) {
    const qty = new Intl.NumberFormat('en-US', {maximumFractionDigits: 9}).format(p.entryQty);
    outer.append(element('p', tr('累計成立数量 ', 'Total filled ') + qty + ' SOL' +
      tr(' · 平均建値 ', ' · Avg. entry ') + reviewUsd(p.avgEntry, false) +
      tr(' · 平均決済値 ', ' · Avg. exit ') + reviewUsd(p.avgExit, false)));
  }
  outer.append(element('p', gmtradeScopeNote()));
  appendTradeDetails(outer, p, p.feeEstimates);
  return outer;
}

export function renderGmtrade(container, { spot = [], selection, spotCache, onSpotChange, signal, onNativeImport, getHistory } = {}) {
  const headline = element('summary', tr('GMTrade 公開アドレスで履歴を読む', 'GMTrade · Look up history by public address'));
  const help = element(
    'p',
    tr('公開口座はGMTradeのインデクサーに、建玉アドレスと資金調達の確認に使う注文アドレスはSolana RPCに照会します。「保存せずに履歴を見る」では公開口座の履歴をこの画面だけに表示します。ファイルは不要です。通常の照会では再開用のページを端末に保存します。決済済みの建玉を開くと新規・増玉・部分決済と費用を確認できます。', 'Public account lookups use the GMTrade indexer. Solana RPC receives position addresses and order addresses used to verify funding. “View history without saving” keeps public account history on this screen only. No file is needed. Regular lookups store pages on this device for resuming. Expand a closed position to see entries, additions, reductions and costs.')
  );
  const controls = element('div', undefined, 'review-tools');
  const field = element('label');
  const addressLabel = element('span', tr('公開口座アドレス', 'Public account address'));
  const address = element('input');
  address.type = 'text';
  address.autocomplete = 'off';
  address.spellcheck = false;
  field.append(addressLabel, address);
  const load = element('button', tr('履歴を照会', 'Load history')),
    more = element('button', tr('さらに古い履歴を取得', 'Load older history'));
  load.type = more.type = 'button';
  more.hidden = true;
  const fileLabel = element('label', tr('取引JSONを読み込む', 'Import transaction JSON'));
  const file = element('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  fileLabel.append(file);
  const source = element('select');
  for (const [value, name] of [['owner', tr('公開口座（GMTrade）', 'Public account (GMTrade)')], ['position', tr('建玉アドレス（Solana RPC）', 'Position address (Solana RPC)')]]) {
    const option = element('option', name);
    option.value = value;
    source.append(option);
  }
  source.value = 'owner';
  const sourceLabel = element('label', tr('照会先', 'Source'));
  sourceLabel.append(source);
  const view = element('select');
  for (const [value, name] of [['recent', tr('決済済み建玉・直近100件', 'Latest 100 closed positions')], ['all', tr('読込済みの全建玉', 'All loaded positions')], ['events', tr('約定イベント', 'Fill events')]]) {
    const option = element('option', name);
    option.value = value;
    view.append(option);
  }
  view.value = 'recent';
  const viewLabel = element('label', tr('表示対象', 'Show'));
  viewLabel.append(view);
  const preview = element('button', tr('保存せずに履歴を見る', 'View history without saving'));
  preview.setAttribute('data-history-preview', '');
  const allPages = element('button', tr('口座の全期間を照会', 'Load all account history'));
  preview.type = allPages.type = 'button';
  const fileOptions = element('details', undefined, 'review-file-source');
  fileOptions.append(element('summary', tr('GMTradeの取引ファイルを使う', 'Use a GMTrade transaction file')), fileLabel);
  controls.append(sourceLabel, field, load, more, fileOptions, viewLabel, preview, allPages);
  const receiptsButton = element('button', tr('注文の資金調達の受払をSolana RPCで照合', 'Check order funding payments and receipts on Solana RPC'));
  receiptsButton.type = 'button';
  receiptsButton.hidden = true;
  controls.append(receiptsButton);
  const changes = element('button', tr('新しい決済を照会', 'Load newer closes'));
  changes.type = 'button';
  changes.hidden = true;
  if (getHistory) controls.append(changes);
  const refreshChanges = () => {
    changes.hidden = !getHistory || source.value !== 'owner' ||
      !latestIndexerClose(getHistory(), address.value?.trim());
  };
  const status = element('p');
  status.setAttribute('role', 'status');
  const pager = element('div', undefined, 'review-tools');
  const newer = element('button', tr('新しい100件', 'Newer 100')), older = element('button', tr('古い100件', 'Older 100'));
  const range = element('span');
  newer.type = older.type = 'button';
  pager.append(newer, range, older);
  pager.hidden = true;
  const rows = element('div'),
    note = element('p', gmtradeScopeNote());
  const market = nativeSpotSource(spot, selection, spotCache), { context, asset } = market;
  const spotButton = element('button', tr(`GMTrade建玉の過去の${asset}現物足を取得`, `Load historical ${asset} spot candles for GMTrade`));
  spotButton.type = 'button';
  spotButton.hidden = true;
  const matchStatus = element('p');
  matchStatus.setAttribute('role', 'status');
  const marketLabels = new Map();
  let spotController, spotNote = '', displayed = new Map();
  const resume = element('button', tr('保存位置から再開', 'Resume from saved page'));
  resume.type = 'button';
  resume.setAttribute('data-history-resume', '');
  resume.hidden = true;
  const checkpoint = element('p');
  checkpoint.setAttribute('role', 'status');
  controls.append(spotButton, resume, checkpoint);
  const save = element('button', tr('取引レビューに取り込む', 'Import into Trade review'));
  save.type = 'button';
  save.setAttribute('data-native-import', 'gmtrade');
  save.hidden = true;
  const saveStatus = element('p', '', 'review-status');
  saveStatus.setAttribute('role', 'status');
  if (onNativeImport) controls.append(save, saveStatus);
  container.replaceChildren(headline, help, controls, status, pager, rows, matchStatus, note);
  const indexerLabel = tr('GMTradeインデクサー', 'GMTrade indexer');
  let events = [],
    next = null,
    offset = 0,
    positions = [],
    originLabel = '',
    previewOnly = false,
    run,
    changeBaseline,
    importFences,
    rpcOwners = new Set(),
    activeScan,
    scanBaseline,
    queriedCursors = new Set(),
    examined = 0,
    failed = 0,
    unavailable = 0;
  const scanScope = () => ['live', 'gmtrade', address.value.trim(), '', source.value === 'owner' ? 'indexer' : 'rpc-position'];
  const baseline = file => baselineForScan(scanScope(), file);
  // Older journals without per-account revisions retain their full-file fence.
  const incrementalBaseline = file => baseline(file) ?? file?.revision;
  let progressRequest = 0;
  async function showCheckpoint() {
    const generation = ++progressRequest;
    if (!globalThis.indexedDB || !validKey(address.value?.trim())) return;
    const scope = scanScope();
    try {
      const info = await scanProgress(scope);
      if (generation !== progressRequest || signal?.aborted || !container.isConnected) return;
      checkpoint.textContent = describeScan(info);
      resume.hidden = !info?.pages || info.complete || info.baseline !== baseline(getHistory?.());
    } catch (error) {
      if (generation === progressRequest && !signal?.aborted) checkpoint.textContent = error.message;
    }
  }
  save.onclick = async () => {
    if (previewOnly || save.disabled || save.hidden || signal?.aborted) return;
    const request = run, snapshot = positions;
    const current = () => container.isConnected && !signal?.aborted && run === request &&
      !request.signal.aborted && positions === snapshot;
    save.disabled = true;
    saveStatus.textContent = tr('決済履歴を保存中…', 'Saving closed positions…');
    try {
      const valid = () => current() && (changeBaseline === undefined || incrementalBaseline(getHistory?.()) === changeBaseline);
      if (activeScan) await activeScan.assertCurrent();
      if (!valid() || (scanBaseline !== undefined && scanBaseline !== baseline(getHistory?.()))) refreshConflict();
      const result = gmtradeImport(snapshot, originLabel === 'Solana RPC' ? 'rpc' : 'file');
      if (!result.positions.length)
        throw Error(tr('取り込める決済履歴がありません。', 'No closed positions are available to import.'));
      const jump = await onNativeImport(result, valid, activeScan, importFences);
      if (!current()) return;
      const savedBaseline = scanBaseline === undefined ? undefined : baseline(getHistory?.());
      if (activeScan) {
        if (!next) {
          await activeScan.finish();
          if (!current()) return;
          activeScan = null;
        }
        await showCheckpoint();
        if (!current()) return;
      }
      scanBaseline = savedBaseline;
      if (changeBaseline !== undefined) save.hidden = true;
      refreshChanges();
      const count = result.positions.length;
      saveStatus.textContent = tr(
        `決済済み建玉を${count}件取り込みました。保有中・履歴不完全の${result.excluded}件を除外しました。`,
        `Imported ${count} closed ${count === 1 ? 'position' : 'positions'}. Open or incomplete positions excluded · ${result.excluded}.`
      );
      if (jump) saveStatus.append(' ', jump);
    } catch (error) {
      if (current()) saveStatus.textContent = error.message;
    } finally {
      if (current()) save.disabled = false;
    }
  };
  // Both operations replace the current event array. Serialize them from
  // the permission prompt through publication of the updated history.
  function lockHistoryUpdates(locked) {
    more.disabled = receiptsButton.disabled = locked;
  }
  function reset() {
    run?.abort();
    progressRequest++;
    activeScan = null;
    previewOnly = false;
    scanBaseline = undefined;
    queriedCursors = new Set();
    checkpoint.textContent = '';
    resume.hidden = true;
    changeBaseline = undefined;
    importFences = undefined;
    rpcOwners = new Set();
    changes.disabled = false;
    refreshChanges();
    spotController?.abort();
    spotController = null;
    spotNote = '';
    spotButton.hidden = true;
    receiptsButton.hidden = true;
    lockHistoryUpdates(false);
    save.hidden = true;
    saveStatus.textContent = '';
    matchStatus.textContent = '';
    next = null;
    offset = 0;
    events = [];
    positions = [];
    originLabel = '';
    examined = failed = unavailable = 0;
    marketLabels.clear();
    displayed.clear();
    rows.replaceChildren();
    pager.hidden = true;
    more.hidden = true;
    preview.disabled = load.disabled = allPages.disabled = false;
    status.textContent = '';
  }
  globalThis.addEventListener?.('perp-account-erasing', ({detail}) => {
    if (detail.venue !== 'gmtrade') return;
    const owner = detail.account;
    if (!(source.value === 'owner' && address.value.trim() === owner) &&
        !rpcOwners.has(owner) && !events.some(event => event.user === owner) &&
        !getHistory?.()?.nativePositions?.some(p => p.venue === 'gmtrade' && p.account === owner && p.position === address.value.trim())) return;
    address.value = '';
    reset();
  }, { signal });
  signal?.addEventListener('abort', reset, { once: true });
  function positionScope() {
    const source = view.value === 'recent' ? positions.filter((p) => p.closed) : positions;
    return nativeScope('gmtrade', source, view.value === 'recent', market.selection(), context, asset);
  }
  function drawPage() {
    const { shown } = positionScope();
    let items = shown;
    if (view.value === 'events') {
      const visible = selection && new Set(shown.flatMap((p) => p.events.map(eventKey)));
      items = [...events].reverse().filter((e) => !visible || visible.has(eventKey(e)));
    }
    offset = Math.min(offset, Math.floor(Math.max(0, items.length - 1) / DISPLAY_PAGE) * DISPLAY_PAGE);
    const page = items.slice(offset, offset + DISPLAY_PAGE);
    const previous = displayed;
    displayed = new Map(page.map((item) => [item, previous.get(item) ?? (view.value === 'events' ? eventDetails(item) :
      positionDetails(item, nativeEntry('gmtrade', item) ? context(item) : null, marketLabels))]));
    for (const p of marketLabels.keys()) if (!displayed.has(p)) marketLabels.delete(p);
    rows.replaceChildren(...displayed.values());
    range.textContent = tr(`${offset + 1}〜${offset + page.length}件目`, `${offset + 1}–${offset + page.length}`);
    newer.disabled = offset === 0;
    older.disabled = offset + DISPLAY_PAGE >= items.length;
    pager.hidden = items.length <= DISPLAY_PAGE;
    more.hidden = !next || !older.disabled;
  }
  function refreshMarketLabels() {
    spotCoverage();
    if (selection) drawPage();
    for (const [p, label] of marketLabels) label.textContent = marketLabel(p, context(p));
  }
  function matchedTradeNet(shown) {
    const qualified = shown.filter(p => p.tradeNetExact != null);
    if (!qualified.length || shown.some(p => p.user !== shown[0].user))
      return tr('同一口座の費用を照合できるまで類似取引の純損益集計を保留します。',
        'Trade net P&L is unavailable until costs can be verified for one account.');
    const total = reviewUsd(textAmount(qualified.reduce((sum, p) => sum + decimal(p.tradeNetExact), 0n)));
    return tr(`費用照合済み ${qualified.length} / ${shown.length}件の取引純損益合計 ${total}。`,
      `Trade net P&L for ${qualified.length} of ${shown.length} matches with verified costs: ${total}. `);
  }
  function spotCoverage() {
    const { eligible, shown } = positionScope();
    const windows = market.windows(eligible);
    spotButton.hidden = !windows.length;
    spotButton.disabled = Boolean(spotController);
    matchStatus.textContent = (eligible.length ? tr(`開始を確認できた${asset}建玉 `, `Verified ${asset} entries `) + eligible.length + tr('件 · CoinGecko現物足照合 ', ' · CoinGecko spot matches ') +
      eligible.filter((item) => context(item)).length + tr(`件（${market.label()}、5分足の確定時に利用可能と仮定）。`, ` (${market.label()}, assumed available at each 5-minute close). `) : '') +
      selectionNote(market.selection(), shown.length) +
      (selection && shown.length ? matchedTradeNet(shown) : '') + spotNote;
  }
  spotButton.onclick = async () => {
    if (spotController || signal?.aborted) return;
    const controller = new AbortController();
    spotController = controller;
    spotNote = tr(` ${asset}現物履歴を取得しています。`, ` Loading ${asset} spot history…`);
    spotCoverage();
    const result = await backfillReviewSpot(market.windows(positionScope().eligible), {
      signal: controller.signal, onWindow(bars, asset, times) {
        if (!container.isConnected) return controller.abort();
        market.add(bars, asset, times);
      },
    });
    if (result.completed && container.isConnected) onSpotChange?.();
    if (controller.signal.aborted || !container.isConnected || spotController !== controller) return;
    spotController = null;
    spotNote = result.lastError;
    refreshMarketLabels();
  };
  view.onchange = () => { offset = 0; drawPage(); spotCoverage(); };
  source.onchange = () => {
    reset();
    address.value = '';
    refreshChanges();
    preview.hidden = allPages.hidden = source.value !== 'owner';
    addressLabel.textContent = source.value === 'owner' ? tr('公開口座アドレス', 'Public account address') : tr('建玉アドレス', 'Position address');
  };
  newer.onclick = () => {
    offset -= DISPLAY_PAGE;
    drawPage();
  };
  older.onclick = () => {
    offset += DISPLAY_PAGE;
    drawPage();
  };
  receiptsButton.onclick = async () => {
    if (receiptsButton.hidden || receiptsButton.disabled || !run) return;
    const controller = run;
    const loaded = events;
    lockHistoryUpdates(true);
    try {
      const granted = !globalThis.chrome?.permissions || await chrome.permissions.request({origins:[RPC + '/*']});
      if (!granted || controller.signal.aborted || loaded !== events) return;
      const updated = await fundingEvents(loaded,true,fetch,controller.signal);
      if (controller === run && loaded === events && !controller.signal.aborted) {
        events = updated;
        show(tr('取得できた確定済み送金を照合しました。', 'Checked available finalized transfers.'));
      }
    } catch (error) {
      if (controller === run && !controller.signal.aborted) status.textContent = error.message;
    } finally {
      if (controller === run) lockHistoryUpdates(false);
    }
  };
  function show(extra) {
    receiptsButton.hidden = ![indexerLabel,'Solana RPC'].includes(originLabel) || !events.some(e => hasFundingClaim(e) || needsPayment(e));
    positions = gmtradePositions(events, originLabel === 'Solana RPC' ? 'rpc' : 'file');
    const closes = positions.filter((p) => p.closed);
    if (onNativeImport && !previewOnly) {
      const mixed = positions.some(p => p.user !== positions[0].user);
      save.disabled = false;
      save.hidden = mixed || !closes.some(p => p.complete);
      saveStatus.textContent = mixed
        ? tr('取り込む履歴は1口座分に絞ってください。', 'Use history from one account per import.')
        : save.hidden ? tr('開始から決済まで連続した建玉が必要です。', 'Import requires a complete position from entry to close.')
        : tr('取得した全期間のうち、開始から決済まで連続した建玉をこの端末に保存します。同じ建玉だけを更新します。',
          'Save complete closed positions from all loaded history on this device. Only matching positions are updated.');
    }
    spotCoverage();
    drawPage();
    status.textContent = (previewOnly ? tr('閲覧のみ · 履歴と再開用ページは保存しません。 ',
      'View only · History and resume pages are not saved. ') : '') +
      tr('照会 ', 'Checked ') +
      examined +
      (originLabel === indexerLabel ? tr('イベント · 約定 ', ' events · Fills ') : tr('取引 · 約定 ', ' transactions · Fills ')) +
      events.length +
      tr('件 · 決済済み建玉 ', ' · Closed positions ') + closes.length + tr('件（開始から連続 ', ' (complete from entry ') + closes.filter((p) => p.complete).length +
      tr('件） · 失敗除外 ', ') · Failed and excluded ') +
      failed +
      tr(' · 取得不能 ', ' · Unavailable ') +
      unavailable +
      (originLabel ? ' · ' + originLabel : '') + (extra ? ' · ' + extra : '');
  }
  async function fetchPage({ append = false, throughEnd = false, incremental = false, resumeSaved = false, previewMode = false } = {}) {
    if (signal?.aborted || (append && (more.hidden || more.disabled))) return;
    if (!append) {
      reset();
      previewOnly = previewMode;
    }
    save.hidden = true;
    saveStatus.textContent = '';
    const controller = append ? run : new AbortController();
    if (!controller) return;
    run = controller;
    const current = () => container.isConnected && run === controller && !controller.signal.aborted;
    try {
      const key = address.value.trim();
      const byOwner = source.value === 'owner';
      const snapshot = getHistory?.();
      const ownerBaseline = baseline(snapshot);
      if (!validKey(key)) throw new Error(byOwner
        ? tr('32バイトの口座アドレスを入力してください。', 'Enter a 32-byte account address.')
        : tr('32バイトの建玉アドレスを入力してください。', 'Enter a 32-byte position address.'));
      const url = byOwner ? INDEXER : RPC;
      originLabel = byOwner ? indexerLabel : 'Solana RPC';
      changes.disabled = preview.disabled = load.disabled = allPages.disabled = true;
      lockHistoryUpdates(true);
      status.textContent = tr(originLabel + 'を照会しています。', 'Querying ' + originLabel + '…');
      const origin = new URL(url).origin + '/*';
      // A position can reveal its wallet only after the permission prompt and RPC.
      // Begin the marker read at the click, while requesting permission in the same user gesture.
      const [fences, allowed] = await Promise.all([
        !byOwner && !append && globalThis.indexedDB ? fileImportFences() : importFences,
        globalThis.chrome?.permissions ? chrome.permissions.request({ origins: [origin] }) : true,
      ]);
      if (!allowed) {
        throw new Error(tr(originLabel + 'の読み取り権限が必要です。', 'Read access to ' + originLabel + ' is required.'));
      }
      if (!current()) return;
      importFences = fences;
      // A view-only lookup sends only the public owner address to the indexer.
      // Checking the orders on RPC remains a separate explicit action.
      const checkFunding = !byOwner || (!previewOnly && globalThis.chrome?.permissions?.contains ?
        await chrome.permissions.contains({origins:[RPC + '/*']}) : false);
      if (!current()) return;
      if (globalThis.indexedDB && !append && !previewOnly) {
        scanBaseline = ownerBaseline;
        const lookupKind = byOwner && view.value === 'recent' ? 'recent' : 'page';
        const scan = await openHistoryScan(scanScope(), {
          baseline: scanBaseline, resume: resumeSaved,
          kind: incremental ? 'update' : throughEnd ? 'full' : lookupKind,
          signal: controller.signal, onProgress: info => {
            if (current()) checkpoint.textContent = describeScan(info);
          },
        });
        if (!current()) return;
        activeScan = scan;
        incremental = scan.kind === 'update';
        throughEnd = scan.kind === 'full';
        if (resumeSaved) view.value = scan.kind === 'recent' ? 'recent' : 'all';
      }
      resume.hidden = true;
      if (incremental) {
        if (!byOwner || !snapshot?.revision) refreshConflict();
        const delta = await gmtradeOwnerChanges(key, snapshot, { signal: controller.signal, scan: activeScan, checkFunding });
        if (!current()) return;
        if (incrementalBaseline(getHistory?.()) !== incrementalBaseline(snapshot)) refreshConflict();
        changeBaseline = incrementalBaseline(snapshot);
        events = delta.events;
        examined = delta.examined;
        show(events.length ? tr('前回の決済以降に完了した建玉のみ。取り込むと保存されます。',
          'Only positions closed since the last saved close. Choose Import to save.')
          : tr('保存済みの決済以降に新しい決済はありません。', 'No closes after the last saved close.'));
        if (!events.length) {
          saveStatus.textContent = '';
          if (activeScan) {
            await activeScan.finish();
            if (current()) { activeScan = null; checkpoint.textContent = ''; }
          }
        }
        return;
      }
      const query = byOwner ? gmtradeOwnerPage : gmtradePage;
      let cursor = append ? next : null;
      const previousCount = events.length;
      let closesRead = 0;
      const recentCloses = byOwner && !append && view.value === 'recent';
      const merged = [...events];
      const scan = activeScan;
      const verifyOwners = async owners => {
        controller.signal.throwIfAborted();
        for (const owner of owners) rpcOwners.add(owner);
        try {
          await checkFileImport(fences, owners.map(account => ({ venue: 'gmtrade', account })));
        } catch (error) {
          // This checkpoint can have earlier ownerless signature pages. Drop it only
          // if the scan ID still belongs to this lookup.
          await scan.discard();
          if (current()) address.value = '';
          throw new GmtradeConflict(error.message);
        }
      };
      do {
        const page = await readGmtradePage(query, key, cursor, { signal: controller.signal, checkFunding }, scan, verifyOwners);
        if (!current()) return;
        queriedCursors.add(cursor);
        if (page.next && queriedCursors.has(page.next))
          throw new GmtradeConflict(tr('履歴取得のページ位置が循環しています。', 'History pagination returned a repeated cursor.'));
        cursor = page.next;
        merged.push(...page.events);
        closesRead += page.events.filter((e) => e.action === '最終決済' && e.afterUsd === '0' &&
          (!selection || e.time <= selection.cutoff)).length;
        examined += page.examined;
        failed += page.failed;
        unavailable += page.unavailable;
        const keepReading = cursor && !page.stopReason && (throughEnd ||
          (resumeSaved && page.fromCheckpoint) || (recentCloses && closesRead < DISPLAY_PAGE));
        if (keepReading) {
          // Preserve the last successful cursor and rows if a later page fails.
          events = merged;
          next = cursor;
          status.textContent = tr(`${originLabel}を照会中 · 取得済み ${examined}件`, `Querying ${originLabel} · Loaded ${examined}`);
        } else {
          events = orderAndCheck(merged);
          next = cursor;
          if (!selection && view.value === 'events' && append && events.length > previousCount)
            offset = Math.floor(previousCount / DISPLAY_PAGE) * DISPLAY_PAGE;
          show(page.stopReason ?? (next ? tr('続きあり', 'More available') : tr('取得元が返した範囲の末尾', 'End of available history')));
          break;
        }
      } while (cursor && current());
    } catch (e) {
      if (current()) {
        if (e instanceof GmtradeConflict) {
          // The earlier page is no longer trustworthy, even if it looked complete.
          reset();
          status.textContent = e.message;
        } else if (events.length) {
          try {
            events = orderAndCheck(events);
            show(e.message);
          } catch (conflict) {
            reset();
            status.textContent = conflict.message;
          }
        } else status.textContent = e.message;
      }
    } finally {
      if (current()) {
        changes.disabled = preview.disabled = load.disabled = allPages.disabled = false;
        lockHistoryUpdates(false);
        if (activeScan) await showCheckpoint();
      }
    }
  }
  load.onclick = () => fetchPage();
  preview.onclick = () => {
    if (preview.disabled || source.value !== 'owner') return;
    return fetchPage({ previewMode:true });
  };
  changes.onclick = () => {
    if (changes.hidden || changes.disabled) return;
    view.value = 'all';
    return fetchPage({ incremental:true });
  };
  more.onclick = () => fetchPage({ append:true });
  allPages.onclick = () => {
    if (source.value !== 'owner') return;
    view.value = 'all';
    return fetchPage({ throughEnd:true });
  };
  resume.onclick = () => {
    if (resume.hidden || load.disabled) return;
    return fetchPage({ resumeSaved:true });
  };
  address.oninput = () => { reset(); return showCheckpoint(); };
  file.onchange = async () => {
    const choice = file.files[0];
    if (!choice) return;
    reset();
    const controller = new AbortController();
    run = controller;
    try {
      if (choice.size > 16 * 1024 * 1024) throw new Error(tr('ファイルの上限は16 MiBです。', 'Maximum file size is 16 MiB.'));
      const [fences, text] = await Promise.all([globalThis.indexedDB && fileImportFences(), choice.text()]);
      if (run !== controller || controller.signal.aborted || !container.isConnected) return;
      const result = importGmtrade(JSON.parse(text));
      if (fences) {
        const owners = [...new Set(result.events.map(e => e.user))];
        await checkFileImport(fences, owners.map(account => ({ venue: 'gmtrade', account })));
      }
      if (run !== controller || controller.signal.aborted || !container.isConnected) return;
      importFences = fences;
      events = result.events;
      examined = result.examined;
      failed = result.failed;
      originLabel = tr('ローカルファイル', 'Local file');
      show('');
    } catch (e) {
      if (!controller.signal.aborted) status.textContent = e.message;
    } finally {
      file.value = '';
    }
  };
  return bars => {
    market.refresh(bars);
    if (events.length) refreshMarketLabels();
  };
}
