import { needsPayment, paidFunding } from './gmtrade-funding-paid.js';
import { fundingReceipt } from './gmtrade-funding.js';
import { decimal, textAmount, UNIT } from './decimal.js';
import { compareGmtradeEvents } from './gmtrade-order.js';
import { tr } from './i18n.js';

import { GMTRADE_POOLS, SOL_POOLS } from './gmtrade-pools.js';
export { GMTRADE_POOLS, SOL_POOLS, gmtradeSymbol } from './gmtrade-pools.js';

export const gmtradeRecordKey = /^\d{12}-[1-9A-HJ-NP-Za-km-z]{5}-\d{6}-\d{6}(?:-\d{6})+$/;

// Network and file imports can describe the same execution with different
// identifiers. Ignore page-local continuity and allow pre-v0.19 snapshots
// without the oracle range to be upgraded by a fresh observation.
export function sameGmtradeEconomics(a, b) {
  if (!a || !b) return false;
  const old = a.feeOracle, next = b.feeOracle;
  if (old && next && (old.token !== next.token || old.min !== next.min ||
      (old.max != null && next.max != null && old.max !== next.max))) return false;
  if (a.transferOut && b.transferOut && JSON.stringify(a.transferOut) !== JSON.stringify(b.transferOut)) return false;
  for (const role of ['long','short']) {
    const q = a.claimOracles?.[role], r = b.claimOracles?.[role];
    if (q && r && (q.min !== r.min || (q.max != null && r.max != null && q.max !== r.max))) return false;
    if (a.fundingReceipts?.[role] && b.fundingReceipts?.[role] &&
        JSON.stringify(a.fundingReceipts[role]) !== JSON.stringify(b.fundingReceipts[role])) return false;
  }
  const left = a.fundingPayment, right = b.fundingPayment;
  if (left && right && (left.signature !== right.signature || left.trade !== right.trade ||
      (left.instruction != null && right.instruction != null && JSON.stringify(left) !== JSON.stringify(right)))) return false;
  const values = ({ fundingPayment, fundingIncrease, type, id, signature, instruction, recordId, continuous, feeOracle, transferOut, claimOracles, fundingReceipts, ...event }) => JSON.stringify(event);
  return values(a) === values(b);
}

// Indexer and RPC records have different local IDs but must agree on the
// amounts used for the journal and its conversion into USD.
export function gmtradeReceiptEconomics(event) {
  const {feeOracle, fees} = event;
  if (!feeOracle || !fees) return null;
  const charges = {};
  for (const type of ['order','liquidation','borrowing','funding','claimLong','claimShort']) {
    const charge = fees[type];
    if (!charge) return null;
    charges[type] = {atoms:charge.atoms,token:charge.token,valueUsd:charge.valueUsd};
  }
  return {
    quantitySol:event.quantitySol, executionUsd:event.executionUsd, impact:event.impact,
    impactDiff:event.impactDiff, pnl:event.pnl, uncappedPnl:event.uncappedPnl,
    feeOracle:{token:feeOracle.token,min:feeOracle.min,max:feeOracle.max},fees:charges,
  };
}

const unsigned = n => typeof n === 'string' && /^\d{1,39}$/.test(n) && BigInt(n) < 2n ** 128n;
const usd = n => typeof n === 'string' && /^-?\d{1,20}(?:\.\d{1,20})?$/.test(n);
const paid = ['order', 'liquidation', 'borrowing', 'funding'];
const oracleScale = UNIT / 10n ** 20n;

// Fresh events do not have a journal ID yet. On reload the ID must still
// identify the very same indexer record or transaction instruction.
function validIdentity(e, source) {
  if (!Number.isSafeInteger(e.slot) || e.slot < 0) return false;
  if (source === 'indexer') return typeof e.recordId === 'string' && gmtradeRecordKey.test(e.recordId) &&
    Number(e.recordId.slice(0, 12)) === e.slot && e.signature == null && e.instruction == null &&
    (e.id === undefined || e.id === e.recordId);
  return e.recordId == null && typeof e.signature === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(e.signature) &&
    typeof e.instruction === 'string' && /^\d+\.\d+$/.test(e.instruction) &&
    e.instruction.split('.').every(n => Number.isSafeInteger(Number(n)) && String(Number(n)) === n) &&
    (e.id === undefined || e.id === e.signature + '/' + e.instruction);
}

function validMovement(e) {
  if (![e.previousId, e.tradeId, e.beforeAtoms, e.afterAtoms, e.deltaAtoms].every(unsigned) ||
      BigInt(e.previousId) >= BigInt(e.tradeId) || BigInt(e.tradeId) >= 2n ** 64n ||
      ![e.beforeUsd, e.afterUsd, e.executionPerAtom].every(n => usd(n) && decimal(n) >= 0n)) return false;
  const before = BigInt(e.beforeAtoms), after = BigInt(e.afterAtoms);
  // A partial close cannot leave only one of the two position balances flat.
  if ((after === 0n) !== (decimal(e.afterUsd) === 0n)) return false;
  const delta = after - before, size = delta < 0n ? -delta : delta;
  const action = delta === 0n ? '担保等の変更' : delta > 0n ? (before ? '増玉' : '新規') :
    (after ? '部分決済' : '最終決済');
  if (e.action !== action || String(size) !== e.deltaAtoms ||
      delta * (decimal(e.afterUsd) - decimal(e.beforeUsd)) < 0n) return false;
  return !SOL_POOLS.has(e.market) || (e.quantitySol === textAmount(size * UNIT / 1000000000n) &&
    e.executionUsd === textAmount(decimal(e.executionPerAtom) * 1000000000n));
}

