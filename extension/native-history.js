import { fundingReceipt } from './gmtrade-funding.js';
import { needsPayment, paidFunding } from './gmtrade-funding-paid.js';
import { decimal, numeric, textAmount } from './decimal.js';
import { checkPhoenixOverlap } from './phoenix-overlap.js';
import { compareGmtradeEvents } from './gmtrade-order.js';
import { gmtradeSettlement, gmtradeSymbol, sameGmtradeEconomics } from './gmtrade-settlement.js';
import { tr } from './i18n.js';

// These records come only from the exchange adapters. The normalized JSON
// reader never accepts a native settlement, an order link or a derived total.
const kinds = { phoenix: ['fill'], jupiter: ['usdFill', 'collateral'], gmtrade: ['gmtrade'] };
const validTime = t => Number.isSafeInteger(t) && t >= 0 && t <= 8.64e15;
const amount = n => typeof n === 'string' && numeric(n) && /^-?\d+(?:\.\d{1,30})?$/.test(n);
// Common settlement totals use the ledger's 18-decimal USD precision.
// GMTrade retains 20 decimal places and its own trade-only cost basis.
const ledgerAmount = n => amount(n) && (n.split('.')[1]?.length ?? 0) <= 18;
const invalid = () => {
  throw Error(tr('取引所の建玉と明細を照合できません。履歴を再取得してください。',
    'Position and event records do not agree. Reload the exchange history.'));
};

function checkPosition(p) {
  if (p?.native !== true || !Object.hasOwn(kinds, p.venue) || !p.account || !p.nativeId ||
      typeof p.account !== 'string' || typeof p.nativeId !== 'string' ||
      (p.venue === 'phoenix' ? !/^PDA \d+ \/ \d+$/.test(p.subaccount) : p.subaccount !== null) ||
      p.id !== JSON.stringify(['native', p.venue, p.account, p.subaccount, p.nativeId]) ||
      typeof p.symbol !== 'string' || !p.symbol || !['long', 'short'].includes(p.side) ||
      !validTime(p.openedAt) || !validTime(p.closedAt) || p.closedAt < p.openedAt ||
      !Array.isArray(p.events) || p.events.length < 2 ||
      p.events[0]?.time !== p.openedAt || p.events.at(-1)?.time !== p.closedAt ||
      !amount(p.grossExact) || Number(p.grossExact) !== p.gross) invalid();
  if (p.venue === 'jupiter' && (!p.positionId || p.nativeId !== JSON.stringify([p.positionId, p.openedAt]))) invalid();
  if (p.venue === 'gmtrade') {
    const first = p.events[0];
    if (!['file', 'indexer', 'rpc'].includes(p.historySource) ||
        p.nativeId !== JSON.stringify([first.store, p.position, first.order, first.slot, first.tradeId])) invalid();
    if ([p.net, p.cost, p.netExact, p.costExact].some(v => v != null)) invalid();
    // An older snapshot lacks the raw oracle bounds. Never promote its estimate
    // to a trade result. For new results recompute the full sum on every load.
    if (p.tradeNetExact != null || p.tradeCostExact != null) {
      const verified = gmtradeSettlement(p.events, p.historySource);
      if (verified.reason || p.tradeHoldReason != null || verified.gross !== p.grossExact ||
          verified.net !== p.tradeNetExact || verified.cost !== p.tradeCostExact ||
          p.afterCosts !== textAmount(decimal(verified.gross) - decimal(verified.cost)) || p.symbol !== gmtradeSymbol(p.market) || p.side !== first.side ||
          Object.entries(verified.fees).some(([name, value]) => p.feeEstimates?.[name] !== value)) invalid();
    }
  } else {
    if (![p.grossExact, p.feesExact, p.borrowExact, p.fundingExact, p.costExact, p.netExact].every(ledgerAmount) ||
        decimal(p.feesExact) + decimal(p.borrowExact) + decimal(p.fundingExact) !== decimal(p.costExact) ||
        decimal(p.grossExact) - decimal(p.costExact) !== decimal(p.netExact) ||
        Number(p.netExact) !== p.net || Number(p.costExact) !== p.cost) invalid();
  }
  let time = p.openedAt;
  for (const e of p.events) {
    if (!kinds[p.venue].includes(e?.type) || !validTime(e.time) || e.time < time || e.planId || e.orderId ||
        typeof e.id !== 'string' || !e.id) invalid();
    if (e.type === 'collateral' && !ledgerAmount(e.collateralUsdDelta)) invalid();
    if (e.type === 'usdFill' && (!ledgerAmount(e.sizeUsd) || !ledgerAmount(e.price))) invalid();
    if (e.type === 'fill' && (e.account !== p.account || e.subaccount !== p.subaccount || e.venue !== p.venue ||
        e.symbol !== p.symbol || !ledgerAmount(e.quantity) || !ledgerAmount(e.price))) invalid();
    if (e.type === 'gmtrade' && (e.position !== p.position || e.user !== p.account ||
        e.market !== p.market || !Number.isSafeInteger(e.slot) || !/^\d+$/.test(e.tradeId))) invalid();
    time = e.time;
  }
}

