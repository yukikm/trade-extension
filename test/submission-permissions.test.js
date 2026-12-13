import test from 'node:test';
import assert from 'node:assert/strict';

test('Jupiter can request the submission RPC, while the indexer remains GMTrade-only', async t=>{
  const id = 'a'.repeat(32), grants = [];
  let handle;
  globalThis.chrome = {
    runtime:{id,onMessage:{addListener(fn){handle=fn;}}},
    permissions:{request:async options=>{grants.push(options.origins);return true;}},
    action:{onClicked:{addListener(){}}},tabs:{},
  };
  t.after(()=>{delete globalThis.chrome;});
  await import('../extension/background.js?test=submission-permissions');
  const request = (url,msg)=>new Promise(resolve=>{
    const sender = {id,tab:{id:1},frameId:0,documentId:'fixture',url};
    if (handle({...msg,path:new URL(url).pathname},sender,resolve)!==true) resolve(null);
  });
  const jup='https://jup.ag/perps/long/SOL', gm='https://gmtrade.xyz/trade/SOL-USD';
  const rpc={type:'live-account-permission'}, indexer={type:'live-guard-settings',operation:'grant-indexer'};
  assert.equal(await request(jup,indexer),null);
  assert.equal(await request('https://app.pacifica.fi/trade/SOL',rpc),null);
  assert.equal(await request('https://gmtrade.xyz/trade/DOGE-USD',indexer),null);
  assert.equal(await request('https://jup.ag/perps/long/USDC-DOGE',rpc),null);
  assert.equal(await request('https://jup.ag/perps/long/USDC-btc',rpc),null);
  assert.deepEqual(grants,[]);
  for (const url of [jup,gm]) assert.deepEqual(await request(url,rpc),{ok:true});
  assert.deepEqual(await request(gm,indexer),{ok:true});
  assert.deepEqual(grants,[['https://api.mainnet-beta.solana.com/*'],['https://api.mainnet-beta.solana.com/*'],
    ['https://gmx-solana-sqd.squids.live/*']]);
});
