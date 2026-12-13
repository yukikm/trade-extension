// Run from the project root. Exercise Chrome's actual MV3 sender metadata,
// tabs.connect, runtime.connect, storage and account revision transaction.
// Only a disposable extension copy receives fixture entry points.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const project=require('node:module').createRequire(path.resolve('package.json'));
const {chromium}=project('playwright');
const {extension,launchOptions,workerInfo}=project('./scripts/extension-browser.cjs');
const fixture='https://app.pacifica.fi/trade/SOL';
const account='1'.repeat(32);
const observedAt=Date.parse('2026-01-01T12:00:00Z');
const html='<div class="desktop:shrink-0"><button aria-haspopup="menu" aria-label="Switch account" aria-expanded="false" title="'+account+'">A</button></div>'+
  '<main id="placeorder-section"><input id="quantity" value="1"><div class="flex"><button class="flex-1" id="entry" type="button">Long / Buy</button></div></main><div id="mount"></div>';

const workerSource=`
import {installExplanationWorker} from './explanation-worker.js';
Date.now=()=>${observedAt};
const start=Date.now();
const identity={account:'1'.repeat(32),pdaIndex:0,subaccount:0};
const daily={...identity,venue:'pacifica',basis:'posted-cashflows',timeZone:'UTC',status:'verified',currency:'USD',net:'-2',start:start-10000,end:start+600000,
  asOf:start,validUntil:start+600000};
chrome.runtime.onConnect.addListener(port=>{
  if (port.name === 'perp-atlas-guard') port.onMessage.addListener(()=>{});
});
chrome.runtime.onMessage.addListener((message,sender,reply)=>{
  if(message.type==='live-guard-invalidate') return reply({ok:true});
  if(message.type!=='live-guard') return;
  const now=Date.now();
  reply({...identity,daily,ruleRevision:'fixture-rule',symbol:'SOL',ok:true,observedAt:now,validUntil:0,observationValidUntil:now+5000,freshness:{reason:'unmeasured_policy'},
    position:'0',mode:'net',rules:[{status:'inactive',label:'Fixture rule'}]});
});
globalThis.requests=[];
installExplanationWorker(chrome,async(url,init)=>{
  const route=new URL(url).pathname;
  const remaining={standard:3,detail:0};
  if(route==='/v2/quota') return Response.json({remaining});
  if(route!=='/v2/assistance' || init.method!=='POST') throw Error('Unexpected API call');
  const input=JSON.parse(init.body);
  requests.push(input);
  return Response.json({remaining,explanation:{focus:'review_rule',evidence:input.facts,caveat:'user_rule_only',next:'view_local_evidence'}});
});
`;
const ticketSource=`
(() => {
  const input=document.querySelector('#quantity');
  let activate;
  globalThis.PerpAtlasDirection={pacificaOrder:()=>({status:'bound',side:'long'})};
  globalThis.PerpAtlasGuardSettings={mount({sync}){activate=sync;return {};}};
  const root=document.querySelector('#mount');
  // Content scripts have their own clock, separate from the dashboard's main world.
  Date.now=()=>${observedAt}+Number(root.dataset.elapsedMs || 0);
  PerpAtlasGuard.mount({container:root,venue:'pacifica',active:()=>true,
    getOrder:()=>({status:'bound',unit:'SOL',input,rawValue:input.value,value:Number(input.value),side:'long',fingerprint:input.value})});
  activate({account:'1'.repeat(32),pdaIndex:0,subaccount:0,ruleRevision:'fixture-rule',dailyLimit:'10',dailyBasis:'posted-cashflows',timeZone:'UTC'});
  root.querySelector('details').open=true;
  document.querySelector('#entry').onclick=()=>{root.dataset.clicked='true';};
  // Observe the browser's sender metadata without modifying or answering the port.
  chrome.runtime.onConnect.addListener(port=>{
    if(port.name!=='perp-pause-source-v1') return;
    const {id,origin,frameId,tab,url}=port.sender;
    root.dataset.sender=JSON.stringify({id,origin,frameId,tabId:tab?.id,url});
  });
})();
`;