// Two adjacent RPC lifecycles that meet in one slot rely on instruction
// offsets from the same transaction. Switch the entire connected sequence
// to indexer IDs together, even when it spans several pages.
function retainedRpcIds(saved, incoming) {
  const refreshed = new Set(incoming.map(p => p?.id));
  const rpc = saved.filter(p => p.historySource === 'rpc').sort((a, b) =>
    a.position.localeCompare(b.position) || compareGmtradeEvents(a.events[0], b.events[0]));
  const retained = new Set();
  for (let i = 0; i < rpc.length;) {
    const start = i++;
    while (i < rpc.length && rpc[i].position === rpc[start].position &&
        rpc[i - 1].events.at(-1).slot === rpc[i].events[0].slot) i++;
    if (i === start + 1) continue;
    const chain = rpc.slice(start, i);
    if (chain.some(p => !refreshed.has(p.id))) for (const p of chain) retained.add(p.id);
  }
  return retained;
}

// Merge whole lifecycles, never individual legs from different observations.
// A shorter response (especially a reused Jupiter PDA) cannot erase a prior
// verified close. JSON and direct imports remain separate selectable sources.
export function mergeNativePositions(saved, incoming, venue) {
  if (!Array.isArray(incoming)) invalid();
  const merged = new Map(saved.map(p => [p.id, p]));
  const keepRpc = venue === 'gmtrade' && retainedRpcIds(saved, incoming);
  const seen = new Set();
  for (let p of incoming) {
    checkPosition(p);
    if (p.venue !== venue || p.account !== incoming[0].account || seen.has(p.id)) invalid();
    seen.add(p.id);
    const previous = merged.get(p.id);
    const recognizedPool = venue === 'gmtrade' && previous?.symbol === p.market &&
      previous.market === p.market && p.symbol === gmtradeSymbol(p.market);
    if (previous && ((previous.symbol !== p.symbol && !recognizedPool) || previous.side !== p.side)) invalid();
    if (previous && p.venue !== 'gmtrade') {
      // A missing collateral transfer can leave the USD size and close
      // unchanged while silently reducing fees. Allow added evidence only.
      const details = new Map(p.events.map(e => [e.id, e]));
      if (previous.events.some(e => {
        const next = details.get(e.id);
        return !next || e.time !== next.time || e.subMs !== next.subMs || e.type !== next.type;
      })) invalid();
    }
    if (previous && p.venue === 'gmtrade') {
      // The RPC and indexer name the same event differently. Compare the
      // economic record before accepting a change of source, especially JSON.
      if (previous.events.length !== p.events.length ||
          previous.events.some((e, i) => !sameGmtradeEconomics(e, p.events[i])) ||
          (previous.historySource === p.historySource && previous.events.some((e, i) => e.id !== p.events[i].id)))
        throw Error(tr('同じGMTrade建玉の保存済み明細と取得結果に矛盾があります。保存を見送りました。',
          'Conflicting GMTrade records for the same position. Saved history is unchanged.'));
      // Preserve the stronger event ordering, independently of which network
      // observation carries finalized funding evidence.
      const retain = (previous.historySource === 'indexer' && p.historySource !== 'indexer') ||
        (previous.historySource === 'rpc' && (p.historySource === 'file' ||
          (p.historySource === 'indexer' && keepRpc.has(p.id))));
      const base = retain ? previous : p, extra = retain ? p : previous;
      if (base.historySource !== 'file' && extra.historySource !== 'file' && extra.events.some(e => e.fundingReceipts || e.fundingPayment)) {
        const events = base.events.map((e,i) => {
          const old = extra.events[i];
          if (!old.fundingReceipts && !old.fundingPayment) return e;
          return { ...e, claimOracles:e.claimOracles ?? old.claimOracles,
            ...(old.fundingPayment && paidFunding(old).verified && {fundingPayment:old.fundingPayment}),
            ...(old.fundingReceipts && {transferOut:old.transferOut,fundingReceipts:{...old.fundingReceipts,...e.fundingReceipts}}) };
        });
        const verified = gmtradeSettlement(events,base.historySource);
        const feeEstimates = {...base.feeEstimates};
        if (verified.fees?.funding != null && !verified.reason) feeEstimates.funding = verified.fees.funding;
        p = { ...base, events, feeEstimates,
          afterCosts:verified.cost == null ? base.afterCosts : textAmount(decimal(verified.gross)-decimal(verified.cost)),
          tradeNetExact:verified.net ?? null, tradeCostExact:verified.cost ?? null,
          tradeHoldReason:verified.reason ?? null };
        checkPosition(p);
      } else p = base;
      if (previous.tradeNetExact != null && p.tradeNetExact == null && p.historySource !== 'file') invalid();
    }
    merged.set(p.id, p);
  }
  return checkOverlap([...merged.values()]);
}

