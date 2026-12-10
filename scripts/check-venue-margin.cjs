// Production dashboard and source-labelled, synthetic public responses. No account access.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const bar = 300000, end = Math.floor(Date.now()/bar)*bar;
const rows = Array.from({length:80},(_,i)=>[(end-(80-i)*bar)/1000,100,101,99,100,100]);
const docs = fs.readFileSync(path.join(__dirname,'../docs/detail/execution-evidence.md'),'utf8');
const example = JSON.parse([...docs.matchAll(/```json\n([\s\S]*?)\n```/g)].at(-1)[1]);
(async()=>{
  const browser = await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const context = await browser.newContext({locale:'en-US'});
    const root = 'http://127.0.0.1:41998';
    await context.route('**/*',route=>{
      const url = new URL(route.request().url());
      if (url.origin !== root || !/^\/[a-zA-Z0-9_.-]+$/.test(url.pathname)) return route.abort();
      return route.fulfill({path:path.join(extension,url.pathname.slice(1))});
    });
    await context.route('https://api.geckoterminal.com/**',route=>route.fulfill({json:{data:{attributes:{ohlcv_list:rows}}}}));
    await context.route('https://gmtrade-web-backend.gmtrade.xyz/v2/cache/prices/candles?**',
      route=>route.fulfill({json:{tokenSymbol:'SOL',period:'5m',candles:rows.map(r=>r.slice(0,5))}}));
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.goto(root+'/dashboard.html?mode=live&venue=gmtrade&symbol=SOL');
    await page.locator('#save:enabled').waitFor();
    await page.locator('#thresholdPct').fill('0');
    await page.selectOption('#holdMinutes','5');
    await page.locator('#notional').fill('100');
    await page.locator('#compareNotional').fill('200');
    const panel = page.locator('#venue-margin-model');
    await panel.locator('summary').click();
    const entry = rows.map(r=>r[0]*1000).find(t=>new Date(t).getUTCMinutes()===25 && t>rows[0][0]*1000+5*bar);
    const p = example.positions[0], period = p.periods[0];
    Object.assign(p,{entryTime:entry});
    Object.assign(period,{from:entry,until:entry+bar,knownAt:entry+bar,effectiveFrom:entry,effectiveUntil:entry+bar});
    example.positions.push({...p,sizeUsd:String(BigInt(p.sizeUsd)*2n),sizeInTokens:String(BigInt(p.sizeInTokens)*2n)});
    await panel.locator('input').setInputFiles({name:'synthetic.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(example))});
    await panel.locator('table').waitFor();
    assert.match(await panel.innerText(), /Held to deadline\s+1\s+0/);
    assert.match(await panel.innerText(), /Insufficient opening collateral\s+0\s+1/);
    assert.match(await panel.innerText(), /Opening maintenance 5 USD/);
    await page.locator('#compareNotional').fill('100.0');
    await panel.getByText('Choose two distinct notionals and a valid cutoff.').waitFor();
    assert.equal(await panel.locator('table').count(),0);
    await page.locator('#compareNotional').fill('200');
    example.market='BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW';
    // The first size has two contradictory versions of the same interval.
    // Keep the larger size's independent opening-collateral result.
    p.periods=[period,{...period,low:'7000000000000'}];
    await panel.locator('input').setInputFiles({name:'mixed-pool.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(example))});
    await panel.getByText(/SOL\/USD \[WSOL-USDC\]/).waitFor();
    assert.match(await panel.innerText(),/Held to deadline\s+0\s+0/);
    assert.match(await panel.innerText(),/Insufficient opening collateral\s+0\s+1/);
    await page.selectOption('#mode','demo');
    await page.waitForFunction(()=>document.querySelector('#venue-margin-model')?.innerText.includes('withheld'));
    assert.equal(await panel.locator('table').count(),0);
    assert.deepEqual(errors,[]);
    console.log('PASS · GMTrade margin conditions, both notionals, source and mode change on production dashboard in Chromium');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
