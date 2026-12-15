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
        sendMessage: async ({type,draft,id}) => {
          window.messages.push(type);
          if (type === 'live-guard-settings') return {ok:true,record:null,accountGeneration};
          if (type === 'live-guard') return {ok:true,account:address,symbol:'SOL',ruleRevision:null,observedAt:Date.now(),validUntil:Date.now()+8000,
            rules:[{label:'pause',status:'inactive'}],position:'2',mode:'net'};
          if (type === 'live-guard-invalidate' || type === 'live-account-changed') {observation = null; return {ok:true};}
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
      for (const file of ['i18n-core','live-direction','live-binding','position-change','position-estimate-ui','guard-settings-ui',
        'live-guard-ui','account-snapshot-ui','panel-layout','content'])
        await import('/' + file + '.js');
    },address);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL'); await panel.click('#pick-size'); await page.locator('#sol').click();
    await panel.select('source','field'); await panel.click('#pick-price'); await page.locator('#price').click();
    await panel.manage();
    await panel.read(root => {
      root.getElementById('position-change').open = true;
      root.getElementById('change-account').open = true;
      for (const id of ['fee','slip']) {
        const control = root.getElementById(id); control.value = id === 'slip' ? '1' : '0'; control.dispatchEvent(new Event('input'));
      }
    });
    await panel.click('Track in this tab');
    const view = () => panel.read(root => {
      const area = root.getElementById('position-estimate');
      return {text:area.innerText, values:[...area.querySelectorAll('[aria-label]')].map(n=>n.ariaLabel),
        newPosition:!root.getElementById('order-pnl').hidden};
    });
    await pauseUntil(async()=> (await view()).values.includes('20 USDC'),15000,'actual net closing P&L');
    assert.match((await view()).text,/Reversal|反転/);
    assert.doesNotMatch((await view()).text,/Partial close|縮小/,'the estimate only shows the actual size');
    assert.equal((await view()).newPosition,false,'a reversal must not show the all-new P&L as its outcome');
    await panel.manage();
    await panel.click('#save');
    const plans = () => page.evaluate(async()=> (await import('/storage.js')).allPlans());
    const saved = await pauseUntil(async()=> (await plans())[0],5000,'manually saved plan');
    assert.equal(saved.capture,undefined);
    assert.equal(saved.observation.generation, await page.evaluate(()=>window.accountGeneration));
    assert.equal(saved.limitEntry,true);
    // The configured slippage must not move a limit fill.
    assert.equal(saved.positionComparison.current.executionPrice,'110');
    assert.equal(saved.positionComparison.comparison.executionPrice,'110');
    assert.equal(saved.positionComparison.current.realized,'20');
    assert.equal(saved.positionComparison.current.added,'1');
    assert.equal(saved.positionComparison.current.total,null);
    assert.equal(saved.positionComparison.comparison.total,'10');
    await panel.read((root,address) => {
      const details = [...root.querySelectorAll('details')].find(n=>n.querySelector('summary')?.textContent.includes('Account and loss alerts'));
      details.open = true;
      const fields = details.querySelector('.fields');
      fields.querySelector('input[type=text]').value = address;
      fields.querySelector('input[type=number]').value = '10';
    },address);
    await panel.click('Enable in this tab');
    await page.waitForFunction(()=>messages.includes('live-guard'));
    await pauseUntil(async()=> (await view()).values.includes('20 USDC'),8000,'valid estimate at native order');
    // A Pacifica click can open a confirmation. It invalidates the observation
    // without authorizing a plan or reusing the estimate on the next click.
    const before = await page.evaluate(()=>messages.length);
    await page.locator('#entry').click();
    const actions = await page.evaluate(start=>messages.slice(start),before);
    for (const type of ['live-guard-invalidate','live-account-stop','live-account-changed']) assert.ok(actions.includes(type),type);
    await pauseUntil(async()=> !(await view()).values.length,5000,'stale estimate cleared');
    await page.locator('#sol').fill('4');
    await pauseUntil(async()=> (await view()).newPosition,5000,'untracked order estimate');
    await page.locator('#entry').click();
    assert.equal(await page.evaluate(()=>messages.includes('live-entry-save')),false);
    assert.deepEqual((await view()).values,[]);
    assert.deepEqual(await plans(),[saved]);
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
    await panel.read(root => {
      const fee = root.getElementById('fee');
      fee.value = '0.1';
      fee.dispatchEvent(new Event('input', {bubbles:true}));
    });
    // 2 SOL at 110 USDC less a 10 bp closing fee on 220 USDC.
    await pauseUntil(async()=> (await view()).values.includes('19.78 USDC'),8000,'reduce-only P&L after closing fee');
    const closed = await view();
    assert.match(closed.text,/Full close|全決済/);
    assert.ok(closed.values.includes('0.22 USDC'));
    assert.equal(closed.newPosition,false);
    assert.deepEqual(await plans(),[saved]);
    await page.goto(origin + '/dashboard.html?venue=pacifica&mode=live#plans');
    const plan = page.locator('.plan-item').filter({hasText:saved.id});
    await plan.waitFor();
    assert.match(await plan.innerText(),/20 USDC/);
    assert.match(await plan.innerText(),/出口が未確定|Exit for new exposure is unconfirmed/);
    assert.deepEqual(errors,[]);
    console.log('PASS re-registered account, linked order, cost basis, comparison, reduce-only and saved estimate in Chromium');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
