import { partialResponse, rpcResult } from './read-response.js';
import { receiptTerms } from './order-intent.js';
import { matchesGmEstimate } from './gmtrade-match.js';
// gmsol-labs/gmx-solana 15bedeb: CreateOrderV2 accounts, CreateOrderParams,
// OrderCreated and OrderRemoved. Only finalized, read-only mainnet receipts.
import { base58, base58Bytes } from './solana-base58.js';
import { decodeGmtradeTransaction } from './gmtrade.js';
import { gmtradeReceiptEconomics } from './gmtrade-settlement.js';
import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';

export const gmRpc = 'https://api.mainnet-beta.solana.com';
const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const authority = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const store = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const usdc = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
// First is the USDC-USDC market token; second is the Store market PDA derived
// with ["market", store, token] by find_market_address in crates/sdk/src/pda.rs.
const pools = {
  SOL:['6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc','CJg17Dn4xgUyEW3gKSSyteNw7LhP1o9pzm9eLtvuNjkQ'],
  BTC:['Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8','4tM9cPqNpEYmstNdJMCc6rwdq42939w1SRFYoqMsqPQF'],
  ETH:['DAY6Qr1FKgJQFvjJAhFUZUWHzx8UbbbkRmt6G6AYswWG','6EnZdBzJsGznoh857PuhbrnrzWYGtZe6xMZiQjAPyFGT'],
};
const createTag = 'c89d03b603a4a2f0', createdTag = 'e001e53ffe3cbe9f';
const removalTag = 'e445a52e51cb9a1d549b798ef0eb9017';
const hex = bytes => Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
function check(ok) {
  if (!ok) throw Error(tr('送信取引の口座・市場・方向・注文または確定履歴を照合できません。',
    'The submission account, pool, side, order or finalized history could not be verified.'));
}
const validKey = s => typeof s === 'string' && /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(s) && base58Bytes(s,44).length===32;
export function gmSignature(value) {
  const match = typeof value === 'string' && /^(?:https:\/\/(?:solscan\.io|explorer\.solana\.com)\/tx\/)?([1-9A-HJ-NP-Za-km-z]{64,88})$/.exec(value);
  return match && base58Bytes(match[1],88).length === 64 ? match[1] : null;
}
export const gmPlan = p => p?.venue==='gmtrade' && p.dataMode==='live-order' && p.mode==='live' &&
  receiptTerms(p)?.purpose==='open-or-increase' && (p.capture ? p.id?.startsWith('native-') : !!p.orderIntent) && p.subaccount==null &&
  Object.hasOwn(pools,p.symbol) && ['long','short'].includes(p.side) && (p.inputUnit===p.symbol || (!p.capture && p.inputUnit==='USD')) && validKey(p.account);

// The picker belongs to the original capture. Even an unlinked manual choice
// invalidates it. The user can still start a new check from Saved plans.
export const gmPickerEligible = (plan, account) => gmPlan(plan) && !!plan.capture && plan.account === account &&
  !plan.entryReference && !plan.gmSubmission && plan.gmSubmissionRevision == null;

function transaction(tx,sig) {
  const message=tx?.transaction?.message, loaded=tx?.meta?.loadedAddresses;
  check((tx?.version==null || tx.version===0 || tx.version==='legacy') && Date.now()>=tx.blockTime*1000 &&
    Number.isSafeInteger(tx.blockTime) && tx.blockTime>0 && Number.isSafeInteger(tx.slot) && tx.slot>0 &&
    tx.transaction.signatures[0]===sig && tx.meta && Object.hasOwn(tx.meta,'err') &&
    Array.isArray(message?.accountKeys) && Array.isArray(message.instructions) &&
    (!message.addressTableLookups?.length || Array.isArray(loaded?.writable) && Array.isArray(loaded?.readonly)));
  const keys=[...message.accountKeys,...(loaded?.writable??[]),...(loaded?.readonly??[])];
  check(keys.every(validKey) && new Set(keys).size===keys.length);
  return {tx,message,keys,time:tx.blockTime*1000,slot:tx.slot};
}

