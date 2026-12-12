const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {extension,launchOptions}=require('./extension-browser.cjs');

(async()=>{
  const {plan,captured,sig}=await import('./gmtrade-submission-fixture.mjs');
  const saved={...plan,status:'no-estimate',inputValue:2,version:1,asOf:plan.time,
    capture:{...plan.capture,rawQuantity:'2',rules:{timeZone:'UTC'}}};
  const origin='http://localhost:41568', browser=await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const page=await browser.newPage({locale:'en-US'}), errors=[];
    page.on('pageerror',e=>errors.push(e.stack));
    let data=captured({filled:1,terminal:2});
    page.setDefaultTimeout(6500);
    await page.route('**/*',async route=>{
      const url=new URL(route.request().url());
      if(url.origin===origin && /^\/[\w.-]+$/.test(url.pathname))return route.fulfill({path:path.join(extension,url.pathname.slice(1))});
      if(url.origin==='https://api.mainnet-beta.solana.com') {
        const {method,params}=route.request().postDataJSON();
        return route.fulfill({json:{jsonrpc:'2.0',id:1,result:await data.rpc(method,params)}});
      }
      return route.abort();
    });
    const address=origin+'/dashboard.html?mode=live&venue=gmtrade&symbol=SOL';
    await page.goto(address);
    await page.evaluate(async plan=>(await import('./storage.js')).addPlan(plan),saved);
    const open=async()=>{
      await page.goto(address+'#plans');
      await page.reload();
      await page.locator('[data-page=plans]').click();
      const panel=page.locator('#plan-list details').filter({has:page.locator('summary',{hasText:'GMTrade submission result'})});
      await panel.locator('summary').first().click();
      return panel;
    };
    let panel=await open();
    await panel.getByRole('textbox').fill(sig(1));
    await panel.getByRole('button',{name:'Verify order from submission'}).click();
    await page.getByText('GMTrade submission result · Partially filled, remainder canceled').waitFor();
    panel=await open();
    assert.match(await panel.innerText(),/200 \/ 100 \/ 100/);
    // Competing tabs can return the link to its original value while an RPC is pending.
    const races = await page.evaluate(async id => {
      const { getPlan, replaceEntryReference, replaceGmSubmission } = await import('./storage.js');
      const current = () => true;
      const linked = await getPlan(id);
      const receipt = linked.gmSubmission;
      await replaceGmSubmission(linked, null, current);
      const pending = await getPlan(id);
      await replaceEntryReference(pending, receipt.order, current);
      await replaceEntryReference(await getPlan(id), null, current);
      const results = await Promise.allSettled([
        replaceGmSubmission(pending, receipt, current),
        replaceEntryReference(pending, receipt.order, current),
      ]);
      const after = await getPlan(id);
      await replaceGmSubmission(after, receipt, current);
      return { statuses:results.map(result => result.status), linked:!!(after.entryReference || after.gmSubmission) };
    }, saved.id);
    assert.deepEqual(races, { statuses:['rejected', 'rejected'], linked:false });
    // Late competing plans invalidate the displayed outcome as well as writes.
    for(const delta of [1,999,1000]) {
      const result=await page.evaluate(async ({id,delta,other})=>{
        const {addPlan,getPlan,replaceGmSubmission}=await import('./storage.js');
        const target=await getPlan(id);
        await addPlan({...other,id:'native-late',time:target.gmSubmission.time+delta});
        const [attempt]=await Promise.allSettled([replaceGmSubmission(target,target.gmSubmission,()=>true)]);
        return attempt.status;
      },{id:saved.id,delta,other:saved});
      assert.equal(result,delta<1000?'rejected':'fulfilled');
      await page.reload();
      if(delta<1000) {
        await page.getByText('Multiple plans could match. Linking is withheld.').waitFor({state:'attached'});
        assert.equal(await page.getByText(/200 \/ 100 \/ 100/).count(),0);
      } else await page.getByText('GMTrade submission result · Partially filled, remainder canceled').waitFor();
      await page.evaluate(async ()=>(await import('./storage.js')).removePlan('native-late'));
    }
    // Restore the persisted shape written before independently proven fees.
    const legacy = async removeKind => page.evaluate(async ({id,removeKind})=>{
      const {database,getPlan}=await import('./storage.js');
      const stored=await getPlan(id);
      for(const f of stored.gmSubmission.fills) delete f.economics;
      delete stored.gmSubmission.terminal.time;
      delete stored.gmSubmission.terminal.slot;
      if(removeKind) delete stored.capture.orderType;
      const tx=(await database()).transaction('plans','readwrite');
      tx.objectStore('plans').put(stored);
      await new Promise((resolve,reject)=>{tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);});
    },{id:saved.id,removeKind});
    await legacy(false);
    panel=await open();
    assert.match(await panel.innerText(),/Unconfirmed/);
    assert.doesNotMatch(await panel.innerText(),/200 \/ 100 \/ 100/);
    await panel.getByRole('button',{name:'Refresh finalized history'}).click();
    await page.getByText('GMTrade submission result · Partially filled, remainder canceled').waitFor();
    panel=await open();
    data=captured();
    await panel.getByRole('button',{name:'Refresh finalized history'}).click();
    await panel.getByText(/previous finalized evidence/i).waitFor();
    await legacy(true);
    panel=await open();
    assert.match(await panel.innerText(),/Unconfirmed/);
    assert.doesNotMatch(await panel.innerText(),/200 \/ 100 \/ 100/);
    await panel.getByRole('button',{name:'Remove submission link'}).click();
    await page.getByText('GMTrade submission result · Unconfirmed').waitFor();
    assert.deepEqual(errors,[]);
    console.log('PASS saved GMTrade plan, signed submission, partial cancellation, stale refresh, unlink');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