export function gmtradeHistoryReason(events, source, { allowOpen = false } = {}) {
  const first = events[0], last = events.at(-1);
  if (!['rpc', 'indexer'].includes(source)) return 'source';
  if (!GMTRADE_POOLS.has(first?.market)) return 'market';
  if (first.action !== '新規' || first.beforeAtoms !== '0' || first.beforeUsd !== '0' ||
      (!allowOpen && (events.length < 2 || last.action !== '最終決済' || last.afterAtoms !== '0' ||
        last.afterUsd !== '0'))) return 'history';
  for (const [i, event] of events.entries()) {
    const previous = events[i - 1];
    if (event.continuous !== true || !usd(event.pnl) || !validIdentity(event, source) || !validMovement(event) ||
        ['user', 'position', 'store', 'market', 'side'].some(key => event[key] !== first[key]) ||
        (previous && (!(compareGmtradeEvents(previous, event) < 0) || previous.time > event.time ||
          previous.afterAtoms !== event.beforeAtoms || previous.afterUsd !== event.beforeUsd ||
          previous.tradeId !== event.previousId || previous.afterAtoms === '0')) ||
        (['新規', '増玉'].includes(event.action) && decimal(event.pnl) !== 0n))
      return 'history';
  }
  return null;
}

// This deliberately has a different name from the ledger's settled net.
// The TradeEvent contains the four charges, but no settlement record for
// builder fees or a receipt for claimable funding. Never count a claim as cash.
export function gmtradeSettlement(events, source) {
  const reason = gmtradeHistoryReason(events, source);
  if (reason) return { reason };
  const first = events[0];
  let gross = 0n, cost = 0n, received = 0n, pending = null;
  const receiptIds = new Set();
  const totals = new Map(paid.map(name => [name, 0n]));
  for (const event of events) {
    gross += decimal(event.pnl);
    const quote = event.feeOracle;
    for (const [role,key] of [['long','claimLong'],['short','claimShort']]) {
      const claim = event.fees?.[key];
      if (claim?.token !== role || !unsigned(claim.atoms) || (claim.atoms === '0' && claim.valueUsd !== '0')) {
        pending = 'claim';
        continue;
      }
      if (claim.atoms === '0') continue;
      const receipt = fundingReceipt(event,role);
      if (!receipt || receiptIds.has(receipt.id)) { pending = 'claim'; continue; }
      receiptIds.add(receipt.id);
      if (receipt.usd == null) pending ??= 'receipt_oracle';
      else received += decimal(receipt.usd);
    }
    if (!quote || !['long', 'short'].includes(quote.token) || quote.token !== first.feeOracle?.token ||
        !unsigned(quote.min) || !unsigned(quote.max) ||
        BigInt(quote.min) <= 0n || BigInt(quote.min) > BigInt(quote.max)) {
      pending ??= 'oracle';
      continue;
    }
    for (const name of paid) {
      const fee = event.fees[name];
      if (name === 'funding' && needsPayment(event)) {
        const payment = paidFunding(event);
        if (!payment.verified) { pending ??= 'payment'; continue; }
        for (const leg of payment.legs) {
          if (leg.valueUsd == null) { pending ??= 'oracle'; continue; }
          const value = decimal(leg.valueUsd);
          cost += value;
          totals.set(name,totals.get(name) + value);
        }
        continue;
      }
      if (fee?.token !== quote.token || !unsigned(fee.atoms)) { pending ??= 'oracle'; continue; }
      const amount = BigInt(fee.atoms) * BigInt(quote.min) * oracleScale;
      if (textAmount(amount) !== fee.valueUsd) { pending ??= 'oracle'; continue; }
      cost += amount;
      totals.set(name, totals.get(name) + amount);
    }
  }
  const fees = Object.fromEntries([...totals].map(([name, value]) => [name, textAmount(value)]));
  const known = { gross:textAmount(gross), knownCost:textAmount(cost), receiptsUsd:textAmount(received), fees };
  return pending ? { ...known, reason:pending } : { ...known, cost:textAmount(cost), net:textAmount(gross - cost + received) };
}

export function gmtradeScopeNote() {
  return tr(
    '取引純損益は約定損益から注文・清算・借入・支払資金調達の4費目を控除し、受領時のUSD換算も確認できた資金調達額を加えます。各約定時の支払トークンの最低オラクル価格でUSDに換算し、ビルダー料・スワップ・ネットワーク費用は含めません。ウォレットの最終損益とは異なります。',
    'Trade net P&L deducts order, liquidation, borrowing and paid funding fees at each paid token’s minimum oracle price for the fill and adds verified funding receipts valued at receipt time. Excludes builder, swap and network fees. Wallet P&L may differ.'
  );
}

export function gmtradeHoldReason(reason) {
  switch (reason) {
    case 'source': return tr('取引JSONはネットワークと未照合です。', 'Local transaction JSON has not been verified on-chain.');
    case 'payment': return tr('記録済み資金調達料の実支払額を確定できません。', 'The actual funding debit could not be verified from the finalized payment evidence.');
    case 'receipt_oracle': return tr('資金調達の受領額は確認できましたが、受領時点のオラクル価格を照合できません。','Funding receipt confirmed in tokens. Its USD price at receipt time is unavailable.');
    case 'claim': return tr('請求可能な資金調達額の受領を確認できません。', 'Receipt of claimable funding is unverified.');
    case 'market': return tr('市場のトークン構成を確認できません。', 'The market’s token pair is unverified.');
    case 'oracle': return tr('担保通貨またはオラクル価格を照合できません。', 'Collateral token or oracle prices could not be verified.');
    default: return tr('新規から決済までの明細を再取得してください。', 'Reload the history from entry to close.');
  }
}
