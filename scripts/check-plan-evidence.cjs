// Exercise the actual dashboard and its IndexedDB in a persistent Chromium profile.
const assert=require('node:assert/strict'), fs=require('node:fs'), os=require('node:os'), path=require('node:path');
const {chromium}=require('playwright');
const {replaceJournal}=require('./history-fixture.cjs');
const {extension,launchOptions}=require('./extension-browser.cjs');
const directory=fs.mkdtempSync(path.join(os.tmpdir(),'perp-saved-evidence-'));
const root='http://localhost:41672',bar=300000,end=Math.floor(Date.now()/bar)*bar;
const times=Array.from({length:100},(_,i)=>end-(100-i)*bar);
async function open(revision) {
  const context=await chromium.launchPersistentContext(directory,launchOptions(false,true,'en-US'));
  await context.route('**/*',route=>{
    const url=new URL(route.request().url()), px=revision===1?100:160;
    if(url.origin===root && /^\/[\w.-]+$/.test(url.pathname)) return route.fulfill({path:path.join(extension,url.pathname.slice(1))});
    if(url.host==='api.geckoterminal.com') {
      const before=(Number(url.searchParams.get('before_timestamp'))+1)*1000;
      const source=before && before<times[0] ? Array.from({length:876},(_,i)=>before-(876-i)*bar) : times;
      return route.fulfill({json:{data:{attributes:{ohlcv_list:source.map(t=>[t/1000,px,px+2,px-2,px+1,100])}}}});
    }
    if(url.host.includes('bulk.trade') && url.pathname.endsWith('/klines')) return route.fulfill({json:
      times.map(t=>[t,px,px+3,px-3,px+2,30])});
    return route.abort();
  });
  const page=await context.newPage();
  page.setDefaultTimeout(8000);
  await page.goto(root+'/dashboard.html?mode=live&venue=bulk&symbol=SOL');
  await page.locator('#save:enabled').waitFor();
  return {context,page};
}
(async()=>{
  let state;
  try {
    state=await open(1);
    const {page}=state;
    await page.locator('#thresholdPct').fill('0');
    await page.selectOption('#holdMinutes','5');
    await page.locator('#historical-costs summary').click();
    const from=times[15], to=end;
    const costs={version:1,venue:'bulk',market:'SOL-USD',symbol:'SOL',scope:'Fixture schedule',source:'Original fee version',
      side:'long',from,to,fundingAtBoundary:'before-trades',funding:[],fx:[],rates:['entry','exit','borrowing'].map(kind=>({
        kind,from,to,perUsd:'0.001',currency:'USD',basis:'published',inPrice:false,source:'Dated rate'}))};
    await page.locator('#historical-costs input[type=file]').setInputFiles({
      name:'rates.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(costs))});
    await page.locator('#historical-costs [role=status]').filter({hasText:'Original fee version'}).waitFor();
    await page.locator('#execution-model > summary').click();
    await page.evaluate(async time=>{
      const {saveCaptures,captureBook}=await import('./public-book-archive.js');
      const {decimal}=await import('./decimal.js');
      const row=captureBook('bulk','SOL',time-1000,[{observedAt:time-1100,fetchedAt:time-500,source:'Fixture native source',
        levels:[[[decimal('99'),decimal(500)]],[[decimal('101'),decimal(500)]]]}]);
      await saveCaptures([row]);
    },times[33]);
    await page.getByRole('button',{name:/Reload archive|記録を再読込/}).click();
    await page.getByText(/Fixture native source/).waitFor();
    await page.locator('#execution-result').getByText(/Recorded public API|公開APIの記録/).waitFor();
    await page.locator('#save').click();
    await page.waitForFunction(async()=> (await (await import('./storage.js')).allPlans()).length===1);
    const held=await page.evaluate(async()=>{
      const {allPlans,removePlan}=await import('./storage.js'), {reproducePlan,unpackEvidence}=await import('./plan-evidence.js');
      const [p]=await allPlans(), src=JSON.parse(await unpackEvidence(p.executionFile));
      const {depth}=await reproducePlan(p);
      await removePlan(p.id);
      return {replay:depth,source:src.rows[0].book.source,status:p.execution.status,basis:p.execution.costBasis};
    });
    assert.deepEqual(held,{replay:'matched',source:'Fixture native source',status:'held',basis:'schedule'});
    const file=JSON.stringify({version:1,venue:'bulk',symbol:'SOL',source:'Synthetic persistent depth',rows:times.map(time=>({
      time,observedAt:time,bids:[['99','100']],asks:[['101','100']],markLow:99,markHigh:103}))});
    await page.locator('#execution-model input[type=file]').setInputFiles({name:'book.json',mimeType:'application/json',buffer:Buffer.from(file)});
    await page.locator('#execution-result strong').waitFor();
    await page.locator('#save').click();
    await page.waitForFunction(async()=> (await (await import('./storage.js')).allPlans()).length===1);
    const saved=await page.evaluate(async()=>{
      const [p]=await (await import('./storage.js')).allPlans();
      return {id:p.id,fingerprint:p.reproduction.market.sha256,evaluated:p.evaluated,depth:p.execution.count};
    });
    assert.ok(saved.evaluated>0 && saved.depth>0);
    await page.locator('#historical-costs input[type=file]').setInputFiles({name:'changed.json',mimeType:'application/json',
      buffer:Buffer.from(JSON.stringify({...costs,source:'Changed fee version'}))});
    await page.locator('#historical-costs [role=status]').filter({hasText:'Changed fee version'}).waitFor();
    await state.context.close();
    state=await open(2);
    await state.page.locator('details').filter({has:state.page.locator('#feeBps')}).locator(':scope > summary').last().click();
    await state.page.locator('#feeBps').fill('27');
    await state.page.locator('[data-page=plans]').click();
    const evidence=state.page.locator('.plan-evidence');
    await evidence.locator('summary').first().click();
    await evidence.getByText(/Replayed the original|当初の数値と対象局面が一致/).waitFor();
    assert.match(await evidence.innerText(),/Original fee version/);
    assert.match(await evidence.innerText(),/Depth\/order replay · matched|板・注文の再試算 · 一致/);
    const verified=await state.page.evaluate(async id=>{
      const {getPlan}=await import('./storage.js'),{reproducePlan}=await import('./plan-evidence.js');
      const p=await getPlan(id),r=await reproducePlan(p);
      return {hash:p.reproduction.market.sha256,oldPrice:r.market.perp[0].open,fee:r.inputs.feeBps,
        count:r.original.evaluated,depth:r.depth};
    },saved.id);
    assert.deepEqual([verified.hash,verified.oldPrice,verified.count,verified.depth],[saved.fingerprint,100,saved.evaluated,'matched']);
    assert.notEqual(Number(verified.fee),27);
    await state.page.evaluate(async id=>{
      const {getPlan,removePlan}=await import('./storage.js');
      window.planFixture=await getPlan(id);
      await removePlan(id);
    },saved.id);
    await evidence.locator('summary').first().click();
    await evidence.locator('summary').first().click();
    await evidence.getByText(/have been deleted|削除済みです/).waitFor();
    const account='frozen-evidence-owner';
    await replaceJournal(state.page,{version:1,startsFlat:true,events:[
      {id:'open',account,symbol:'SOL-USD',venue:'bulk',type:'fill',quantity:1,fee:0,time:times[35]-10*86400000,price:100,side:'buy'},
      {id:'close',account,symbol:'SOL-USD',venue:'bulk',type:'fill',quantity:1,fee:0,time:times[36]-10*86400000,price:103,side:'sell'},
    ]});
    await state.page.goto(root+'/dashboard.html?mode=live&venue=bulk&symbol=SOL');
    await state.page.locator('#similar-stats [data-stat=count]').filter({hasText:'0'}).waitFor();
    await state.page.locator('#similar-backfill').click();
    await state.page.locator('#similar-stats [data-stat=count]').filter({hasText:'1'}).waitFor();
    await state.page.locator('#save').click();
    await state.page.locator('#save-msg:not(:empty)').waitFor();
    const matchedId=await state.page.evaluate(async({account,times,end})=>{
      const {readPlanSimilar,replaySimilarEvidence}=await import('./plan-similar.js'), {addPlan,allPlans}=await import('./storage.js');
      const dashboard=(await allPlans()).find(p=>p.similarSnapshot?.matchedRows?.length)?.similarSnapshot;
      if (!dashboard || replaySimilarEvidence(dashboard)!=='matched' || dashboard.originalSpot.backfill.length!==13)
        throw Error('Dashboard did not retain the original matching window');
      const spot=dashboard.originalSpot.chart;
      const privateFields=await readPlanSimilar({venue:'bulk',symbol:'SOL',side:'long',cutoff:end,data:{spot},account});
      const snapshot=privateFields.similarSnapshot;
      if (!snapshot || replaySimilarEvidence(snapshot)!=='matched' || snapshot.stats.count !== 1 ||
          JSON.stringify(snapshot.matchedRows)!==JSON.stringify(dashboard.matchedRows) ||
          JSON.stringify(snapshot.originalSpot.backfill)!==JSON.stringify(dashboard.originalSpot.backfill)) throw Error('Panel history differs from dashboard');
      await addPlan({...(await allPlans()).find(p=>p.similarSnapshot),id:'other-owners-plan',account:'other-owner',venue:'bulk',symbol:'SOL',mode:'live',time:end,...privateFields});
      window.dispatchEvent(new Event('focus'));
      return snapshot.matchedRows[0].id;
    },{account,times,end});
    assert.equal(typeof matchedId,'string');
    await state.page.locator('[data-page=plans]').click();
    await state.page.waitForFunction(id=>document.querySelector('.plan-similar')?.textContent.includes(id),matchedId);
    const erased=await state.page.evaluate(async account=>{
      const {getPlan}=await import('./storage.js'), {previewErasure,confirmErasure}=await import('./account-erasure.js');
      const scope={venue:'bulk',account};
      await confirmErasure(scope,await previewErasure(scope),[]);
      window.dispatchEvent(new Event('focus'));
      const remaining=await getPlan('other-owners-plan');
      return {erased:remaining.similarEvidenceState, noOwner:!remaining.referenceAccount, noHistory:!remaining.similarSnapshot};
    },account);
    await state.page.waitForFunction(id=>!document.querySelector('.plan-item')?.textContent.includes(id),matchedId);
    assert.deepEqual(erased,{erased:'erased',noOwner:true,noHistory:true});
    console.log('PASS · Dashboard save, Chromium restart, API correction, cost change, original depth file and plan deletion');
  } finally {
    if(state) await state.context.close();
    fs.rmSync(directory,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
