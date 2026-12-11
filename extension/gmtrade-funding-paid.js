import { PROGRAM, AUTHORITY, base58, base58Bytes } from './gmtrade-wire.js';
import { UNIT, textAmount } from './decimal.js';

const SHORTFALL = [228,69,165,46,81,203,154,29,247,151,12,203,116,59,165,140];
const uint = s => typeof s === 'string' && /^\d{1,39}$/.test(s) && BigInt(s) < 2n ** 128n;
export const needsPayment = e => uint(e?.fees?.funding?.atoms) && e.fees.funding.atoms !== '0' && !['新規','増玉'].includes(e.action) && e.fundingIncrease !== true;
const u128 = (v,i) => v.getBigUint64(i,true) + (v.getBigUint64(i+8,true) << 64n);

// The model can pay a decrease funding fee from collateral and secondary
// output, or collect less than the nominal fee. The companion event has no
// order or position key, so attach it only to a single direct Store execution.
export function observePayment(events, group, keys, message) {
  if (events.length !== 1 || !needsPayment(events[0])) return;
  const e = events[0], [index,trade] = e.instruction.split('.').map(Number);
  if (keys[message.instructions?.[index]?.programIdIndex] !== PROGRAM || group.instructions[trade].stackHeight !== 2) return;
  const records = [];
  for (const [i,ix] of group.instructions.entries()) {
    if (keys[ix.programIdIndex] !== PROGRAM || ix.accounts?.length !== 1 || keys[ix.accounts[0]] !== AUTHORITY) continue;
    const bytes = base58Bytes(ix.data,32000);
    if (!SHORTFALL.every((x,j) => bytes[j] === x)) continue;
    if (ix.stackHeight !== 2 || i >= trade || bytes.length !== 145) return;
    const v = new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
    if (v.getBigInt64(16,true) * 1000n !== BigInt(e.time) || v.getBigUint64(24,true) !== BigInt(e.slot) ||
        base58(bytes.slice(32,64)) !== e.store || base58(bytes.slice(64,96)) !== e.market ||
        bytes[144] !== Number(e.fees.funding.token === 'long') || String(u128(v,96)) !== e.fees.funding.atoms) return;
    records.push({instruction:index+'.'+i,collateral:String(u128(v,112)),secondary:String(u128(v,128))});
  }
  // Older Store deployments had the same TradeEvent layout and charged a
  // potentially smaller amount without emitting SHORTFALL. A finalized
  // instruction list alone does not identify which binary ran at this slot.
  if (records.length === 1)
    e.fundingPayment = {signature:e.signature,trade:e.instruction,...records[0]};
}

export function paidFunding(e) {
  const fee = e.fees?.funding, evidence = e.fundingPayment;
  if (!needsPayment(e)) return {legs:[fee],verified:true};
  if (!evidence || typeof evidence.signature !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(evidence.signature) ||
      (e.signature && e.signature !== evidence.signature) || !/^\d+\.\d+$/.test(evidence.trade) ||
      (e.instruction && e.instruction !== evidence.trade)) return {legs:[],verified:false};
  if (typeof evidence.instruction !== 'string' || !/^\d+\.\d+$/.test(evidence.instruction))
    return {legs:[],verified:false};
  const [top,ix] = evidence.instruction.split('.').map(Number), [tradeTop,tradeIx] = evidence.trade.split('.').map(Number);
  if (top !== tradeTop || !Number.isSafeInteger(ix) || ix < 0 || ix >= tradeIx ||
      !uint(evidence.collateral) || !uint(evidence.secondary) || !uint(fee.atoms) || BigInt(evidence.collateral) >= BigInt(fee.atoms))
    return {legs:[],verified:false};
  const other = fee.token === 'long' ? 'short' : 'long';
  return {verified:true, legs:[[fee.token,evidence.collateral],[other,evidence.secondary]].map(([token,atoms]) => {
    const quote = e.claimOracles?.[token];
    const valued = uint(quote?.min) && uint(quote.max) && BigInt(quote.min)>0n && BigInt(quote.min)<=BigInt(quote.max);
    return {token,atoms,valueUsd:atoms === '0' ? '0' : valued ? textAmount(BigInt(atoms)*BigInt(quote.min)*(UNIT/10n**20n)) : null};
  })};
}
