// Run the manifest's real module entry in a Chromium ServiceWorker. Chrome API
// bindings and venue responses are synthetic; all traffic stays on loopback.
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const {once} = require('node:events');
const {extension,pauseUntil} = require('./extension-browser.cjs');

function installBindings() {
  const account = '11111111111111111111111111111111';
  const url = 'https://www.phoenix.trade/SOL';
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  let fixture, handler, reads, replyPort, release;
  const wallClock = Date.now;
  Date.now = () => fixture?.now ?? wallClock();
  const pendingNotices = new Map(), connectors = [];
  // Emulate Chrome's session area with per-profile bytes that survive stopping
  // this actual service worker. The profile is discarded when the browser closes.
  const session = {
    async get(key) {
      const cache = await caches.open('guard-session');
      const response = await cache.match('/session/' + encodeURIComponent(key));
      return response ? {[key]:await response.json()} : {};
    },
    async set(values) {
      const cache = await caches.open('guard-session');
      for (const [key,value] of Object.entries(values)) await cache.put('/session/' + encodeURIComponent(key), Response.json(value));
    },
    async remove(key) {
      const cache = await caches.open('guard-session');
      await cache.delete('/session/' + encodeURIComponent(key));
    },
  };
  self.chrome = {runtime:{id,onConnect:{addListener:fn=>connectors.push(fn)},onMessage:{addListener:fn=>{handler=fn;}}},action:{onClicked:{addListener(){}}},
    tabs:{get:async()=>({url:fixture?.url ?? url}),query:async()=>fixture?.tabs ?? [],
      sendMessage:(tab,notice)=>new Promise(resolve=>{
        const serial = crypto.randomUUID();
        pendingNotices.set(serial,resolve);
        replyPort.postMessage({tab,notice,serial});
      })},storage:{local:{get:async()=>({})},session},
    scripting:{executeScript:async()=>[{documentId:'document',result:true}]}};
  self.fetch = async raw => {
    const target = new URL(raw);
    if (target.hostname !== 'perp-api.phoenix.trade') throw Error('Unexpected host');
    if (target.pathname.endsWith('/positions')) return Response.json({data:fixture.summary ? [fixture.summary]:[],hasMore:false});
    if (target.pathname.endsWith('/trades')) return Response.json({data:fixture.fills ?? [],hasMore:false});
    if (target.pathname.endsWith('/exchange/markets')) {
      const decimals = fixture.decimals[Math.min(reads++,fixture.decimals.length-1)];
      return Response.json(['SOL','BTC'].map(symbol=>({symbol,marketStatus:'active',baseLotsDecimals:decimals})));
    }
    if (target.pathname.endsWith('/state/'+(fixture.account ?? account))) {
      const state = fixture;
      if (state.delay) {
        replyPort.postMessage({held:true});
        await new Promise(resolve=>{release=resolve;});
      }
      return Response.json({authority:state.account ?? account,traderPdaIndex:state.pda ?? 0,
      slot:state.slot,slotIndex:state.index,snapshot:{version:1,capabilities:{state:'active'},
        subaccounts:[{subaccountIndex:state.sub ?? 0,orders:[],splines:[],triggers:[],positions:
          (state.legs ?? [{symbol:'SOL',lots:state.lots,units:state.units}]).map(leg=>({symbol:leg.symbol,
            basePositionLots:leg.lots,basePositionUnits:leg.units,takeProfitTriggers:[],stopLossTriggers:[],
            conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[]}))}]}});
    }
    throw Error('Unexpected endpoint '+target.pathname);
  };
  self.addEventListener('message',event=>{
    if (event.data.testPort) {
      const input = event.data, port = event.ports[0], disconnect = [];
      const sender = {id,frameId:0,tab:{id:input.tab},url:input.url,documentId:'document'};
      const link = {name:'perp-atlas-guard',sender,postMessage:msg=>port.postMessage(msg),
        onDisconnect:{addListener:fn=>disconnect.push(fn)},disconnect:()=>port.close()};
      port.onmessage = () => {disconnect.forEach(fn=>fn());port.close();};
      connectors.forEach(fn=>fn(link));
      port.postMessage({ready:true});
      return;
    }
    if (event.data.testAction) {
      const {tab,url,message} = event.data;
      const sender = {id,frameId:0,tab:{id:tab},url,documentId:'document'};
      event.waitUntil(new Promise(resolve=>handler(message,sender,result=>{event.ports[0].postMessage(result);resolve();})));
      return;
    }
    if (event.data === 'release') {release();return;}
    fixture=event.data; reads=0; replyPort=event.ports[0];
    replyPort.onmessage = ({data})=>{pendingNotices.get(data.serial)?.();pendingNotices.delete(data.serial);};
    const sender={id,tab:{id:fixture.tab ?? 1},frameId:0,documentId:'document',url:fixture.url ?? url};
    const msg={type:'live-guard',path:new URL(sender.url).pathname,account:fixture.account ?? account,lossThreshold:'1',cooldownMs:60000,timeZone:'UTC',
      pdaIndex:fixture.pda ?? 0,subaccount:fixture.sub ?? 0,previousPosition:fixture.previousPosition,previousPda:fixture.previousPda};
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
    // Serve an explicit loopback-only measured policy to the real worker.
    // The shipped registry keeps the production duration unset.
    if (url === '/guard-freshness.js') {
      res.end(`export * from './guard-freshness-release.js';
        import {guardRoutePolicies as release} from './guard-freshness-release.js';
        export const guardRoutePolicies = {...release, phoenix:{...release.phoenix,
          ttlMs:60000, calibration:'loopback-Phoenix-guard-v1'}};`);
      return;
    }
    if (url === '/guard-freshness-release.js') {
      fs.createReadStream(path.join(extension,'guard-freshness.js')).pipe(res);return;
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
      const links = new Map();
      window.attachFixturePort = ({key,tab,url}) => new Promise(resolve => {
        const pair = new MessageChannel();
        links.set(key, {port:pair.port1,tab});
        pair.port1.onmessage = e => e.data.ready ? resolve() : window.deliverPort(tab,key,e.data);
        active.postMessage({testPort:true,tab,url},[pair.port2]);
      });
      window.detachFixturePort = key => {
        const item = links.get(key);
        if (item) {item.port.postMessage('disconnect');item.port.close();links.delete(key);}
      };
      // Web MessagePort has no chrome.runtime.onDisconnect. Bridge Chromium's
      // observed worker termination to the extension-port API in this fixture.
      window.workerPortsDisconnected = async () => {
        await Promise.all([...links].map(([key,{port,tab}])=>{
          port.close();
          return window.deliverPort(tab,key,null);
        }));
        links.clear();
      };
      window.releaseRead = ()=>active.postMessage('release');
      window.guardRead = fixture=>new Promise((resolve,reject)=>{
        const pair=new MessageChannel();
        const timer=setTimeout(()=>{pair.port1.close();reject(Error('Timed out getting the guard observation'));},20000);
        pair.port1.onmessage=async e=>{
          if (e.data.notice) {
            await window.deliverNotice(e.data.tab,e.data.notice);
            pair.port1.postMessage({serial:e.data.serial});
            return;
          }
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
    assert.equal(first.result.validUntil,0);
    assert.equal(first.result.freshness.reason,'missing_source_clock');
    assert.equal(first.result.identityChannel,undefined);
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
    const cross = (symbol,slot,btc) => page.evaluate(f=>guardRead(f),
      {url:'https://www.phoenix.trade/'+symbol,slot,index:0,decimals:[0],pda:4,
        legs:[{symbol:'SOL',lots:'1',units:'1'},{symbol:'BTC',lots:btc,units:btc}]});
    assert.equal((await cross('BTC',100,'2')).result.position,'2');
    assert.equal((await cross('SOL',101,'3')).result.position,'1');
    assert.equal((await cross('BTC',100,'2')).result.position,null);
    // SOL saw the entire PDA with BTC=3 at 101. The first subsequent BTC
    // query at 101 already conflicts, even without an earlier BTC read there.
    assert.equal((await cross('BTC',101,'2')).result.position,null);
    assert.equal((await cross('SOL',101,'3')).result.position,null);
    assert.equal((await cross('BTC',101,'3')).result.position,null);
    assert.equal((await cross('BTC',102,'3')).result.position,'3');
    const olderSub = await page.evaluate(()=>guardRead({slot:100,index:0,lots:'2',units:'2',decimals:[0],pda:4,sub:1}));
    assert.equal(olderSub.result.position,null);
    await checkTabbedRestart(browser,page);
  } finally {await page.close();server.close();}
};

async function stopWorker(page) {
  const cdp = await page.context().newCDPSession(page);
  const versions = new Map();
  try {
    cdp.on('ServiceWorker.workerVersionUpdated',e=>e.versions.forEach(v=>versions.set(v.versionId,v)));
    await cdp.send('ServiceWorker.enable');
    const worker = await pauseUntil(()=>[...versions.values()].find(v=>v.runningStatus==='running'));
    await cdp.send('ServiceWorker.stopWorker',{versionId:worker.versionId});
    await pauseUntil(()=>versions.get(worker.versionId)?.runningStatus==='stopped');
    await page.evaluate(()=>window.workerPortsDisconnected?.());
  } finally {await cdp.detach();}
}

async function checkTabbedRestart(browser,workerPage) {
  await stopWorker(workerPage);
  // Start the distinct tab scenario with an empty simulated browser session.
  await workerPage.evaluate(() => caches.delete('guard-session'));
  const {guardFixtures,account} = await import('../test/venue-guard-fixtures.js');
  const [url,html] = require('./guard-tickets.cjs').phoenix;
  const another = '11111111111111111111111111111112';
  const tabs = [], notices = [], reads = [], actions = [], portEvents = [];
  const chain = {slot:100,size:'2'};
  const start = Date.now()+60000;
  const history = guardFixtures(start);
  await workerPage.exposeFunction('deliverNotice',async(id,msg)=>{
    notices.push({id,msg});
    await tabs[id-1].evaluate(m=>window.notice?.(m),msg);
  });
  await workerPage.exposeFunction('deliverPort', async (id,key,msg) => {
    portEvents.push({id,msg});
    await tabs[id-1].evaluate(([key,msg])=>receiveFixturePort(key,msg),[key,msg]);
  });
  async function mountTab(id,owner,enable=true,observeNative=false) {
    const tab = await browser.newPage();
    tabs.push(tab);
    await tab.route('**/*',r=>r.request().url()===url
      ? r.fulfill({contentType:'text/html',body:html+'<button id="cancel-order">Cancel this order</button><div id="mount"></div>'}) : r.abort());
    await tab.goto(url);
    // Keep all guard timers under the test's control, including background tabs.
    const base = new Date(start);
    await tab.clock.install({time:base});
    await tab.clock.pauseAt(new Date(+base+1000));
    for (const script of ['i18n-core','history-market','order-decision','live-direction','live-guard-ui','account-snapshot-ui'])
      await tab.addScriptTag({path:path.join(extension,script+'.js')});
    await tab.exposeFunction('connectFixtureWorker',key=>workerPage.evaluate(data=>attachFixturePort(data),{key,tab:id,url}));
    await tab.exposeFunction('disconnectFixtureWorker',key=>workerPage.evaluate(key=>detachFixturePort(key),key));
    await tab.exposeFunction('peerAction',async msg=>{
      actions.push(msg);
      return workerPage.evaluate(data=>guardRead(data),{testAction:true,tab:id,url,message:msg});
    });
    await tab.exposeFunction('lookup',async(msg,now)=>{
      const state = owner === account ? chain : {slot:15,size:'2'};
      const f = {slot:state.slot,index:0,lots:state.size,units:state.size,decimals:[0],tab:id,now,
        account:msg.account,tabs:tabs.map((_,i)=>({id:i+1})),previousPosition:msg.previousPosition,previousPda:msg.previousPda,
        summary:{...history.summary,userPubkey:owner},fills:history.fills};
      const {result} = await workerPage.evaluate(data=>guardRead(data),f);
      reads.push({id,result,msg});
      return result;
    });
    await tab.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await tab.evaluate(([enabled,observeNative])=>{
      const qty=document.querySelector('#order-size-input');
      qty.value='3';
      [...document.querySelectorAll('[role=radio]')].forEach((button,i)=>button.setAttribute('aria-checked',String(i===1)));
      window.clicks=0;
      document.querySelector('#entry').addEventListener('click',()=>clicks++);
      chrome.runtime={connect:window.fixtureGuardConnect, onMessage:{addListener:fn=>{window.notice=fn;},removeListener(){}},sendMessage:async msg=>{
        if (msg.type === 'live-account-changed' || (msg.type === 'live-guard-invalidate' && !msg.account)) return peerAction(msg);
        if (msg.type !== 'live-guard') return {ok:true};
        const result=await lookup(msg,Date.now());
        if (result.identityChannel) window.addEventListener('perp-atlas-phoenix-wallet-'+result.identityChannel,
          event=>event.preventDefault());
        return result;
      }};
      globalThis.PerpAtlasGuardSettings={mount:()=>({prepare:async draft=>({...draft,ruleRevision:null})})};
      if (observeNative) PerpAtlasAccountSnapshot.observeNativeActions('phoenix',()=>{
        void chrome.runtime.sendMessage({type:'live-account-changed',path:location.pathname});
      });
      PerpAtlasGuard.mount({container:document.querySelector('#mount'),venue:'phoenix',symbol:'SOL',active:()=>true,nativeActionsObserved:observeNative,
        getOrder:()=>{
          if (!enabled) throw Error('A disabled tab must not read the native order');
          return {...PerpAtlasDirection.phoenixOrder(qty),input:qty,unit:'SOL',value:3,rawValue:'3'};
        }});
    },[enable,observeNative]);
    if (!enable) return tab;
    await tab.locator('#mount summary').first().click();
    await tab.getByLabel('取引口座の公開アドレス').fill(owner);
    await tab.getByLabel('待機を始める決済損失（USD）').fill('1');
    await tab.getByRole('button',{name:'このタブで有効にする'}).click();
    await pauseUntil(()=>reads.some(r=>r.id===id));
    return tab;
  }
  async function poll(id) {
    const prior=reads.filter(r=>r.id===id).length;
    await tabs[id-1].clock.fastForward(5100);
    return pauseUntil(()=>reads.filter(r=>r.id===id)[prior],15000,'Phoenix guard refresh');
  }
  try {
    const source = await mountTab(1,account), peer = await mountTab(2,account);
    await mountTab(3,another);
    assert.equal(reads[0].result.position,'2');
    assert.equal(reads[0].result.rules[0].status,'active');
    await source.locator('#entry').click();
    assert.equal(await source.evaluate(()=>clicks),0,'selling 3 against a confirmed 2 reverses');
    chain.slot=101;chain.size='3';
    const fresh=await poll(1);
    assert.equal(fresh.result.position,'3');
    assert.ok(notices.some(n=>n.id===1 && n.msg.pdaCoordinate.slot===101));
    assert.ok(notices.some(n=>n.id===2 && n.msg.pdaCoordinate.slot===101));
    assert.ok(notices.every(n=>!('position' in n.msg) && !('positionVersion' in n.msg)));
    await stopWorker(workerPage);
    chain.slot=100;chain.size='2';
    const newlyEnabled=await mountTab(4,account);
    const noHint=reads.find(r=>r.id===4);
    assert.equal(noHint.msg.previousPda,undefined);
    assert.equal(noHint.result.position,null);
    await newlyEnabled.locator('#entry').click();
    assert.equal(await newlyEnabled.evaluate(()=>clicks),1,'a stale first response must allow the full close');
    chain.slot=101;
    // The peer only got a coordinate and an opaque receipt, so a restarted
    // worker cannot supply a different balance for that same coordinate.
    chain.size='2';
    const disputed = await poll(2);
    assert.equal(disputed.result.rules[0].status,'active');
    await peer.locator('#entry').click();
    assert.equal(await peer.evaluate(()=>clicks),1);
    chain.slot=100;
    for (const [id,tab] of [[1,source],[2,peer]]) {
      const stale = await poll(id);
      assert.equal(stale.msg.previousPda.slot,101);
      if (id===1) assert.equal(stale.msg.previousPosition.slot,101,'source kept its own returned balance');
      assert.equal(stale.result.position,null);
      await tab.locator('#entry').click();
      assert.equal(await tab.evaluate(()=>clicks),id===1 ? 1 : 2);
    }
    const foreign = await poll(3);
    assert.equal(foreign.msg.previousPda.slot,15);
    assert.equal(foreign.result.position,'2');
    // The lease is still valid and the native browser remains online. Once
    // Chromium stops the worker, its old observation must not cancel the click.
    await tabs[2].locator('#entry').click();
    assert.equal(await tabs[2].evaluate(()=>clicks),0);
    await stopWorker(workerPage);
    assert.ok(portEvents.some(e=>e.id===3 && !e.msg));
    assert.equal(await tabs[2].evaluate(()=>navigator.onLine),true);
    assert.ok(foreign.result.validUntil > await tabs[2].evaluate(()=>Date.now()));
    await tabs[2].locator('#entry').click();
    assert.equal(await tabs[2].evaluate(()=>clicks),1);
    await poll(3);
    await tabs[2].locator('#entry').click();
    assert.equal(await tabs[2].evaluate(()=>clicks),1,'fresh evidence can pause again');
    const inactive = await mountTab(5,null,false,true), idle = await mountTab(6,null,false);
    // A connected listener for another exchange must not receive this notice.
    const foreignPort = {key:'pacifica-peer',tab:6,url:'https://app.pacifica.fi/trade/SOL'};
    await workerPage.evaluate(data=>attachFixturePort(data),foreignPort);
    await inactive.evaluate(()=>document.querySelector('#cancel-order').addEventListener('click',()=>clicks++));
    await inactive.locator('#cancel-order').click();
    await pauseUntil(()=>portEvents.some(e=>e.id===3 && e.msg?.type==='guard-peer-action'));
    await tabs[2].waitForFunction(()=>document.querySelector('#mount summary').textContent.includes('根拠を確認中'));
    assert.deepEqual(actions,[{type:'live-account-changed',path:new URL(url).pathname}]);
    assert.equal(await inactive.evaluate(()=>clicks),1);
    assert.ok(!reads.some(r=>r.id>=5) && !portEvents.some(e=>e.id>=5));
    await tabs[2].locator('#entry').click();
    assert.equal(await tabs[2].evaluate(()=>clicks),2,'peer cancellation retires the old pause');
    assert.equal(await idle.evaluate(()=>clicks),0);
    await idle.locator('#cancel-order').click();
    await pauseUntil(()=>actions.length===2);
    assert.deepEqual(actions[1],{type:'live-guard-invalidate',path:new URL(url).pathname});
    assert.ok(!reads.some(r=>r.id>=5) && !portEvents.some(e=>e.id>=5));
    await workerPage.evaluate(key=>detachFixturePort(key),foreignPort.key);
  } finally {await Promise.all(tabs.map(tab=>tab.close()));}
}
