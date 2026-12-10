// Exercise the production journal comparison and local file picker in Chromium.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

const start = Date.UTC(2026, 0, 1), minute = 60000;
const base = {version:1, symbol:'SOL', scope:'History fixture', source:'Synthetic terms', from:start,
  to:start+120*minute, fundingAtBoundary:'before-trades', funding:[], fx:[]};
const rates = ['entry','exit','borrowing'].map(kind => ({kind, from:base.from, to:base.to,
  perUsd:'0',currency:'USD',basis:'published',inPrice:false,source:'Synthetic zero costs'}));

async function check(page, venue, included=false) {
  const reversal = venue === 'bulk';
  const pool = await page.evaluate(async () => [...(await import('./gmtrade-settlement.js')).SOL_POOLS.keys()][0]);
  const spec = {...base,venue,side:reversal ? 'short' : 'long', market:reversal ? 'SOL-USD' : venue==='gmtrade' ? pool : 'SOL',
    rates:rates.map(r => r.kind === 'entry' && included ? {...r,inPrice:true,source:'Included on fill'} : r)};
  await page.evaluate(async ({venue,start,minute,reversal}) => {
    const {createExitComparison} = await import('./exit-comparison-ui.js');
    const {reconstructPositions,parseHistory} = await import('./review.js');
    const fill = (m,side,price,extra={}) => ({id:String(m),venue,account:'test',symbol:'SOL',type:'fill',
      price,side,time:start+m*minute,quantity:'1',fee:reversal ? '0.02' : '0',...extra});
    const settlement = (gross,fees) => ({source:'BULK closed positions',gross,fees,funding:'0'});
    const events = reversal ? [fill(0,'buy','110'),fill(5,'sell','100',{quantity:'2',settlement:settlement('-10','0.031')}),
      fill(10,'buy','99',{settlement:settlement('1','0.029')})] : [fill(5,'buy','100'),fill(10,'sell','105')];
    const {closed} = reconstructPositions(parseHistory({version:1,startsFlat:true,events},{allowSettlements:true}));
    const history = {sourceSymbol:'SOL',bars:new Map(),signal:new AbortController().signal};
    const comparison = createExitComparison({venue,demo:false,historicalExits:history,getAsOf:()=>start+120*minute,
      onInspect:()=>{},onDetailChange:()=>{}});
    const price = reversal ? 99 : 110;
    const bars = [15,30,60].map(m=>({time:start+(5+m)*minute,open:price,high:price,low:price,close:price,volume:1}));
    document.body.replaceChildren(comparison.panel);
    comparison.panel.open = true;
    comparison.update(reversal ? closed.filter(p=>p.side==='short') : closed,bars,closed);
  },{venue,start,minute,reversal});
  const panel = page.locator('details.exit-comparison');
  await panel.locator('[name=exit-slip]').fill('0');
  async function view() {
    await panel.locator('input[type=file]').setInputFiles({name:'terms.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(spec))});
    const details = panel.locator('.exit-breakdown tbody td details').first();
    await details.locator('summary').filter({hasText:spec.scope}).waitFor({state:'attached'});
    await panel.locator('.exit-breakdown').evaluate(el=>{el.open=true;});
    await details.locator('summary').click();
    return details.innerText();
  }
  const evidence = await view();
  if (reversal) {
    assert.match(evidence,/BULK closed positions/);
    assert.match(evidence,/Original -0.009 USD/);
    assert.ok(evidence.includes('Net ' + (included ? '1' : '0.991') + ' USD'));
    if (included) assert.match(evidence,/Already included in the execution price · Included on fill/);
    spec.side = 'long';
    const withheld = await view();
    assert.match(withheld,/Net — USD/);
    assert.match(await panel.locator('.exit-breakdown tbody tr').first().locator('td').nth(2).innerText(),/\$0\.97/);
  } else if (venue === 'gmtrade') {
    assert.match(evidence,/Net — USD/);
    assert.match(evidence,/exchange, market or side/);
  } else {
    assert.match(evidence,/Price change in quote currency 10 USDC/);
    assert.match(evidence,/Net — USD/);
    spec.fx = [{at:start+20*minute,currency:'USDC',usdPerUnit:'0.8',source:'Dated market quote'}];
    const valued = await view();
    assert.match(valued,/Gross 8 USD/);
    assert.match(valued,/Net 8 USD/);
    assert.match(valued,/0.8 USD\/USDC · 2026-01-01 00:20:00 UTC · Dated market quote/);
  }
}

(async () => {
  const browser = await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const page = await browser.newPage({locale:'en-US'});
    const errors = [];
    page.on('pageerror', error=>errors.push(error.message));
    const origin = 'http://localhost:8765';
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><body></body>'});
      if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(origin);
    for (const venue of ['bulk','pacifica','phoenix','gmtrade']) await check(page,venue);
    await check(page,'bulk',true);
    assert.deepEqual(errors,[]);
    console.log('PASS fixed-entry ledger allocation, included fills, dated USDC and missing pool in Chromium');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
