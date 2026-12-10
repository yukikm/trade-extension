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
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<div id="costs"></div><details id="panel" open></details><section id="saved"></section>'});
      if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(root);
    const source = dataset();
    await page.evaluate(async ({windows,asOf})=>{
      const {mountExecution,savedExecution}=await import('./execution-ui.js');
      const {costPicker}=await import('./historical-cost-ui.js');
      const {parseCostSchedule,archiveCostSchedule}=await import('./historical-costs.js');
      const draft={side:'long',notional:100,compareNotional:200,feeBps:0,carryBpsPerHour:0};
      const calc={sim:{cases:windows.map(({entryTime,exitTime})=>({time:entryTime-300000,entryTime,exitTime})),
        period:{holdoutStart:windows[1].entryTime-300000},signals:windows.length,missingSpot:0},draft};
      const data={mode:'live',exchange:'bulk',symbol:'SOL'};
      function update() {
        refresh(data,calc,asOf,draft,picker.get());
        const saved=document.querySelector('#saved');
        saved.replaceChildren();
        if (calc.execution) {
          const archived=archiveCostSchedule(picker.get());
          saved.append(savedExecution(JSON.parse(JSON.stringify(calc.execution)),
            archived && parseCostSchedule(JSON.stringify(archived))));
        }
      }
      const picker=costPicker(document.querySelector('#costs'),update);
      const refresh=mountExecution(document.querySelector('#panel'),update);
      update();
    },{windows:source.windows,asOf:time+20*bar});
    const term={from:time,to:time+20*bar,basis:'published',currency:'USD',source:'Synthetic tier',inPrice:false};
    const schedule={version:1,venue:'bulk',market:'SOL-USD',symbol:'SOL',scope:'Tier A',side:'long',source:'Dated costs',
      from:term.from,to:term.to,fundingAtBoundary:'after-trades',funding:[],fx:[],
      rates:[{...term,kind:'entry',perUsd:'-0.01'},{...term,kind:'exit',perUsd:'-0.01'},
        {...term,kind:'borrowing',perUsd:'0'}]};
    await page.locator('#costs input[type=file]').setInputFiles({name:'rates.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify(schedule))});
    await page.locator('#panel input[type=file]').setInputFiles({name:'orders.json',mimeType:'application/json',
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
    assert.match(await page.locator('#execution-result').innerText(), /Order evidence cash flow|注文資料の費用受払/);
    const rows=source.windows.flatMap(({entryTime,exitTime})=>[
      {time:entryTime,observedAt:entryTime,bids:[['99','10']],asks:[['100','10']],markLow:99,markHigh:101},
      {time:exitTime,observedAt:exitTime,bids:[['110','10']],asks:[['111','10']],markLow:109,markHigh:112},
    ]);
    await page.locator('#panel input[type=file]').setInputFiles({name:'depth.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({version:1,venue:'bulk',symbol:'SOL',source:'Books',rows}))});
    const rendered=page.locator('#execution-result');
    await rendered.getByText(/Historical costs by setup|各局面の時点別費用/).click();
    const costDetails=rendered.locator('details details').first();
    await costDetails.locator('summary').click();
    assert.match(await costDetails.innerText(),/7\.9 USD/);
    await page.locator('#saved > details > summary').click();
    await page.locator('#saved').getByText(/Historical costs by setup|各局面の時点別費用/).click();
    const savedCosts=page.locator('#saved details details details').first();
    await savedCosts.locator('summary').click();
    assert.equal(await savedCosts.innerText(),await costDetails.innerText());
    console.log('PASS',locale,'order receipt costs, excluded orders, historical book costs and saved replay');
  } finally { await browser.close(); }
}
(async()=>{for (const locale of ['en-US','ja-JP']) await check(locale);})().catch(error=>{console.error(error);process.exitCode=1;});