function submission(plan,sig,tx) {
  const {message,keys,time,slot}=transaction(tx,sig);
  const signers=message.header?.numRequiredSignatures;
  check(Number.isSafeInteger(signers) && signers>0 && tx.transaction.signatures.length===signers && keys.slice(0,signers).includes(plan.account));
  check(time>=plan.time && time-plan.time<=15*60000);
  const instructions=message.instructions.flatMap((ix,index)=>{
    if (keys[ix.programIdIndex]!==program) return [];
    const bytes=base58Bytes(ix.data,32000);
    return hex(bytes.slice(0,8))===createTag ? [{index,bytes,accounts:ix.accounts?.map(i=>keys[i])}] : [];
  });
  check(instructions.length===1 && message.instructions.filter(ix=>keys[ix.programIdIndex]===program).length===1);
  const {index,bytes,accounts}=instructions[0], view=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
  // Borsh offsets after tag/nonce; no decrease swap type, no collateral swap.
  const expectedKind = {market:3, limit:6}[receiptTerms(plan).orderType];
  check(bytes.length>=82 && expectedKind===bytes[40] && bytes[41]===0 && bytes[50]===0 &&
    bytes[75]===Number(plan.side==='long') && accounts?.[0]===plan.account && accounts[1]===plan.account &&
    accounts[2]===store && accounts[3]===pools[plan.symbol][1] && accounts[5]!==program && accounts[6]!==program &&
    accounts[7]===usdc && accounts[8]===usdc);
  const requested=view.getBigUint64(59,true)+(view.getBigUint64(67,true)<<64n);
  check(requested>0n);
  if (plan.inputUnit==='USD') check(decimal(receiptTerms(plan).rawQuantity) === requested * 10n**10n);
  check(validKey(accounts[5]) && validKey(accounts[6]) && accounts[5]!==accounts[6]);
  const receipt={submit:sig,store,order:accounts[5],position:accounts[6],owner:plan.account,pool:pools[plan.symbol][0],side:plan.side,
    requested:textAmount(requested,20),time,slot,kind:bytes[40],filled:null,remaining:null,fills:[],status:'accepted'};
  if(tx.meta.err!==null) {
    check(tx.meta.err?.InstructionError?.[0]===index);
    return {...receipt,status:'rejected',filled:'0',remaining:receipt.requested};
  }
  // Attribute the emitted Anchor log to this top-level Store invocation.
  const stack=[];let found=0;
  for(const line of tx.meta.logMessages??[]) {
    const enter=/^Program (\w+) invoke \[(\d+)\]$/.exec(line);
    if (enter) { check(Number(enter[2])===stack.length+1); stack.push(enter[1]); continue; }
    const exit=/^Program (\w+) success$/.exec(line);
    if (exit) { check(stack.pop()===exit[1]); continue; }
    if (stack.length!==1 || stack[0]!==program || !line.startsWith('Program data: ')) continue;
    const encoded=line.slice(14);
    if (encoded.length>1024) continue;
    const data=Uint8Array.from(atob(encoded),c=>c.charCodeAt(0));
    if(hex(data.slice(0,8))!==createdTag) continue;
    check(data.length===113 && new DataView(data.buffer).getBigInt64(8,true)*1000n===BigInt(time) &&
      base58(data.slice(16,48))===store && base58(data.slice(48,80))===receipt.order &&
      data[80]===1 && base58(data.slice(81,113))===receipt.position);
    found++;
  }
  check(!stack.length && found===1);
  return receipt;
}

