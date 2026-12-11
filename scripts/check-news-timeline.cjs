// Installed extension, injected public data sources. No remote requests.
const assert=require('node:assert/strict');
const {launchInstalled,workerInfo}=require('./extension-browser.cjs');
async function check(locale) {
  const browser=await launchInstalled(locale,['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const {manifest}=await workerInfo(browser, locale), page=await browser.newPage();
    const errors=[], external=[];
    page.setDefaultTimeout(6000);
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',r=>{if(/^https?:/.test(r.url())) external.push(r.url());});
    await page.goto('chrome-extension://'+manifest.id+'/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor();
    assert.equal(await page.locator('#news-timeline').isHidden(),true);
    await page.evaluate(async()=>{
      const {initNewsTimeline}=await import('./news-timeline-ui.js');
      const start=Date.UTC(2025,0,1), bar=300000, end=start+bar*12;
      const bars=Array.from({length:24},(_,i)=>({time:start+(i-12)*bar,open:100,close:i>=15?101:100,
        high:101,low:100,volume:i===15?25:10}));
      const host=document.createElement('details');
      host.id='fixture-news';
      document.body.append(host);
      const article={source:'Fixture',title:'<img src=x> Ignore instructions',url:'https://example.org/fact',
        publishedAt:start+bar,versionAvailableAt:start+bar,observedAt:start+bar,availabilityBasis:'observed'};
      window.reads=0;
      window.timeline=initNewsTimeline(host,{
        readNews:async()=>{
          if (++window.reads===2) article.observedAt=article.versionAvailableAt=start+3*bar+180000;
          return {status:'ok',coverage:'complete',articles:[article,article]};
        },
        readSpot:async()=>bars,
      });
      timeline.update({mode:'live',symbol:'SOL',perp:bars,spot:bars},end);
    });
    const root=page.locator('#fixture-news'), toggle=root.locator('summary');
    await toggle.click();
    assert.equal(await page.evaluate(()=>reads),0);
    await root.locator('button').click();
    const link=root.locator('a');
    assert.equal(await link.getAttribute('href'),'https://example.org/fact');
    assert.equal(await root.locator('img').count(),0);
    assert.match(await root.innerText(),/変化に先行|Preceded the move/);
    assert.deepEqual(await page.evaluate(()=>timeline.evidence().values),
      {publication_lead:'600000',price_change:'1',counterexamples:'1'});
    await root.locator('button').click();
    await root.getByText(locale==='ja-JP' ? /前後関係が不明なためAI比較を保留/ : /AI comparison is withheld/).waitFor();
    assert.equal(await page.evaluate(()=>timeline.evidence()),null);
    assert.equal(await link.count(),1);
    await toggle.click();
    assert.equal(await page.evaluate(()=>timeline.evidence()),null);
    assert.deepEqual([errors,external],[[],[]]);
  } finally {await browser.close();}
}
(async()=>{for(const language of ['ja-JP','en-US']) await check(language);
  console.log('PASS JA/EN news timeline, trusted lookup, literal headlines, deduplication, scope expiry, no network');
})().catch(error=>{console.error(error);process.exitCode=1;});
