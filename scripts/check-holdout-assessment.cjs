// Exercise file activation, the live dashboard estimate and its immutable saved
// plan using local public-market and historical-order fixtures.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');
const path=require('node:path');
const {launchOptions,extension}=require('./extension-browser.cjs');
(async()=>{
  const {holdoutFixture,hour,bar}=await import('../test/fixtures/holdout.js');
  const now=Date.now(),end=Math.floor(now/bar)*bar,first=Math.floor(now/hour)*hour-101*hour;
  const bundle=holdoutFixture(first);
  const browser=await chromium.launch(launchOptions(false));
  try {
    const page=await browser.newPage({locale:'en-US'}),errors=[];
    page.setDefaultTimeout(10000);
    await page.addInitScript(()=>{ chrome.i18n={getUILanguage:()=>'en-US'}; });

    page.on('pageerror',e=>errors.push(e.message));
    const origin='http://localhost:8484',url=origin+'/dashboard.html';
    let spec;
    await page.route('**/*',async route=>{
      const u=new URL(route.request().url());
      if (u.origin===origin && /^\/[a-zA-Z0-9._/-]+$/.test(u.pathname)) {
        return route.fulfill({path:path.join(extension,u.pathname.slice(1))});
      }
      const bars=Array.from({length:60},(_,i)=>[end-(60-i)*bar,100,101,99,100,10]);
      if (u.host==='api.geckoterminal.com') return route.fulfill({json:{
        meta:{base:{address:spec.token,coingecko_coin_id:spec.coin},quote:{address:spec.counter,coingecko_coin_id:spec.counterCoin}},
        data:{attributes:{ohlcv_list:bars.map(([at,...values])=>[at/1000,...values])}}}});
      if (u.pathname.endsWith('/klines')) return route.fulfill({json:bars});
      return route.abort();
    });
    await page.goto(url+'?mode=demo');
    spec=await page.evaluate(async()=>(await import('./review-markets.js')).reviewMarkets.SOL);
    await page.goto(url+'?venue=bulk&symbol=SOL');
    await page.locator('#save:enabled').waitFor();
    await page.locator('#notional').fill('100'); await page.locator('#compareNotional').fill('200');
    await page.locator('#signalMode').selectOption('threshold');
    await page.locator('#holdMinutes').selectOption('15');
    await page.locator('#thresholdPct').fill('0.5');
    await page.locator('#holdout-assessment > details > summary').click();
    // Advance the browser clock across the independent period. A file's
    // dates cannot establish that the sampler actually registered it first.
    await page.clock.setFixedTime(bundle.rule.evaluationFrom-1000);
    await page.locator('#assessment-rule-file').setInputFiles({
      name:'rule.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({version:2,rule:bundle.rule}))});
    await page.locator('#holdout-assessment [role=status]').filter({hasText:'Rule registered'}).waitFor();
    await page.clock.setFixedTime(now);
    const upload=async data=>page.locator('#assessment-evidence-file').setInputFiles({
      name:'assessment.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(data))});
    await upload(bundle);
    await page.locator('#estimate').filter({hasText:'Independent evaluation mean'}).waitFor();
    await page.locator('#assessment-result summary').click();
    assert.match(await page.locator('#assessment-result').innerText(),/\+\$4.00/);
    assert.match(await page.locator('#assessment-result').innerText(),/-\$60.00/);
    await page.locator('details').filter({has:page.locator('#dailyPnl')}).locator('summary').click();
    await page.locator('#dailyPnl').fill('50');
    const dailyRow = page.locator('#metrics tr').filter({hasText:'Daily P&L after downside'});
    assert.match(await dailyRow.innerText(),/20\.00/);
    assert.match(await dailyRow.innerText(),/-\$10\.00/);
    await page.locator('#save').click();
    await page.getByText('Plan saved.',{exact:true}).waitFor();
    const plans=()=>page.evaluate(async()=>(await import('./storage.js')).allPlans());
    const first=(await plans())[0],original=first.assessment;
    assert.deepEqual([first.dailyProjection.current,first.dailyProjection.comparison],[20,-10]);
    assert.deepEqual(original.sizes.map(s=>s.mean),['4','8']);
    assert.equal(original.registeredAt,bundle.rule.evaluationFrom-1000);
    const conflict=structuredClone(bundle);conflict.rule.minCount=4;
    await upload(conflict);
    await page.locator('#holdout-assessment [role=status]').filter({hasText:'frozen terms differ'}).waitFor();
    assert.equal(await page.locator('#estimate').innerText(),'Independent evaluation mean · Current +$4.00 / Comparison +$8.00');
    bundle.dataset='Corrected receipts r2'; bundle.orders.windows[1].orders[0].feeCashUsd=null;
    await upload(bundle);
    await page.locator('#estimate').filter({hasText:'Expected P&L withheld'}).waitFor();
    await page.locator('#save').click();
    await page.getByText('Plan saved.',{exact:true}).waitFor();
    const all=await plans(), corrected=all.find(p=>p.assessment.dataset===bundle.dataset).assessment;
    assert.equal(corrected.exclusions.order_fees,1);
    assert.equal(corrected.status,'held'); assert.equal(corrected.count,99);
    assert.deepEqual(all.find(p=>p.assessment.digest===original.digest).assessment,original);
    const staleError=await page.evaluate(async oldResult=>{
      const {addPlan}=await import('./storage.js');
      try { await addPlan({id:'late-save',venue:'bulk',symbol:'SOL',mode:'live',assessment:oldResult}); }
      catch(error) { return error.name; }
    },original);
    assert.equal(staleError,'AssessmentChangedError');
    await page.getByRole('button',{name:'Remove data for this market'}).click();
    await page.locator('#holdout-assessment [role=status]').filter({hasText:'No active rule'}).waitFor();
    await page.locator('[data-page=plans]').click();
    await page.getByText('Saved plans',{exact:true}).first().waitFor();
    assert.equal(await page.locator('#plans').getByText('Independent evaluation and frozen criteria',{exact:true}).count(),2);
    for (const saved of await page.locator('#plans .plan-evidence').all()) {
      await saved.locator(':scope > summary').click();
      await saved.getByText(/Original registration, bundle and result matched/).waitFor();
      await saved.getByRole('button',{name:/Download original assessment bundle/}).waitFor();
    }
    await page.locator('[data-page=analysis]').click();
    const late=structuredClone(bundle); late.rule.id+='-retrospective';
    await upload(late);
    await page.locator('#estimate').filter({hasText:'Historical reference only'}).waitFor();
    await page.locator('#assessment-rule-file').setInputFiles({
      name:'late-rule.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify({version:2,rule:late.rule}))});
    await page.locator('#holdout-assessment [role=status]').filter({hasText:'Register before evaluation begins'}).waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS independent live assessment, fixed rule, corrected costs and both saved versions');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
