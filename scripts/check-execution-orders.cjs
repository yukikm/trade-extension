// Exercise local JSON selection, case browsing and the saved-plan renderer in
// real Chromium. Only production extension modules and synthetic data are served.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

const time = Date.UTC(2026, 11, 2), bar = 300000;
function dataset() {
  const windows = [0,1,2].map(index => {
    const entryTime = time+4*bar*index, exitTime = entryTime+bar;
    const order = (notional,filled,fee) => {
      const event = (at,price) => ({at,sequence:0,triggerReference:null,quoteUsd:'1',levels:[[price,String(filled)]]});
      return {notionalUsd:String(notional),sizingPriceUsd:'100',type:'market',tick:'1',lot:'1',limit:null,trigger:null,
        deadline:entryTime+2,knownAt:exitTime+1,entries:filled?[event(entryTime,'100')]:[],
        terminal:{at:entryTime+1,filledQuantity:String(filled)},exits:filled?[event(exitTime,['110','106','96'][index])]:[],
        feeCashUsd:fee};
    };
    return {entryTime,exitTime,orders:[order(100,1,'0'),order(200,index===1?0:2,['-2','0',null][index])]};
  });
  return {version:2,venue:'bulk',symbol:'SOL',quote:'USD',side:'long',source:'Synthetic order example',windows};
}
async function check(locale) {
  const browser = await chromium.launch(launchOptions(false,true,locale));
  try {
    const page = await browser.newPage({locale});
    const root = 'http://localhost:8765/';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== new URL(root).origin) return route.abort();
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<details id="panel" open></details><section id="saved"></section>'});
      if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(root);
    const source = dataset();
    await page.evaluate(async ({windows,asOf})=>{
      const {mountExecution,savedExecution}=await import('./execution-ui.js');
      const draft={side:'long',notional:100,compareNotional:200,feeBps:0,carryBpsPerHour:0};
      const calc={sim:{cases:windows.map(({entryTime,exitTime})=>({time:entryTime-300000,entryTime,exitTime})),
        period:{holdoutStart:windows[1].entryTime-300000},signals:windows.length,missingSpot:0},draft};
      const data={mode:'live',exchange:'bulk',symbol:'SOL'};
      function update() {
        refresh(data,calc,asOf,draft);
        const saved=document.querySelector('#saved');
        saved.replaceChildren();
        if (calc.execution) saved.append(savedExecution(JSON.parse(JSON.stringify(calc.execution))));
      }
      const refresh=mountExecution(document.querySelector('#panel'),update);
      update();
    },{windows:source.windows,asOf:time+20*bar});
    await page.locator('input[type=file]').setInputFiles({name:'orders.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify(source))});
    await page.getByText(locale.startsWith('en') ? 'Order fills and exclusions' : '注文の成立状況と除外理由',
      {exact:true}).first().click();
    const details=page.locator('#execution-result details');
    assert.match(await details.innerText(),/100 USD.*1 SOL|100 USD.*0 SOL/);
    const next=details.getByRole('button').last();
    await next.click();
    assert.match(await details.innerText(),/Unfilled|未成立/);
    await next.click();
    assert.match(await details.innerText(),/Fee evidence missing|費用不明/);
    await page.locator('#saved > details > summary').click();
    await page.locator('#saved details details > summary').click();
    assert.match(await page.locator('#saved').innerText(),/2\/3/);
    assert.match(await page.locator('#saved').innerText(),/10 USD/);
    console.log('PASS',locale,'order evidence upload, fills, excluded case and saved order replay');
  } finally { await browser.close(); }
}
(async()=>{for (const locale of ['en-US','ja-JP']) await check(locale);})().catch(error=>{console.error(error);process.exitCode=1;});