export async function publicGmRpc(method,params,signal) {
  const timeout=AbortSignal.timeout(10000);
  const response=await fetch(gmRpc,{method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',
    redirect:'error',cache:'no-store',referrerPolicy:'no-referrer',signal:signal?AbortSignal.any([timeout,signal]):timeout,
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  check(response.ok && !partialResponse(response));
  const json=await response.json();check(rpcResult(json,1));return json.result;
}

export async function gmSubmission(plan,input,rpc=publicGmRpc) {
  const result = await readSubmission(plan,input,rpc);
  check(result);
  if (!matchesGmEstimate(plan,result)) throw Error(tr(
    '計画の数量や指値を確定明細と照合できません。注文の紐付けを保留します。',
    'The finalized history cannot confirm this plan’s quantity or limit. Linking is withheld.'));
  return result;
}

async function readSubmission(plan,input,rpc) {
  const sig=gmSignature(input);check(gmPlan(plan) && sig);
  const get=s=>rpc('getTransaction',[s,{encoding:'json',maxSupportedTransactionVersion:0,commitment:'finalized'}]);
  const receipt=submission(plan,sig,await get(sig));
  if(receipt.status==='rejected') return receipt;
  const history=()=>rpc('getSignaturesForAddress',[receipt.order,{limit:32,commitment:'finalized'}]);
  try {
    const rows=await history();
    check(Array.isArray(rows) && rows.length<=32 && new Set(rows.map(r=>r.signature)).size===rows.length);
    const begin=rows.findIndex(r=>r.signature===sig);
    check(begin===rows.length-1 && begin>=0 && rows[begin].slot===receipt.slot);
    const fills=[], ids=new Set();let terminal=null, priorSlot=-1, priorTime=receipt.time;
    for(const row of rows.slice(0,begin+1).reverse()) {
      check(gmSignature(row.signature)===row.signature && row.confirmationStatus==='finalized' && row.slot>priorSlot);
      priorSlot=row.slot;
      if(row.err!==null) continue;
      const tx=await get(row.signature),{keys,slot,time}=transaction(tx,row.signature);
      check(slot===row.slot && tx.meta.err===null && Array.isArray(tx.meta.innerInstructions));
      // Contradictory timestamps invalidate the association, even for a
      // market order whose USD submission could otherwise stand alone.
      if (time<priorTime || (row.signature===sig && time!==receipt.time)) return null;
      priorTime=time;
      const previousFillCount=fills.length, previousTerminal=terminal;
      const decoded=decodeGmtradeTransaction(tx);
      for(const e of decoded.events.filter(e=>e.order===receipt.order)) {
        check(!terminal && e.time>=receipt.time && e.time===tx.blockTime*1000 && e.user===receipt.owner && e.store===store && e.market===receipt.pool && e.position===receipt.position &&
          e.side===receipt.side && ['新規','増玉'].includes(e.action) && !ids.has(e.tradeId));
        const amount=decimal(e.afterUsd)-decimal(e.beforeUsd);check(amount>0n);
        ids.add(e.tradeId);
        fills.push({economics:gmtradeReceiptEconomics(e),tradeId:e.tradeId,previousId:e.previousId,amount:textAmount(amount),before:e.beforeUsd,after:e.afterUsd,atoms:e.deltaAtoms,beforeAtoms:e.beforeAtoms,afterAtoms:e.afterAtoms,price:e.executionPerAtom,time:e.time,slot,signature:row.signature,instruction:e.instruction});
      }
      for(const group of tx.meta.innerInstructions) for(const [at,ix] of group.instructions.entries()) {
        if(keys[ix.programIdIndex]!==program || ix.accounts?.length!==1 || keys[ix.accounts[0]]!==authority) continue;
        const bytes=base58Bytes(ix.data,32000);
        if(hex(bytes.slice(0,16))!==removalTag || base58(bytes.slice(72,104))!==receipt.order) continue;
        const v=new DataView(bytes.buffer,bytes.byteOffset,bytes.byteLength);
        check(!terminal && bytes.length>=174 && v.getBigInt64(24,true)*1000n===BigInt(tx.blockTime*1000) && tx.blockTime*1000>=receipt.time && v.getBigUint64(32,true)===BigInt(slot) && base58(bytes.slice(40,72))===store &&
          bytes[104]===receipt.kind && base58(bytes.slice(105,137))===receipt.pool && base58(bytes.slice(137,169))===receipt.owner &&
          [1,2].includes(bytes[169]) && v.getUint32(170,true)===bytes.length-174);
        // A fill cannot follow terminal removal in its enclosing transaction.
        for(const fill of fills.filter(f=>f.signature===row.signature)) {
          const [outer,inner]=fill.instruction.split('.').map(Number);check(outer<group.index || outer===group.index && inner<at);
        }
        terminal={state:bytes[169],signature:row.signature,instruction:group.index+'.'+at,slot,time};
      }
      // An unrecognized order update may change its requested size.
      check(row.signature===sig || previousFillCount!==fills.length || previousTerminal!==terminal);
    }
    const head=await history();check(head[0]?.signature===rows[0].signature);
    const filled=fills.reduce((n,f)=>n+decimal(f.amount),0n), total=decimal(receipt.requested);
    check(filled<=total && (!terminal || (terminal.state===1 ? filled===total : filled<total)));
    return {...receipt,fills,filled:textAmount(filled),remaining:textAmount(total-filled),terminal,
      status:terminal?.state===2 ? filled?'partialCanceled':'canceled' : filled===total?'filled':filled?'partial':'accepted'};
  } catch { return {...receipt,incomplete:true}; }
}