function prepare(folder) {
  fs.cpSync(extension,folder,{recursive:true});
  const write=(name,body)=>fs.writeFileSync(path.join(folder,name),body);
  const manifest=JSON.parse(fs.readFileSync(path.join(folder,'manifest.json'),'utf8'));
  assert.ok(manifest.content_scripts[0].js.includes('pause-advice.js'));
  manifest.content_scripts[0].js=['i18n-core.js','order-decision.js','history-market.js','pause-advice.js','live-guard-ui.js','port-fixture-ticket.js'];
  write('manifest.json',JSON.stringify(manifest));
  write('background.js',workerSource);
  write('port-fixture-ticket.js',ticketSource);
  write('port-fixture-other.html','<!DOCTYPE html><title>Untrusted sender</title>');
}

async function seed(dashboard) {
  await dashboard.evaluate(async account=>{
    const {database}=await import('./storage.js');
    const {storedHistory,useCommittedHistory}=await import('./review-history.js');
    const {explanationOrigin}=await import('./explanation-endpoint.js');
    const revisions={[JSON.stringify(['pacifica',account])]:'fixture-revision'};
    const db=await database();
    await new Promise((resolve,reject)=>{
      const tx=db.transaction('journalMeta','readwrite');
      tx.objectStore('journalMeta').put(revisions,'accounts');
      tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
    });
    useCommittedHistory({...storedHistory(),accountRevisions:revisions});
    await chrome.storage.session.set({'perp-atlas/explanation-session':{
      token:'a'.repeat(43),origin:explanationOrigin,expiresAt:Date.now()+120000}});
  },account);
}

async function rejected(sender,tabId) {
  const result=await sender.evaluate(tabId=>new Promise(resolve=>{
    const p=chrome.tabs.connect(tabId,{name:'perp-pause-source-v1',frameId:0});
    p.onMessage.addListener(()=>resolve('exposed'));
    p.onDisconnect.addListener(()=>{void chrome.runtime.lastError;resolve('disconnected');});
    setTimeout(()=>resolve('still connected'),2000);
  }),tabId);
  assert.equal(result,'disconnected');
}

