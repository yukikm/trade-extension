import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { compareBankReceipt } from '../extension/pool-quotes.js';
import { base58 } from '../extension/account-snapshot-gmtrade.js';
import { observeGmPool, gmBankPair } from '../extension/gm-pool-state.js';
const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo', store = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const clockKey = 'SysvarC1ock11111111111111111111111111111111', sysvar = 'Sysvar1111111111111111111111111111111111111';
const pool = 'BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW', slot = 1904200, at = Date.UTC(2026,1,6), U = 10n**20n;
const index = Buffer.alloc(32,2), collateral = Buffer.alloc(32,3);
const options = {pool,side:'long',collateral:'USDC',sizes:['100','200']};
function keyBytes(s) {
  const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
  let n = 0n;
  for (const ch of s) n = n*58n + BigInt(alphabet.indexOf(ch));
  return Buffer.from(n.toString(16).padStart(64,'0'),'hex');
}
function put(buf, offset, n) {
  buf.writeBigUInt64LE(n & ((1n<<64n)-1n),offset);
  buf.writeBigUInt64LE(n>>64n,offset+8);
}
function row(key,buf,owner=program) {
  return {key,account:{owner,executable:false,data:[buf.toString('base64'),'base64']}};
}
function typed(name,size) {
  const buf = Buffer.alloc(size);
  createHash('sha256').update('account:'+name).digest().copy(buf,0,0,8);
  return buf;
}
function example() {
  const market = typed('Market',9176), oracle = typed('Oracle',22896), clock = Buffer.alloc(40);
  market[10] = 1;
  keyBytes(pool).copy(market,88); index.copy(market,120); index.copy(market,152);
  collateral.copy(market,184); keyBytes(store).copy(market,216);
  for (const [i,v] of [[11,U/10n],[14,2n*U],[15,U/2000n],[16,U/1000n],[18,U/1000n],[19,U/100n],
    [43,U],[44,U],[59,5000n*U],[60,5000n*U]]) put(market,264+16*i,v);
  // Bias long by $10. Price impact for another $100 is -((110²-10²) * .001) = -$12.
  put(market,1960+3*64+32,10n*U);
  put(market,1960+32,5000n); put(market,1960+48,5000n);
  put(market,1960+7*64+32,100n);
  keyBytes(store).copy(oracle,16);
  oracle.writeBigInt64LE(BigInt(at/1000),80); oracle.writeBigInt64LE(BigInt(at/1000),88);
  oracle.writeBigUInt64LE(BigInt(slot),96); oracle.writeUInt32LE(2,22632);
  for (const [i,k] of [index,collateral].entries()) {
    const p=104+i*44; k.copy(oracle,p); oracle[p+32]=20; oracle[p+33]=2;
    oracle.writeUInt32LE(1,p+36); oracle.writeUInt32LE(1,p+40);
  }
  clock.writeBigUInt64LE(BigInt(slot)); clock.writeBigInt64LE(BigInt(at/1000),32);
  return {market,oracle,clock};
}
function bank({market,oracle,clock}) {
  return {kind:'gm-bank-v1',pool,at,slot,accounts:{
    market:row(base58(Buffer.alloc(32,4)),market),clock:row(clockKey,clock,sysvar),
    oracle:oracle && row(base58(Buffer.alloc(32,5)),oracle),vi:null}};
}

test('two GMTrade sizes use the same native OI, factors, oracle and fee pool independently', () => {
  const a = bank(example()), pair = gmBankPair(a,options);
  assert.equal(pair.longOpenUsd,'10'); assert.equal(pair.shortOpenUsd,'0');
  assert.deepEqual(pair.quotes.map(q=>[q.impactUsd,q.feeUsd,q.feeCollateralAtoms,q.quantityAtoms,q.reasons]),
    [['-12','1','1','88',[]],['-44','2','2','156',[]]]);
  assert.equal(pair.quotes[0].executionPricePerAtom,'1.13636363636363636363');
  assert.equal(pair.openInterestHeadroomUsd,'4990');
  assert.deepEqual(pair,gmBankPair(JSON.parse(JSON.stringify(a)),options));
  assert.throws(()=>gmBankPair(a,{...options,sizes:['100','100.0']}));
  assert.throws(()=>gmBankPair({...a,slot:slot+1},options));
});

test('missing or stale oracle and VI preserve only independently verifiable facts', () => {
  let data = example();
  data.oracle.writeBigInt64LE(BigInt(at/1000-2),80);
  let pair = gmBankPair(bank(data),options);
  assert.equal(pair.quotes[0].impactUsd,'-12');
  assert.equal(pair.quotes[0].executionPricePerAtom,null);
  assert.ok(pair.quotes[0].reasons.length); assert.equal(pair.oracleMin,null);
  data = example();
  index.copy(data.market,9176-224);
  pair = gmBankPair(bank(data),options);
  assert.equal(pair.quotes[0].impactUsd,null);
  assert.equal(pair.quotes[0].quantityAtoms,null);
  data = example(); put(data.market,1960+32,5n);
  pair = gmBankPair(bank(data),options);
  assert.equal(pair.quotes[0].executionPricePerAtom,null);
  assert.ok(pair.quotes[0].reasons.length);
  data = example(); put(data.market,264+14*16,U+1n);
  assert.equal(gmBankPair(bank(data),options).quotes[0].quantityAtoms,null);
});

