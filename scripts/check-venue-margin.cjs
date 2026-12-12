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
const cross = JSON.parse(fs.readFileSync(path.join(__dirname,'../docs/detail/venue-margin.md'),'utf8').split('```json')[1].split('```')[0]);
const jlp = JSON.parse(fs.readFileSync(path.join(__dirname,'../docs/detail/jupiter-margin.md'),'utf8').split('```json')[1].split('```')[0]);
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
    const { spotSeries } = await import('../extension/spot-series.js');
    await context.route('https://api.geckoterminal.com/**',route=>{
      const pair = Object.values(spotSeries).find(p=>route.request().url().includes('/'+p.pool+'/'));
      if (!pair) return route.abort();
      return route.fulfill({json:{data:{attributes:{ohlcv_list:rows}},meta:{
        base:{address:pair.token,coingecko_coin_id:pair.coin},quote:{address:pair.counter,coingecko_coin_id:pair.counterCoin}}}});
    });
    await context.route('https://gmtrade-web-backend.gmtrade.xyz/v2/cache/prices/candles?**',
      route=>route.fulfill({json:{tokenSymbol:new URL(route.request().url()).searchParams.get('tokenSymbol') || 'SOL',
        period:'5m',candles:rows.map(r=>r.slice(0,5))}}));
    await context.route('https://mainnet-api1.bulk.trade/api/v1/klines?**',
      route=>route.fulfill({json:rows.map(([t,...rest])=>[t*1000,...rest])}));
    await context.route('https://perps-api.jup.ag/v1/pyth/**',route=>route.fulfill({json:{
      s:'ok',symbol:'SOLUSD',resolution:'5',t:rows.map(r=>r[0]),o:rows.map(r=>r[1]),h:rows.map(r=>r[2]),
      l:rows.map(r=>r[3]),c:rows.map(r=>r[4])}}));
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
    const open = async (venue,symbol)=>{
      await page.goto(root+'/dashboard.html?mode=live&venue='+venue+'&symbol='+symbol);
      await page.locator('#save:enabled').waitFor();
      await page.locator('#thresholdPct').fill('0');
      await page.selectOption('#holdMinutes','5');
      await page.locator('#notional').fill('100');
      await page.locator('#compareNotional').fill('200');
      await panel.locator('summary').click();
    };
    const upload = data=>panel.locator('input').setInputFiles({name:'synthetic.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify(data))});
    await open('gmtrade','BTC');
    example.market='Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8';
    example.symbol='BTC';
    example.positions=[p];
    p.periods=[{...period,indexValueSource:'Synthetic value statement',
      lowValueUsd:String(BigInt(period.low)*BigInt(p.sizeInTokens)),highValueUsd:String(BigInt(period.high)*BigInt(p.sizeInTokens))}];
    await upload(example);
    await panel.getByText(/BTC\/USD \[USDC-USDC\]/).waitFor();
    assert.match(await panel.innerText(), /Held to deadline\s+1\s+0/);
    await open('bulk','SOL');
    const pos = cross.positions[0], delta = entry-pos.entryTime;
    pos.entryTime = entry;
    for (const r of pos.periods) {
      for (const k of ['from','until','knownAt','effectiveFrom','effectiveUntil']) r[k] += delta;
      for (const leg of r.legs) leg.at += delta;
      if (r.receipt) r.receipt.at += delta;
    }
    await upload(cross);
    await panel.locator('table').waitFor();
    assert.match(await panel.innerText(),/Partial liquidation withheld\s+1\s+0/);
    assert.match(await panel.innerText(),/Other positions PnL -2 USD/);
    assert.match(await panel.innerText(),/Other positions maintenance 3 USD/);
    assert.match(await panel.innerText(),/Partial liquidation fee 1 USD/);
    assert.match(await panel.innerText(),/Before partial liquidation .*1 SOL/);
    assert.match(await panel.innerText(),/After partial liquidation .*0.6 SOL/);
    assert.doesNotMatch(await panel.innerText(),/Held to deadline/);
    pos.periods[1].receipt.beforeQuantity='2';
    await upload(cross);
    await panel.getByText('Missing point-in-time evidence').waitFor();
    assert.doesNotMatch(await panel.innerText(),/Before partial liquidation|Partial liquidation fee/);
    await open('jupiter','SOL');
    const j = jlp.positions[0];
    for (const r of j.periods)
      for (const k of ['from','until','knownAt','effectiveFrom','effectiveUntil','oracleAt']) r[k] += entry-j.entryTime;
    j.entryTime = entry;
    await upload(jlp);
    await panel.locator('table').waitFor();
    assert.match(await panel.innerText(),/Liquidation threshold reached\s+1\s+0/);
    assert.match(await panel.innerText(),/Reconciled liquidation price 81.08 USD/);
    assert.match(await panel.innerText(),/Borrow fee 0.01 USD/);
    assert.doesNotMatch(await panel.innerText(),/Held to deadline/);
    j.periods[1].liquidationPrice = '81080001';
    await upload(jlp);
    await panel.getByText(/Both sizes observed 0\//).waitFor();
    assert.doesNotMatch(await panel.innerText(),/Reconciled liquidation price|Liquidation threshold reached/);
    assert.deepEqual(errors,[]);
    console.log('PASS · Jupiter threshold and mismatches, GMTrade native margin, cross account reconciliation, partial receipts and mode change in Chromium');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
