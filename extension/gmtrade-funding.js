import { needsPayment, paidFunding } from './gmtrade-funding-paid.js';
import { PROGRAM, AUTHORITY, base58, base58Bytes, validKey } from './gmtrade-wire.js';
import { GMTRADE_POOLS, collateralTokens } from './gmtrade-pools.js';
import { UNIT, textAmount } from './decimal.js';

const TOKEN = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const CLOSE = [213,217,98,100,225,205,76,184];
const REMOVED = [228,69,165,46,81,203,154,29,84,155,121,142,240,235,144,23];
const roles = ['long', 'short'];
const claimKey = role => role === 'long' ? 'claimLong' : 'claimShort';
const unsigned = (v, bits) => typeof v === 'string' && /^\d{1,39}$/.test(v) && BigInt(v) < 2n ** BigInt(bits);
const claim = (e, role) => e.fees?.[claimKey(role)]?.atoms;
export const hasFundingClaim = e => roles.some(role => unsigned(claim(e, role), 128) && BigInt(claim(e, role)) > 0n);
const tag = (bytes, prefix) => prefix.every((v, i) => bytes[i] === v);
const view = bytes => new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
const timeValid = t => Number.isSafeInteger(t) && t >= 0 && t <= 8.64e15;
const sigValid = s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(s) && base58Bytes(s,88).length === 64;
const locValid = v => Number.isSafeInteger(v) && v >= 0;

export function tokenFor(e, role) {
  const pair = GMTRADE_POOLS.get(e.market)?.match(/\[([A-Z]+)-([A-Z]+)\]$/);
  const symbol = pair?.[role === 'long' ? 1 : 2];
  return collateralTokens[symbol];
}

function isolatedOutput(e, role, token) {
  const out = e.transferOut, other = role === 'long' ? 'short' : 'long';
  return out?.executed === 255 && out[role] === claim(e,role) &&
    (out.final === '0' || (validKey(out.finalMint) && out.finalMint !== token.mint)) &&
    out.secondary === '0' && (tokenFor(e,other)?.mint !== token.mint || out[other] === '0');
}

// Recheck the lifecycle join and chronology when a journal is reopened. The
// optional quote belongs to the execution only if the payout shares its bank
// and clock timestamp within that same transaction. A delayed payout still has a known token amount.
export function fundingReceipt(e, role) {
  const r = e.fundingReceipts?.[role], token = tokenFor(e, role);
  if (!r || !token || !unsigned(r.atoms,64) || r.atoms === '0' || r.atoms !== claim(e,role) ||
      !isolatedOutput(e,role,token) ||
      r.mint !== token.mint || r.decimals !== token.decimals || r.market !== e.market || r.order !== e.order ||
      r.store !== e.store || r.owner !== e.user || !validKey(r.escrow) || !validKey(r.destination) ||
      !sigValid(r.execution) || (e.signature && e.signature !== r.execution) || !sigValid(r.signature) ||
      ![r.slot,r.group,r.transfer,r.removed,r.deposit,r.executionGroup,r.trade].every(locValid) ||
      r.transfer >= r.removed || r.deposit >= r.trade || r.slot < e.slot || !timeValid(r.time) || r.time < e.time ||
      (e.instruction && e.instruction !== r.executionGroup + '.' + r.trade)) return null;
  if (r.signature === r.execution) {
    if (r.slot !== e.slot || r.time !== e.time || r.group <= r.executionGroup) return null;
  } else if (r.slot === e.slot && (!locValid(r.executionTxIndex) || !locValid(r.closeTxIndex) ||
      r.executionTxIndex >= r.closeTxIndex || r.time !== e.time)) return null;
  const quote = e.claimOracles?.[role];
  const valued = r.signature === r.execution && r.time === e.time && unsigned(quote?.min,128) && unsigned(quote.max,128) &&
    BigInt(quote.min) > 0n && BigInt(quote.min) <= BigInt(quote.max);
  return { ...r, usd: valued ? textAmount(BigInt(r.atoms) * BigInt(quote.min) * (UNIT / 10n ** 20n)) : null,
    oracleMin: valued ? quote.min : null, id: r.signature + '/' + r.group + '.' + r.transfer };
}