// Versions predating funding receipts, and versions that stored a bare
// transaction coordinate, treated a nominal reduction fee as paid. Preserve
// the events and nominal amounts while withdrawing only the unsupported net.
export function recheckHistoricalFunding(row) {
  if (row?.venue !== 'gmtrade' || row.tradeNetExact == null || !Array.isArray(row.events) ||
      !row.events.some(e => needsPayment(e) && e.fundingPayment?.instruction == null)) return row;
  const settlement = gmtradeSettlement(row.events,row.historySource);
  if (settlement.reason !== 'payment') return row;
  return {...row,tradeCostExact:null,tradeNetExact:null,tradeHoldReason:settlement.reason};
}

export function checkedNativePositions(rows = []) {
  if (!Array.isArray(rows)) invalid();
  rows = rows.map(recheckHistoricalFunding);
  const ids = new Set();
  for (const p of rows) {
    checkPosition(p);
    if (ids.has(p.id)) invalid();
    ids.add(p.id);
  }
  return checkOverlap(rows);
}

// Reused position accounts must describe disjoint lifecycles. Timestamp
// resolution on Jupiter is one second, so an equal boundary is ambiguous.
function checkOverlap(rows) {
  checkPhoenixOverlap(rows);
  const groups = new Map(), transactions = new Set();
  const gmEvents = new Set(), gmReceipts = new Set(), gmBlocks = new Map();
  for (const p of rows) {
    if (p.venue === 'phoenix') continue;
    const jupiter = p.venue === 'jupiter';
    const key = JSON.stringify([p.venue, p.account, jupiter ? p.positionId : p.position]);
    for (const e of p.events) {
      if (!jupiter) {
        if (gmEvents.has(e.id)) invalid();
        gmEvents.add(e.id);
        for (const role of Object.keys(e.fundingReceipts ?? {})) {
          const receipt = fundingReceipt(e,role);
          if (p.historySource === 'file' || !['long','short'].includes(role) || !receipt || gmReceipts.has(receipt.id)) invalid();
          gmReceipts.add(receipt.id);
        }
        if (e.recordId) {
          const block = e.recordId.slice(0, 18);
          if (gmBlocks.has(e.slot) && gmBlocks.get(e.slot) !== block) invalid();
          gmBlocks.set(e.slot, block);
        }
      }
      const id = JSON.stringify([key, jupiter ? e.id : [e.slot, e.tradeId, e.order]]);
      if (transactions.has(id)) invalid();
      transactions.add(id);
    }
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  for (const positions of groups.values()) {
    if (positions[0].venue === 'jupiter') {
      positions.sort((a, b) => a.openedAt - b.openedAt);
      const { symbol, side } = positions[0];
      if (positions.some((p, i) => p.symbol !== symbol || p.side !== side ||
          (i && p.openedAt <= positions[i - 1].closedAt))) invalid();
    } else {
      positions.sort((a, b) => compareGmtradeEvents(a.events[0], b.events[0]) ?? 0);
      for (let i = 1; i < positions.length; i++) {
        const previous = positions[i - 1], next = positions[i];
        const order = compareGmtradeEvents(previous.events.at(-1), next.events[0]);
        if (next.openedAt < previous.closedAt || order === null || order >= 0) invalid();
      }
    }
  }
  return rows;
}
