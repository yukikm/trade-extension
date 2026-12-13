// Chromium runs the real ticket reader, pause decision and preview with scoped observations.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');
const tickets = require('./guard-tickets.cjs');
const address = '11111111111111111111111111111111';
const bulk = ['https://app.bulk.trade/trade/SOL-USD', '<main id="orderForm"><input id="qty" value="3"><button>Buy / Long</button><button>Sell / Short</button></main>'];

async function checkVenue(browser, venue) {
  const [url, html] = venue === 'bulk' ? bulk : tickets.phoenix;
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({contentType:'text/html',body:html+'<div id="mount"></div>'}) : route.abort());
    await page.goto(url);
    await page.clock.install();
    for (const script of ['history-market','order-decision','bulk-guard-form','live-direction','live-guard-ui'])
      await page.addScriptTag({path:path.join(__dirname,'../extension',script+'.js')});
    await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await page.evaluate(({venue,address}) => {
      const qty = document.querySelector('#qty,#order-size-input');
      const channel = crypto.randomUUID(), symbol = 'SOL';
      const state = window.testState = {position:'2', lot:true, clicks:0};
      const setSide = long => Array.from(document.querySelectorAll('[role=radio]')).forEach((el,i) =>
        el.setAttribute('aria-checked', String(i === (long ? 0 : 1))));
      window.setTestSide = setSide;
      setSide(false);
      document.querySelector('#orderForm,[role=tabpanel]').addEventListener('click', event => {
        if (event.target.matches('#entry,#orderForm button')) state.clicks++;
      });
      window.addEventListener('perp-atlas-'+venue+'-wallet-'+channel, event => event.preventDefault());
      chrome.runtime = {connect:window.fixtureGuardConnect, sendMessage: async msg => {
        if (msg.type === 'live-guard-invalidate') return {ok:true};
        if (msg.type !== 'live-guard') throw Error('unexpected request');
        return {ok:true,account:address,symbol,subaccount:0,pdaIndex:0,mode:'net',position:state.position,
          observedAt:Date.now(),validUntil:Date.now()+5000,identityChannel:channel,
          orderLot:state.lot && {step:'0.1',unit:'SOL',rounding:venue === 'phoenix' ? 'floor':'exact',observedAt:Date.now(),validUntil:Date.now()+5000},
          rules:[{label:'test',status:'active',until:Date.now()+60000}]};
      }};
      PerpAtlasGuard.mount({container:document.querySelector('#mount'),venue,symbol,active:()=>true,getOrder:()=>{
        const order = venue === 'phoenix' ? PerpAtlasDirection.phoenixOrder(qty) : null;
        return {input:qty,status:order?.status ?? 'bound', side:order?.side, unit:symbol,value:Number(qty.value),rawValue:qty.value};
      }});
    },{venue,address});
    await page.locator('#mount summary').first().click();
    await page.getByLabel('取引口座の公開アドレス').fill(address);
    await page.getByLabel('待機を始める決済損失（USD）').fill('1');
    await page.getByRole('button',{name:'このタブで有効にする'}).click();
    for (const position of ['2','-2']) {
      await page.evaluate(position=>{testState.position=position; setTestSide(position.startsWith('-'));}, position);
      for (const [raw,paused] of [['1',false],['2',false],['2.09',false],['2.1',true],['3',true]]) {
        await page.locator('#qty,#order-size-input').fill(raw);
        await page.clock.fastForward(5100);
        await page.clock.fastForward(1010);
        const label = await page.locator('#mount summary').first().innerText();
        assert.equal(label.includes('待機条件に到達'),paused,venue+' '+raw+' '+label);
        const cta = venue === 'phoenix' ? page.locator('#entry') :
          page.getByRole('button',{name:position.startsWith('-')?'Buy / Long':'Sell / Short'});
        const before = await page.evaluate(()=>testState.clicks);
        await cta.click();
        assert.equal(await page.evaluate(()=>testState.clicks),before+(paused?0:1),venue+' '+raw);
      }
    }
    if (venue === 'phoenix') {
      for (const control of ['Reduce Only', 'Take Profit / Stop Loss']) {
        // Keep the normal size above the open holding, then choose a closing control.
        const button = page.getByRole('checkbox',{name:control});
        await button.evaluate(el=>el.setAttribute('aria-checked','true'));
        await page.clock.fastForward(5100);
        const before = await page.evaluate(()=>testState.clicks);
        await page.locator('#entry').click();
        assert.equal(await page.evaluate(()=>testState.clicks),before+1,control);
        await button.evaluate(el=>el.setAttribute('aria-checked','false'));
      }
    }
    await page.evaluate(()=>{testState.lot=false;});
    await page.clock.fastForward(5100);
    const before = await page.evaluate(()=>testState.clicks);
    await (venue === 'phoenix'?page.locator('#entry'):page.getByRole('button',{name:'Buy / Long'})).click();
    assert.equal(await page.evaluate(()=>testState.clicks),before+1,venue+' missing lot rule');
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    await import('../extension/order-decision.js');
    await require('./guard-worker-fixture.cjs')(browser);
    for (const venue of ['bulk','phoenix']) await checkVenue(browser,venue);
    console.log('PASS BULK and Phoenix preview and actual click, both directions, exact close, reversal, lot boundaries and unavailable metadata');
  } finally { await browser.close(); }
})().catch(err => {console.error(err);process.exitCode=1;});
