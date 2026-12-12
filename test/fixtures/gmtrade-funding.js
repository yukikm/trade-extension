import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fixture from '../../scripts/gmtrade-rpc-fixture.cjs';
import { base58Bytes, base58, PROGRAM, AUTHORITY } from '../../extension/gmtrade-wire.js';
import { decodeGmtradeTransaction } from '../../extension/gmtrade.js';

const token = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const mint = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const key = i => base58(Buffer.alloc(32,i));
const signature = i => base58(Buffer.alloc(64,i));
const disc = name => createHash('sha256').update(name).digest().subarray(0,8);
const rpcId = tx => tx.transaction.signatures[0];

export function capture({later=0, separate=false, change=()=>{}, orderReversed=false} = {}) {
  const identity = {ownerByte:33,positionByte:34};
  const entry = fixture.tx(1,0,2,100,0n,identity), partial = fixture.tx(2,2,1,104,4n * fixture.unit,identity),
    exit = fixture.tx(3,1,0,102,2n * fixture.unit,identity);
  const event = decodeGmtradeTransaction(partial).events[0];
  const keys = [PROGRAM,AUTHORITY,event.store,event.order,event.user,token,mint,key(40),key(41),key(42),key(43)];
  const [program,auth,store,order,user,spl,coin,escrow,ata,vault] = keys.map((_,i) => i);
  const wire = Buffer.from(base58Bytes(partial.meta.innerInstructions[0].instructions[0].data,32000));
  const body = wire.subarray(16);
  body[800] = 255;
  body.writeBigUInt64LE(7n,832);
  body.writeBigUInt64LE(7n,1184);
  const checked = Buffer.alloc(10);
  checked[0] = 12; checked.writeBigUInt64LE(7n,1); checked[9] = 6;
  const ix = (programIdIndex,accounts,data) => ({programIdIndex,accounts,data:base58(data),stackHeight:2});
  const deposit = ix(spl,[vault,coin,escrow,store],checked);
  const cpi = ix(program,[auth],wire);
  const payout = ix(spl,[escrow,coin,ata,order],checked);
  const accts = Array(30).fill(program);
  accts[1] = store; accts[3] = accts[4] = user; accts[8] = order;
  accts[11] = accts[12] = coin; accts[15] = accts[16] = escrow;
  accts[19] = accts[20] = ata; accts[22] = spl;
  const closeIx = ix(program,accts,Buffer.concat([disc('global:close_order_v2'),Buffer.alloc(4)]));
  const removedData = Buffer.alloc(174);
  Buffer.from('e445a52e51cb9a1d','hex').copy(removedData);
  disc('event:OrderRemoved').copy(removedData,8);
  removedData.writeBigInt64LE(BigInt(event.time/1000 + later),24);
  removedData.writeBigUInt64LE(BigInt(partial.slot + later),32);
  for (const [offset,key] of [[40,event.store],[72,event.order],[105,event.market],[137,event.user]])
    Buffer.from(base58Bytes(key,44)).copy(removedData,offset);
  removedData[104] = 4; removedData[169] = 1;
  const removed = ix(program,[auth],removedData);
  const execGroup = {index:0,instructions:[deposit,cpi]}, closeGroup = {index:1,instructions:[payout,removed]};
  const row = {accountIndex:ata,owner:event.user,mint,uiTokenAmount:{amount:'27',decimals:6}};
  partial.transaction.message = {accountKeys:keys,instructions:[ix(program,[],Buffer.of(1))]};
  partial.meta.innerInstructions = [execGroup];
  const payment = separate || later ? {slot:partial.slot + later,version:0,transaction:{signatures:[signature(7)],message:{
    accountKeys:keys,instructions:[closeIx]}},meta:{err:null,innerInstructions:[{...closeGroup,index:0}],postTokenBalances:[row]}} : partial;
  if (payment === partial) {
    partial.transaction.message.instructions.push(closeIx);
    partial.meta.innerInstructions.push(closeGroup);
    partial.meta.postTokenBalances = [row];
  }
  change({execGroup,closeGroup,partial,payment,keys,wire,payout,removed,cpi,accts,row,body,deposit,checked,program,user,spl,escrow,ata});
  const txs = [...new Set([entry,partial,exit,payment])];
  const rpc = async (method,[address,opts]) => {
    assert.equal(opts.commitment,'finalized');
    if (method === 'getBlock') return {signatures:orderReversed ? [rpcId(payment),rpcId(partial)] : [rpcId(partial),rpcId(payment)]};
    if (method === 'getTransaction') return txs.find(tx => rpcId(tx) === address);
    assert.equal(method,'getSignaturesForAddress');
    const matches = address === event.position ? [exit,partial,entry] : [...new Set([payment,partial])];
    return matches.map(tx => ({signature:rpcId(tx),err:null,slot:tx.slot}));
  };
  const indexed = [entry,partial,exit].map(tx => {
    const e = decodeGmtradeTransaction(tx).events[0];
    return {...fixture.indexedEvents(1)[0],id:String(tx.slot).padStart(12,'0')+'-Abcde-000001-000000-000001',
      user:e.user,marketToken:e.market,position:e.position,store:e.store,order:e.order,
      slot:String(tx.slot),ts:new Date(e.time).toISOString(),flags:e.action==='新規'?'5':'1',tradeId:e.tradeId,
      beforeTradeId:e.previousId,afterTradeId:e.tradeId,beforeSizeInTokens:e.beforeAtoms,afterSizeInTokens:e.afterAtoms,
      beforeSizeInUsd:String(BigInt(e.beforeUsd)*fixture.unit),afterSizeInUsd:String(BigInt(e.afterUsd)*fixture.unit),
      executionPrice:String(BigInt(e.executionUsd) * 10n**11n),pnlPnl:String(BigInt(e.pnl)*fixture.unit),
      pricesLongMin:'0',pricesLongMax:'0',feesClaimableFundingFeeShortTokenAmount:e.fees.claimShort.atoms,feesFundingFeeAmount:e.fees.funding.atoms,
      pricesLongMin:e.claimOracles?.long?.min ?? '0',pricesLongMax:e.claimOracles?.long?.max ?? '0'};
  });
  const fetcher = async (_url,init) => {
    const body = JSON.parse(init.body);
    return Response.json(body.query ? {data:{tradeEvents:indexed.toReversed()}} : {jsonrpc:"2.0",id:body.id,result:await rpc(body.method,body.params)});
  };
  return {fetcher,event,entry,partial,exit,indexed,txs};
}

export function paymentFixture(shortfall) {
  return capture({change({body,wire,cpi,execGroup}) {
    body.writeBigUInt64LE(20n,1152); // nominal collateral funding fee
    body.writeBigUInt64LE(10n**14n,912);
    body.writeBigUInt64LE(10n**14n,928);
    cpi.data = base58(wire);
    if (!shortfall) return;
    const data = Buffer.alloc(145);
    Buffer.from('e445a52e51cb9a1d','hex').copy(data);
    disc('event:InsufficientFundingFeePayment').copy(data,8);
    body.copy(data,16,240,256);
    body.copy(data,32,48,112);
    data.writeBigUInt64LE(20n,96);
    data.writeBigUInt64LE(11n,112);
    data.writeBigUInt64LE(2n,128);
    execGroup.instructions.unshift({...cpi,data:base58(data)});
  }});
}
