// Run the manifest's real module entry in a Chromium ServiceWorker. Chrome API
// bindings and venue responses are synthetic; all traffic stays on loopback.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {extension} = require('./extension-browser.cjs');

function installBindings() {
  const account = '11111111111111111111111111111111';
  const url = 'https://www.phoenix.trade/SOL';
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let fixture, handler, reads, replyPort, release;
  self.chrome = {runtime:{id,onMessage:{addListener:fn=>{handler=fn;}}},action:{onClicked:{addListener(){}}},
    tabs:{get:async()=>({url}),query:async()=>[]},storage:{local:{get:async()=>({})}},
    scripting:{executeScript:async()=>[{documentId:'document',result:true}]}};
  self.fetch = async raw => {
    const target = new URL(raw);
    if (target.hostname !== 'perp-api.phoenix.trade') throw Error('Unexpected host');
    if (target.pathname.endsWith('/positions')) return Response.json({data:[],hasMore:false});
    if (target.pathname.endsWith('/exchange/markets')) {
      const decimals = fixture.decimals[Math.min(reads++,fixture.decimals.length-1)];
      return Response.json([{symbol:'SOL',marketStatus:'active',baseLotsDecimals:decimals}]);
    }
    if (target.pathname.endsWith('/state/'+account)) {
      const state = fixture;
      if (state.delay) {
        replyPort.postMessage({held:true});
        await new Promise(resolve=>{release=resolve;});
      }
      return Response.json({authority:account,traderPdaIndex:state.pda ?? 0,
      slot:state.slot,slotIndex:state.index,snapshot:{version:1,capabilities:{state:'active'},
        subaccounts:[{subaccountIndex:0,orders:[],splines:[],triggers:[],positions:[{symbol:'SOL',
          basePositionLots:state.lots,basePositionUnits:state.units,takeProfitTriggers:[],stopLossTriggers:[],
          conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[]}]}]}});
    }
    throw Error('Unexpected endpoint '+target.pathname);
  };
  self.addEventListener('message',event=>{
    if (event.data === 'release') {release();return;}
    fixture=event.data; reads=0; replyPort=event.ports[0];
    const sender={id,tab:{id:1},frameId:0,documentId:'document',url};
    const msg={type:'live-guard',path:'/SOL',account,lossThreshold:'1',cooldownMs:60000,timeZone:'UTC',
      pdaIndex:fixture.pda ?? 0,subaccount:0,...(fixture.previousPosition && {previousPosition:fixture.previousPosition})};
    event.waitUntil(new Promise(resolve=>handler(msg,sender,result=>{
      event.ports[0].postMessage({result,reads}); resolve();
    })));
  });
}

module.exports = async function checkWorker(browser) {
  const manifest = require(path.join(extension,'manifest.json'));
  assert.equal(manifest.background.type,'module');
  const server = http.createServer((req,res)=>{
    const url = req.url;
    if (url === '/') {res.setHeader('Content-Type','text/html');res.end('<title>Guard worker fixture</title>');return;}
    res.setHeader('Content-Type','application/javascript');
    if (url === '/fixture-worker.js') {
      res.end("import './fixture-bindings.js'; import './"+manifest.background.service_worker+"';");return;
    }
    if (url === '/fixture-bindings.js') {res.end('('+installBindings.toString()+')();');return;}
    if (!/^\/[a-z0-9-]+\.js$/.test(url) || !fs.existsSync(path.join(extension,url))) {res.writeHead(404);res.end();return;}
    fs.createReadStream(path.join(extension,url)).pipe(res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const page = await browser.newPage();
  try {
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.evaluate(async()=>{
      await navigator.serviceWorker.register('/fixture-worker.js',{type:'module'});
      const {active} = await navigator.serviceWorker.ready;
      window.releaseRead = ()=>active.postMessage('release');
      window.guardRead = fixture=>new Promise((resolve,reject)=>{
        const pair=new MessageChannel();
        const timer=setTimeout(()=>{pair.port1.close();reject(Error('Timed out getting the guard observation'));},20000);
        pair.port1.onmessage=e=>{
          if (e.data.held) {window.held=true;return;}
          clearTimeout(timer);pair.port1.close();resolve(e.data);
        };
        active.postMessage(fixture,[pair.port2]);
      });
    });
    const read = async (slot,index,lots,units,decimals=[0]) => {
      const {result,reads} = await page.evaluate(fixture=>guardRead(fixture),{slot,index,lots,units,decimals});
      assert.equal(result.ok,true,result.error);
      return {result,reads};
    };
    // A second market call would report a different precision. Holding and
    // accepted quantity must both use the one response for this observation.
    const first = await read(100,0,'2','2',[0,1]);
    assert.equal(first.reads,1);
    assert.equal(first.result.position,'2');
    assert.equal(first.result.orderLot.step,'1');
    assert.equal(first.result.positionVersion.slot,100);
    assert.ok(first.result.identityChannel);
    const {acceptedLotQuantity,evaluateOrder}=globalThis.PerpAtlasOrderDecision;
    const settle = (e,raw) => evaluateOrder({mode:'net',side:'sell',operation:'order',routeVerified:true,positionFresh:true,
      position:e.position,quantity:acceptedLotQuantity(raw,e.orderLot,'SOL',Date.now()),
      now:Date.now(),rules:[{status:'active',until:Date.now()+60000}]}).decision;
    assert.equal(settle(first.result,'2.9'),'pass');
    await read(101,1,'3','3');
    assert.equal((await read(100,0,'2','2')).result.position,null);
    assert.equal((await read(101,0,'2','2')).result.position,null);
    assert.equal((await read(101,1,'2','2')).result.position,null);
    assert.equal((await read(101,1,'3','3')).result.position,null);
    assert.equal((await read(102,null,'2','2')).result.position,null);
    const next = (await read(102,0,'3','3')).result;
    assert.equal(next.position,'3');
    assert.equal(settle(next,'3'),'pass');
    assert.equal(settle(next,'4'),'pause');
    await page.evaluate(()=>{window.earlier = guardRead({slot:103,index:0,lots:'2',units:'2',decimals:[0],delay:true});});
    await page.waitForFunction(()=>window.held);
    await read(104,0,'3','3');
    await page.evaluate(()=>releaseRead());
    const late = await page.evaluate(()=>earlier);
    assert.equal(late.result.position,null);
    const other = await page.evaluate(()=>guardRead({slot:1,index:0,lots:'2',units:'2',decimals:[0],pda:1}));
    assert.equal(other.result.position,'2');
    const resumed = await page.evaluate(()=>guardRead({slot:100,index:0,lots:'2',units:'2',decimals:[0],pda:2,
      previousPosition:{slot:104,slotIndex:0,position:'3',step:'1'}}));
    assert.equal(resumed.result.position,null);
    const afterResume = await page.evaluate(()=>guardRead({slot:101,index:0,lots:'2',units:'2',decimals:[0],pda:2}));
    assert.equal(afterResume.result.position,null);
  } finally {await page.close();server.close();}
};
