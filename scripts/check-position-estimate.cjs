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
<button role="switch" aria-label="TP/SL" aria-checked="false"></button></div></main>`;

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
    await page.evaluate(async address => {
      chrome.i18n = {getUILanguage:()=>'en'};
      let observation;
      const callbacks = new Set();
      const {createLiveService} = await import('/live-worker.js');
      const live = createLiveService({readLot:async()=>({unit:'SOL',step:'1',rounding:'floor',source:'test instrument'})});
      chrome.runtime = {id:'fixture',getURL:p=>location.origin + '/' + p,
        onMessage:{addListener:f=>callbacks.add(f),removeListener:f=>callbacks.delete(f)},
        sendMessage: async ({type,draft,id}) => {
          if (type === 'read-venue') return {available:true,context:{venue:'pacifica',symbol:'SOL'}};
          if (type === 'live-market') return {ok:false};
          if (type === 'live-account-stop') {observation = null; return {ok:true};}
          if (type === 'live-account-snapshot') {
            observation = {complete:true,mode:'net',marketId:'SOL',venue:'pacifica',account:address,symbol:'SOL',
              subaccount:0,pdaIndex:0,fetchedAt:Date.now(),validUntil:Date.now()+15000,source:'fixture',orders:[],
              positions:[{id:'sol',side:'long',unit:'SOL',quantity:'2',basis:'100',basisQuote:'USDC'}]};
            return {ok:true,snapshot:observation};
          }
          if (type === 'live-estimate') return live.estimate('pacifica','1:fixture',draft,'SOL',()=>observation);
          if (type === 'live-save') return live.save('1:fixture',id,()=>observation);
          return {ok:false};
        }};
      for (const file of ['i18n-core','live-direction','live-binding','position-estimate-ui','live-guard-ui','account-snapshot-ui','content'])
        await import('/' + file + '.js');
    },address);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL'); await panel.click('#pick-size'); await page.locator('#sol').click();
    await panel.select('source','field'); await panel.click('#pick-price'); await page.locator('#price').click();
    await panel.read(root => {
      root.getElementById('position-change').open = true;
      for (const id of ['fee','slip']) {
        const control = root.getElementById(id); control.value = '0'; control.dispatchEvent(new Event('input'));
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
    assert.equal(saved.positionComparison.current.realized,'20');
    assert.equal(saved.positionComparison.current.added,'1');
    assert.equal(saved.positionComparison.current.total,null);
    await page.locator('#sol').fill('2');
    await page.locator('#reduce').evaluate(n=>n.setAttribute('aria-checked','true'));
    await pauseUntil(async()=> /Full close|全決済/.test((await view()).text),8000,'reduce-only classification');
    await page.goto(origin + '/dashboard.html?venue=pacifica&mode=live#plans');
    const plan = page.locator('.plan-item').filter({hasText:/反転|Reversal/});
    await plan.waitFor();
    assert.match(await plan.innerText(),/20 USDC/);
    assert.match(await plan.innerText(),/出口が未確定|Exit for new exposure is unconfirmed/);
    assert.deepEqual(errors,[]);
    console.log('PASS linked order, cost basis, comparison, reduce-only and saved estimate in Chromium');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
