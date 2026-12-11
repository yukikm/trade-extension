// Real content script and service on a synthetic Pacifica ticket. No exchange operations.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {extension, launchOptions, panelDriver, pauseUntil} = require('./extension-browser.cjs');
const origin = 'https://app.pacifica.fi';
const address = '11111111111111111111111111111111';
const ticket = `<main style="margin:80px 0 0 50vw">
<div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu" aria-expanded="false" title="${address}">Account</button></div>
<div id="placeorder-section"><div role="group" data-segmented-control="direction">
<button aria-pressed="false">Buy SOL</button><button aria-pressed="true">Sell SOL</button></div>
<button aria-haspopup="menu" aria-label="Order Type: Limit">Limit</button>
<div><input id="price" placeholder="Price" value="110"><span></span><div><div><a>Mid</a><span>USD</span></div></div></div>
<div><input id="sol" placeholder="Amount" value="3"><div><span>SOL</span></div></div>
<div><button id="reduce" role="switch" aria-label="Reduce Only" aria-checked="false"></button></div>
<button role="switch" aria-label="TP/SL" aria-checked="false"></button>
<div class="flex"><button type="button" class="flex-1" id="entry">Short / Sell</button></div></div></main>`;

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage({locale:'en-US'});
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/trade/SOL') return route.fulfill({contentType:'text/html',body:ticket});
      if (!/^\/[a-z0-9-]+\.(js|html|css)$/.test(url.pathname)) return route.abort();
      return route.fulfill({path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(origin + '/trade/SOL');
    await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await page.evaluate(async address => {
      chrome.i18n = {getUILanguage:()=>'en'};
      const scope = {venue:'pacifica',account:address};
      const {addPlan, getPlan} = await import('/storage.js');
      const {confirmErasure, previewErasure, readAccountFence} = await import('/account-erasure.js');
      await addPlan({id:'previous-registration',mode:'live',...scope});
      await confirmErasure(scope, await previewErasure(scope), []);
      if (await getPlan('previous-registration')) throw Error('Previous account registration survived deletion');
      const accountGeneration = await readAccountFence(scope);
      if (!accountGeneration) throw Error('Missing deletion generation');
      window.accountGeneration = accountGeneration;
      chrome.storage = {onChanged:{addListener(){},removeListener(){}}};
      let observation;
      window.messages = [];
      const callbacks = new Set();
      const {createLiveService} = await import('/live-worker.js');
      const live = createLiveService({readLot:async()=>({unit:'SOL',step:'1',rounding:'floor',source:'test instrument'})});
      chrome.runtime = {connect:window.fixtureGuardConnect, id:'fixture',getURL:p=>location.origin + '/' + p,
        onMessage:{addListener:f=>callbacks.add(f),removeListener:f=>callbacks.delete(f)},
        sendMessage: async ({type,draft,id,action}) => {
          window.messages.push(type);
          if (type === 'live-guard-settings') return {ok:true,record:null,accountGeneration};
          if (type === 'live-guard') return {ok:true,account:address,symbol:'SOL',ruleRevision:null,observedAt:Date.now(),validUntil:Date.now()+8000,
            rules:[{label:'pause',status:'inactive'}],position:'2',mode:'net'};
          if (type === 'live-guard-invalidate' || type === 'live-account-changed') {observation = null; return {ok:true};}
          if (type === 'live-entry-save') {
            const pinned = live.clickDraft('1:fixture',action,()=>observation);
            await new Promise(resolve=>setTimeout(resolve,100));
            const result = await live.capture('pacifica','1:fixture',action,()=>observation,pinned);
            (window.nativePlans ??= []).push(result);
            return result;
          }
          if (type === 'read-venue') return {available:true,context:{venue:'pacifica',symbol:'SOL'}};
          if (type === 'live-market') return {ok:false};
          if (type === 'live-account-stop') {observation = null; return {ok:true};}
          if (type === 'live-account-snapshot') {
            observation = {complete:true,mode:'net',marketId:'SOL',venue:'pacifica',account:address,symbol:'SOL',
              subaccount:0,pdaIndex:0,fetchedAt:Date.now(),validUntil:Date.now()+15000,source:'fixture',orders:[],
              positions:[{id:'sol',side:'long',unit:'SOL',quantity:'2',basis:'100',basisQuote:'USDC'}]};
            return {ok:true,snapshot:observation,accountGeneration};
          }
          if (type === 'live-estimate') return live.estimate('pacifica','1:fixture',draft,'SOL',()=>observation);
          if (type === 'live-save') return live.save('1:fixture',id,()=>observation);
          return {ok:false};
        }};
      for (const file of ['i18n-core','live-direction','live-binding','position-estimate-ui','guard-settings-ui','live-guard-ui','account-snapshot-ui','content'])
        await import('/' + file + '.js');
    },address);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL'); await panel.click('#pick-size'); await page.locator('#sol').click();
    await panel.select('source','field'); await panel.click('#pick-price'); await page.locator('#price').click();
    await panel.read(root => {
      root.getElementById('position-change').open = true;
      for (const id of ['fee','slip']) {
        const control = root.getElementById(id); control.value = id === 'slip' ? '100' : '0'; control.dispatchEvent(new Event('input'));
      }
    });
    await panel.click('Track in this tab');
    const view = () => panel.read(root => {
      const area = root.getElementById('position-estimate');
      return {text:area.innerText, values:[...area.querySelectorAll('[aria-label]')].map(n=>n.ariaLabel)};
    });
    await pauseUntil(async()=> (await view()).values.includes('20 USDC'),15000,'actual net closing P&L');
    assert.match((await view()).text,/Reversal|反転/);
    assert.match((await view()).text,/Partial close|縮小/);
    await panel.click('#save');
    const saved = await page.evaluate(async()=> (await (await import('/storage.js')).allPlans())[0]);
    assert.equal(saved.observation.generation, await page.evaluate(()=>window.accountGeneration));
    assert.equal(saved.limitEntry,true);
    assert.equal(saved.positionComparison.current.executionPrice,'110');
    assert.equal(saved.positionComparison.comparison.executionPrice,'110');
    assert.equal(saved.positionComparison.current.realized,'20');
    assert.equal(saved.positionComparison.current.added,'1');
    assert.equal(saved.positionComparison.current.total,null);
    await panel.read((root,address) => {
      const details = [...root.querySelectorAll('details')].find(n=>n.querySelector('summary')?.textContent.includes('Order safeguards'));
      details.open = true;
      const fields = details.querySelector('.fields');
      fields.querySelector('input[type=text]').value = address;
      fields.querySelector('input[type=number]').value = '10';
    },address);
    await panel.click('Enable in this tab');
    await page.waitForFunction(()=>messages.includes('live-guard'));
    await pauseUntil(async()=> (await view()).values.includes('20 USDC'),8000,'valid estimate at native order');
    await page.locator('#entry').click();
    await page.waitForFunction(()=>window.nativePlans?.length === 1).catch(async error => {
      throw Error(error.message + ' ' + JSON.stringify(await page.evaluate(()=>messages)) + ' ' +
        await panel.read(root=>root.querySelector('details:has(.fields)')?.innerText));
    });
    assert.equal(await page.evaluate(()=>nativePlans[0].estimated),true);
    const actions = await page.evaluate(()=>messages.slice(messages.indexOf('live-entry-save')));
    assert.ok(actions.indexOf('live-guard-invalidate') > 0);
    assert.ok(actions.indexOf('live-account-changed') > 0);
    const native = await page.evaluate(async()=> (await (await import('/storage.js')).allPlans()).find(p=>p.capture));
    assert.deepEqual(native.positionComparison,saved.positionComparison);
    // No fresh consent was given. The next native order may be saved, but cannot
    // reuse the first order's verified position and estimate.
    await page.locator('#sol').fill('4');
    await page.waitForFunction(()=>messages.filter(t=>t==='live-guard').length >= 2);
    await page.locator('#entry').click();
    await page.waitForFunction(()=>window.nativePlans?.length === 2);
    const second = await page.evaluate(async()=> (await (await import('/storage.js')).allPlans()).find(p=>p.id===nativePlans[1].id));
    assert.notEqual(second.capture.estimateId,native.capture.estimateId);
    assert.equal(second.positionComparison?.current.purpose,undefined);
    // The private order panel and its saved-plan renderer share the same precision.
    const decimalViews = await page.evaluate(() => [true,false].map(privateValues=>{
      const node = document.createElement('div');
      PerpAtlasPositionEstimateUI.render(node,{current:{quantity:'1.00000000000000000001',unit:'USD'},
        comparison:{quantity:'1',unit:'USD'}},{privateValues});
      return privateValues ? [...node.querySelectorAll('[aria-label]')].map(n=>n.ariaLabel) : node.textContent;
    }));
    assert.deepEqual(decimalViews[0],['1.00000000000000000001 USD','1 USD']);
    assert.ok(decimalViews[1].includes('1.00000000000000000001 USD'));
    await panel.click('Track in this tab');
    await page.locator('#sol').fill('2');
    await page.locator('#reduce').evaluate(n=>n.setAttribute('aria-checked','true'));
    await pauseUntil(async()=> /Full close|全決済/.test((await view()).text),8000,'reduce-only classification');
    await page.goto(origin + '/dashboard.html?venue=pacifica&mode=live#plans');
    const plan = page.locator('.plan-item').filter({hasText:native.id});
    await plan.waitFor();
    assert.match(await plan.innerText(),/20 USDC/);
    assert.match(await plan.innerText(),/出口が未確定|Exit for new exposure is unconfirmed/);
    assert.deepEqual(errors,[]);
    console.log('PASS re-registered account, linked order, cost basis, comparison, reduce-only and saved estimate in Chromium');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