function accounts(tx) {
  const loaded = tx.meta.loadedAddresses;
  return [...tx.transaction.message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
}

function removal(ix, keys, event, slot) {
  if (ix.stackHeight !== 2 || keys[ix.programIdIndex] !== PROGRAM || ix.accounts?.length !== 1 ||
      keys[ix.accounts[0]] !== AUTHORITY) return null;
  const bytes = base58Bytes(ix.data,32000);
  if (!tag(bytes,REMOVED) || bytes.length < 174) return null;
  const increase = ['新規','増玉'].includes(event.action);
  const reduction = ['部分決済','最終決済'].includes(event.action);
  const kind = bytes[104];
  if (!(increase ? [3,6] : reduction ? [0,1,4,7,8] : [0,1,3,4,6,7,8]).includes(kind)) return null;
  const d = view(bytes);
  if (d.getBigUint64(32,true) !== BigInt(slot) || base58(bytes.slice(40,72)) !== event.store ||
      base58(bytes.slice(72,104)) !== event.order || base58(bytes.slice(105,137)) !== event.market ||
      base58(bytes.slice(137,169)) !== event.user || bytes[169] !== 1 ||
      d.getUint32(170,true) !== bytes.length - 174 || bytes.length > 206) return null;
  const time = Number(d.getBigInt64(24,true)) * 1000;
  return timeValid(time) ? time : null;
}

function transfers(group, keys, token, matches) {
  const result = [];
  for (const [index, ix] of group.instructions.entries()) {
    if (ix.stackHeight !== 2 || keys[ix.programIdIndex] !== TOKEN || ix.accounts?.length !== 4) continue;
    const [from,mint,to,signer] = ix.accounts.map(i => keys[i]);
    if (mint !== token.mint || !matches(from,to,signer)) continue;
    const data = base58Bytes(ix.data,128);
    if (data.length === 10 && data[0] === 12 && data[9] === token.decimals)
      result.push({index, atoms:String(view(data).getBigUint64(1,true))});
  }
  return result;
}

function legReceipt(e, role, exec, close) {
  const token = tokenFor(e,role);
  if (!token || !isolatedOutput(e,role,token) || claim(e,role) === '0') return null;
  const n = role === 'long' ? 11 : 12, a = close.accounts;
  const escrow = a[n+4], destination = a[n+8];
  if (a[n] !== token.mint || !validKey(escrow) || !validKey(destination) ||
      [escrow,destination].includes(PROGRAM) || escrow === destination) return null;

  // One Store-signed deposit before TradeEvent and one order-signed payout
  // before OrderRemoved. A same-mint wallet transfer alone proves neither.
  const deposit = transfers(exec.group, exec.keys, token, (_,to,signer) => to === escrow && signer === e.store);
  const payout = transfers(close.group, close.keys, token, (from,to,signer) => from === escrow && to === destination && signer === e.order);
  if (deposit.length !== 1 || payout.length !== 1 || deposit[0].atoms !== claim(e,role) ||
      payout[0].atoms !== claim(e,role) || deposit[0].index >= exec.trade || payout[0].index >= close.removed) return null;
  const balance = (close.tx.meta.postTokenBalances ?? []).filter(row =>
    close.keys[row.accountIndex] === destination && row.owner === e.user && row.mint === token.mint &&
    row.uiTokenAmount?.decimals === token.decimals);
  if (balance.length !== 1) return null;
  return { atoms:claim(e,role), mint:token.mint, decimals:token.decimals, owner:e.user, store:e.store,
    order:e.order, market:e.market, escrow, destination, execution:e.signature, executionGroup:exec.group.index,
    deposit:deposit[0].index, trade:exec.trade, signature:close.tx.transaction.signatures[0], slot:close.tx.slot,
    time:close.time, group:close.group.index, transfer:payout[0].index, removed:close.removed };
}

async function inspectOrder(target, rpc, decode, same) {
  // Read the whole short-lived order account history. Truncation, ambiguous
  // reuse or a pruned transaction leaves a claim pending.
  const list = await rpc('getSignaturesForAddress',[target.order,{commitment:'finalized',limit:16}]);
  if (!Array.isArray(list) || list.length >= 16 || new Set(list.map(row => row.signature)).size !== list.length) return target;
  const executions = [], closes = [];
  for (const row of list) {
    if ((Object.hasOwn(row,'confirmationStatus') && row.confirmationStatus !== 'finalized') ||
        !Object.hasOwn(row,'err') || !sigValid(row.signature) || !locValid(row.slot)) return target;
    if (row.err !== null || row.slot < target.slot) continue;
    const tx = await rpc('getTransaction',[row.signature,{encoding:'json',commitment:'finalized',maxSupportedTransactionVersion:0}]);
    if (!tx || tx.transaction?.signatures?.[0] !== row.signature || tx.slot !== row.slot || tx.meta?.err !== null) return target;
    const {events} = decode(tx), keys = accounts(tx), instructions = tx.transaction.message.instructions;
    for (const event of events.filter(e => e.order === target.order)) {
      if (!same(event,target) || (target.signature && (target.signature !== event.signature || target.instruction !== event.instruction))) return target;
      const [index,trade] = event.instruction.split('.').map(Number);
      const group = tx.meta.innerInstructions.find(g => g.index === index);
      if (events.filter(e => Number(e.instruction.split('.')[0]) === index).length !== 1 ||
          keys[instructions?.[index]?.programIdIndex] !== PROGRAM || group.instructions[trade].stackHeight !== 2) return target;
      executions.push({event,keys,group,trade});
    }
    for (const group of tx.meta.innerInstructions) {
      const outer = instructions?.[group.index];
      if (!outer || keys[outer.programIdIndex] !== PROGRAM || !tag(base58Bytes(outer.data,32000),CLOSE)) continue;
      const accounts = outer.accounts.map(i => keys[i]);
      if (accounts[1] !== target.store || accounts[3] !== target.user || accounts[4] !== target.user ||
          accounts[8] !== target.order || accounts[22] !== TOKEN) continue;
      group.instructions.forEach((ix,removed) => {
        const time = removal(ix,keys,target,tx.slot);
        if (time !== null) closes.push({tx,keys,accounts,group,removed,time});
      });
    }
  }
  if (executions.length !== 1) return target;
  const exec = executions[0], e = exec.event;
  if (e.fundingPayment) target = {...target,fundingPayment:e.fundingPayment,claimOracles:e.claimOracles};
  if (!hasFundingClaim(target) || closes.length !== 1) return target;
  const close = closes[0];
  let order = {};
  if (close.tx.slot === e.slot && close.tx.transaction.signatures[0] !== e.signature) {
    const block = await rpc('getBlock',[e.slot,{commitment:'finalized',transactionDetails:'signatures',rewards:false,maxSupportedTransactionVersion:0}]);
    if (!Array.isArray(block?.signatures)) return target;
    order = {executionTxIndex:block.signatures.indexOf(e.signature), closeTxIndex:block.signatures.indexOf(close.tx.transaction.signatures[0])};
  }
  const result = {...target,transferOut:e.transferOut,claimOracles:e.claimOracles,fundingReceipts:{...target.fundingReceipts}};
  for (const role of roles) {
    const r = legReceipt(e,role,exec,close);
    if (!r) continue;
    result.fundingReceipts[role] = {...r,...order};
    if (!fundingReceipt(result,role)) delete result.fundingReceipts[role];
  }
  return Object.keys(result.fundingReceipts).length ? result : target;
}

export async function verifyFunding(events, rpc, decode, same, signal) {
  const checked = [];
  for (const e of events) {
    signal?.throwIfAborted();
    if ((!hasFundingClaim(e) || (e.transferOut && e.transferOut.executed !== 255)) &&
        (!needsPayment(e) || e.signature || paidFunding(e).verified)) { checked.push(e); continue; }
    try { checked.push(await inspectOrder(e,rpc,decode,same)); }
    catch { signal?.throwIfAborted(); checked.push(e); }
  }
  return checked;
}