async function checkPort(clickAge,expectedComparisons) {
  const temp=fs.mkdtempSync(path.join(os.tmpdir(),'atlas-pause-port-'));
  let context;
  try {
    const folder=path.join(temp,'extension');
    prepare(folder);
    const options=launchOptions(false);
    context=await chromium.launchPersistentContext(path.join(temp,'profile'),{...options,
      offline:true,ignoreDefaultArgs:['--disable-extensions'],args:[...options.args,
        '--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',
        '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>',
        '--load-extension='+folder,'--disable-extensions-except='+folder]});
    context.setDefaultTimeout(8000);
    const unexpected=[],errors=[];
    context.on('page',page=>page.on('pageerror',e=>errors.push(e.message)));
    await context.route(/^https?:/,route=>{
      const request=route.request();
      if(request.url()===fixture && request.isNavigationRequest())
        return route.fulfill({contentType:'text/html',body:html});
      unexpected.push(request.url());return route.abort();
    });
    const {worker,manifest}=await workerInfo(context);
    const base='chrome-extension://'+manifest.id+'/';
    const dashboardUrl=base+'dashboard.html?venue=bulk&symbol=FIXTURE';
    const tickets=[];
    for(let i=0;i<2;i++) {
      const tab=await context.newPage();
      await tab.goto(fixture);
      await tab.locator('#pause-observe').waitFor({state:'attached'});
      assert.equal(await tab.locator('#pause-observe').isVisible(),false);
      tickets.push(tab);
    }
    const [first,second]=tickets;
    const dashboard=await context.newPage();
    await dashboard.clock.setFixedTime(new Date(observedAt));
    await dashboard.goto(dashboardUrl);
    await dashboard.locator('#status').filter({hasText:'FIXTURE'}).waitFor();
    await seed(dashboard);
    const box=dashboard.locator('#assistance-settings');
    await box.locator(':scope > summary').click();
    await box.locator('select').selectOption('pause');
    const enable=box.locator(':scope > label input[type=checkbox]');
    const review=box.getByRole('button',{name:/^Review request$|^送信内容を確認$/});
    const consent=box.locator('.ai-body input[type=checkbox]');
    const confirm=box.getByRole('button',{name:/Confirm and send|同意して送信/});
    const requests=()=>worker.evaluate(()=>globalThis.requests);
    assert.equal(await enable.isChecked(),false);
    assert.equal(await review.isVisible(),false);
    assert.equal(await first.locator('#mount').getAttribute('data-sender'),null);
    await enable.click();
    for (const ticket of tickets) {
      await ticket.locator('#pause-observe').waitFor();
      await ticket.locator('#mount[data-sender]').waitFor();
      const sender=JSON.parse(await ticket.locator('#mount').getAttribute('data-sender'));
      assert.equal(sender.id,manifest.id);
      assert.equal(sender.origin,base.slice(0,-1));
      if(sender.frameId!==undefined) assert.equal(sender.frameId,0);
      assert.equal(sender.url,dashboardUrl);
      if(sender.tabId!==undefined) assert.equal(sender.tabId,await dashboard.evaluate(async()=>(await chrome.tabs.getCurrent()).id));
    }
    assert.equal(await review.isVisible(),false);
    await first.locator('#pause-observe').click();
    await review.waitFor();
    await second.locator('#pause-observe').click();
    await review.waitFor({state:'hidden'});
    await second.locator('#pause-off').click();
    await review.waitFor();
    const tabId=await dashboard.evaluate(async fixture=>(await chrome.tabs.query({})).find(t=>t.url===fixture).id,fixture);
    const other=await context.newPage();
    await other.goto(base+'port-fixture-other.html');
    await rejected(other,tabId);
    // tabs.connect presents an identical sender for a same-URL iframe.
    // Verify Chromium itself prevents that dashboard from being embedded.
    const embedded=await other.evaluate(url=>new Promise(resolve=>{
      const frame=document.createElement('iframe');
      frame.onload=()=>resolve(frame.contentDocument?.URL??'blocked');
      frame.src=url;document.body.append(frame);
    }),dashboardUrl);
    assert.equal(embedded,'blocked');
    assert.equal(other.frames().some(frame=>frame.url()===dashboardUrl),false);
    await other.close();
    assert.deepEqual(await requests(),[]);
    await dashboard.bringToFront();
    await review.click();
    await consent.waitFor();
    const input=JSON.parse(await box.locator('pre').innerText());
    assert.deepEqual(input,{version:3,task:'pause',scope:'personal',locale:input.locale,
      facts:['daily_remaining_positive','waiting_remaining_zero','eligible_count_positive']});
    assert.equal(await confirm.isDisabled(),true);
    assert.deepEqual(await requests(),[]);
    await consent.check();
    assert.deepEqual(await requests(),[]);
    await confirm.click();
    await first.getByText(/AI suggests reviewing your pause rule|AIは休止ルールの確認を提案/).waitFor();
    assert.deepEqual(await requests(),[input]);
    // Advance only the ticket to the actual click time. Machine load and tab focus
    // cannot replace the reviewed observation with a different poll or expire it early.
    await first.locator('#mount').evaluate((root,age)=>{root.dataset.elapsedMs=age;},clickAge);
    await first.locator('#entry').click();
    assert.equal(await first.locator('#mount').getAttribute('data-clicked'),'true');
    const metrics=new RegExp('過剰停止候補 '+expectedComparisons+'件|Extra pause candidates '+expectedComparisons+' ·');
    await first.getByText(metrics).waitFor();
    assert.equal(await first.locator('#mount ol li').count(),expectedComparisons);
    assert.equal(await second.locator('#mount ol li').count(),0);
    await enable.click();
    await first.locator('#pause-observe').waitFor({state:'hidden'});
    assert.equal(await first.locator('#mount ol li').count(),0);
    assert.equal(await review.isVisible(),false);
    assert.deepEqual(await requests(),[input]);
    assert.deepEqual(errors,[]);
    assert.deepEqual(unexpected,[]);
  } finally {
    await context?.close();
    fs.rmSync(temp,{recursive:true,force:true});
  }
}
(async()=>{
  await checkPort(4999,1);
  await checkPort(5000,0);
  console.log('PASS installed MV3 · dashboard port, wrong page rejected, framing blocked, one of two tabs, explicit consent, observation before and at its deadline, revocation, no external requests');
})().catch(error=>{console.error(error);process.exitCode=1;});
