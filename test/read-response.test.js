import assert from 'node:assert/strict';
import test from 'node:test';
import {loadBulkPositions,loadJupiterTrades,loadPacificaHistory,phoenixState,pacificaOrders} from '../extension/account.js';
import {gmtradePage} from '../extension/gmtrade.js';
import {publicJupiterRpc} from '../extension/jupiter-receipt.js';
import {captureJupiterBank} from '../extension/jupiter-pool-bank.js';
import {rpcFixture} from './jupiter-pool-fixture.js';
import {observeGmPool} from '../extension/gm-pool-state.js';
import {phoenixCandidates} from '../extension/phoenix-order-history.js';

const account='1'.repeat(32);
const pool='BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW';
const page={jsonrpc:'2.0', id:1, result:[]};
test('partial HTTP bodies are not proof of a complete or empty account, bank or order page',async t=>{
  for (const init of [{status:206},{headers:{'Content-Range':'items 0-1/3'}}]) {
    const response=data=>async()=>Response.json(data,init);
    await assert.rejects(loadBulkPositions(account,{fetcher:response([])}),e=>e.partialBulk);
    await assert.rejects(phoenixState(account,0,response({authority:account,traderPdaIndex:0,slot:1,slotIndex:1,
      snapshot:{version:1,subaccounts:[]}})));
    await assert.rejects(phoenixCandidates({subaccount:'PDA 0 / 0',account,symbol:'SOL'},response({hasMore:false,data:[]})));
    await assert.rejects(captureJupiterBank('SOL','short',async(...a)=>Response.json(await (await rpcFixture()(...a)).json(),init)),/bank_rpc/);
    await assert.rejects(observeGmPool({pool,fetcher:response(page)}),/RPC HTTP/);
    const mock=t.mock.method(globalThis,'fetch',response(page));
    await assert.rejects(publicJupiterRpc('getSignaturesForAddress',[account]));
    mock.mock.restore();
  }
});

test('mismatched RPC replies, errors and non-finalized signatures cannot establish empty history',async t=>{
  for(const data of [{...page,id:44},{...page,jsonrpc:'1.0'},{...page,error:{}},{result:[]}]) {
    const fetcher=async()=>Response.json(data);
    await assert.rejects(gmtradePage(account,{fetcher}));
    const mock=t.mock.method(globalThis,'fetch',fetcher);
    await assert.rejects(publicJupiterRpc('getSignaturesForAddress',[account]));
    mock.mock.restore();
  }
  await assert.rejects(gmtradePage(account,{fetcher:async()=>Response.json({...page,result:[
    {err:{},signature:'1'.repeat(64),confirmationStatus:'confirmed'}]})}));
});

test('contradictory Pacifica account scopes are rejected before accepting or staging records',async()=>{
  for(const change of [{account:'other'},{subaccount:1},{owner:'other'}]){
    const envelope={success:true,data:[],has_more:false,next_cursor:null,...change};
    await assert.rejects(pacificaOrders(account,async()=>Response.json(envelope)));
    for(const path of ['positions','trades/history','funding/history']){
      const fetcher=async url=>Response.json(url.pathname.endsWith('/'+path)?envelope:
        {success:true,data:[],has_more:false,next_cursor:null});
      await assert.rejects(loadPacificaHistory(account,{fetcher}));
    }
  }
});
test('Jupiter count cannot contradict explicit remaining pages or account',async()=>{
  for (const change of [{has_more:true},{nextCursor:'another'},{coverage:'partial'},{walletAddress:'other'}])
    await assert.rejects(loadJupiterTrades(account,{fetcher:async()=>Response.json({dataList:[],count:0,...change})}));
});