test('refetches discovery results, clock and oracle together with a finalized read-only RPC', async () => {
  const a = bank(example()), calls=[];
  const early = { ...a.accounts.market,account:{...a.accounts.market.account,data:[Buffer.alloc(32).toString('base64'),'base64']} };
  const oracle = {...a.accounts.oracle,account:{...a.accounts.oracle.account,data:[Buffer.alloc(8).toString('base64'),'base64']}};
  const fetcher = async (_url,init) => {
    const q = JSON.parse(init.body); calls.push(q);
    const staged = q.method !== 'getMultipleAccounts', candidate = calls.length === 1 ? early : oracle;
    const result = {context:{slot: staged ? slot-1 : slot},value:staged ?
      [{pubkey:candidate.key,account:candidate.account}] : q.params[0].map(k=>Object.values(a.accounts).find(r=>r?.key===k).account)};
    return Response.json({jsonrpc:'2.0',id:q.id,result});
  };
  const observation=await observeGmPool({pool,fetcher,now:() => at+119_999});
  assert.deepEqual(calls.map(c=>c.method),['getProgramAccounts','getProgramAccounts','getMultipleAccounts']);
  assert.ok(calls.every(c=>c.params[1].commitment==='finalized'));
  for (const receivedAt of [at - 1, at + 120_000, at + 86_400_000]) {
    calls.length = 0;
    await assert.rejects(observeGmPool({pool,fetcher,now:() => receivedAt}), /2分|two minutes/);
  }
  assert.equal(gmBankPair(observation,options).quotes[1].impactUsd,'-44');
});

test('rebalance fees and positive impact caps follow trade direction and pool inventory', () => {
  let data = example();
  const sell = { ...options,side:'short',sizes:['5','8'] };
  let q = gmBankPair(bank(data),sell).quotes[0];
  assert.equal(q.impactUsd,'0.0375');
  assert.equal(q.feeUsd,'0.005');
  assert.equal(q.quantityAtoms,'5');
  put(data.market,264+11*16,U/10000n);
  q = gmBankPair(bank(data),sell).quotes[0];
  assert.equal(q.impactUsd,'0.0005');
  put(data.market,1960+7*64+32,0n);
  q = gmBankPair(bank(data),sell).quotes[0];
  assert.equal(q.impactUsd,'0');
  data = example();
  const vi = typed('VirtualInventory',344), viKey = Buffer.alloc(32,7);
  viKey.copy(data.market,9176-224); keyBytes(store).copy(vi,40); vi[11]=vi[12]=20;
  put(vi,72+32,90n*U);
  const frozen = bank(data); frozen.accounts.vi = row(base58(viKey),vi);
  q = gmBankPair(frozen,options).quotes[0];
  assert.equal(q.impactUsd,'-28');
  assert.equal(q.quantityAtoms,'72');
});

test('directly compares a raw GMTrade bank model with the selected local opening receipt field by field', () => {
  const state = gmBankPair(bank(example()),options), [quote] = state.quotes;
  const scope = {venue:'gmtrade',symbol:'SOL',pool,side:'long',collateral:'USDC'};
  const receipt = {account:'A',position:'P',event:'E'}, time = at + 1000;
  const event = {id:'E',time,slot:slot+1,market:pool,action:'新規',beforeUsd:'0',beforeAtoms:'0',afterUsd:quote.size,
    afterAtoms:'40',executionPerAtom:'2.5',impact:'-10',feeOracle:{token:'short'},fees:{order:{valueUsd:'0.82',atoms:'1'}}};
  const p = {native:true,...scope,historySource:'indexer',openedAt:time,account:'A',position:'P',market:pool,events:[event]};
  const {fields} = compareBankReceipt(scope,state,quote,receipt,[p]);
  assert.equal(fields.impact.delta,'2');
  assert.equal(fields.fee.estimated,quote.feeUsd);
  assert.equal(fields.fee.actual,'0.82');
  assert.equal(fields.price.actual,'2.5');
  assert.deepEqual(compareBankReceipt(scope,state,quote,receipt,[{...p,events:[{...event,executionPerAtom:null}]}]).fields.price,
    {estimated:quote.executionPricePerAtom,actual:null,delta:null});
  assert.equal(compareBankReceipt(scope,state,state.quotes[1],receipt,[p]).reason,'receipt_size');
  assert.equal(compareBankReceipt(scope,state,quote,receipt,[{...p,events:[{...event,slot:slot-1}]}]).reason,'chronology');
});
