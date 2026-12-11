// Synthetic settled positions only. Exercise the installed extension's
// account selector, answer edits, deletion fence and AI evidence lifetime.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

(async()=>{
  const browser=await launchInstalled('en-US',['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const {manifest}=await workerInfo(browser, 'en'), page=await browser.newPage();
    page.setDefaultTimeout(5000);
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route(/^https?:/,route=>route.abort());
    const base='chrome-extension://'+manifest.id+'/dashboard.html?venue=bulk&symbol=SOL';
    await page.goto(base+'&mode=demo');
    const events=[];
    for (const account of ['Alice','Bob']) for(let i=0;i<31;i++) {
      const time=Date.UTC(2025,0,1)+(i===30?583:20*i+1)*60000;
      const fill={venue:'bulk',symbol:'SOL-USD',account,type:'fill',quantity:i===30?'2':'1',fee:'0'};
      events.push({...fill,time,id:'open'+i,price:100,side:'buy'},
        {...fill,time:time+60000,id:'close'+i,price:99,side:'sell'});
    }
    await replaceJournal(page,{version:1,startsFlat:true,events});
    await page.goto(base+'#journal');
    const panel=page.locator('[data-reentry]');
    const open=async()=>panel.locator(':scope > summary').click();
    const answer=name=>panel.getByRole('button',{name,exact:true}).click();
    const evidence=()=>page.evaluate(async()=>(await import('./behavior-review.js')).readBehaviorEvidence());
    await open();
    await panel.getByText(/Hypothesis/).waitFor();
    await panel.getByText(/Prior consecutive results on this market losses 30/).waitFor();
    await answer('Applies');
    await panel.getByText(/0\/1 · 0.0%/).waitFor();
    const before=await evidence();
    assert.equal(before.owner.account,'Alice');
    for (const fill of events) {
      if (fill.account==='Alice' && ['open30','close30'].includes(fill.id)) fill.quantity='3';
    }
    await replaceJournal(page,{version:1,startsFlat:true,events});
    await page.reload();
    await open();
    await panel.getByText(/0\/1 · 0.0%/).waitFor();
    assert.equal(await panel.getByRole('button',{name:'Applies',exact:true}).getAttribute('aria-pressed'),'true');
    assert.equal(await panel.getByRole('button',{name:'Delete this answer'}).count(),1);
    const corrected=await evidence();
    assert.equal(corrected.behavior.ratio,'3');
    assert.notEqual(corrected.revision,before.revision);
    const correctPrior=async price=>{
      events.find(e=>e.account==='Alice' && e.id==='close29').price=price;
      await replaceJournal(page,{version:1,startsFlat:true,events});
      await page.reload();
      await open();
      await panel.getByText(/0\/0 · — · Skipped 0/).waitFor();
      await panel.getByText(/earlier answer was for a different hypothesis/).waitFor();
      assert.equal(await panel.locator('[aria-pressed="true"]').count(),0);
      assert.equal(await panel.getByRole('button',{name:'Delete previous answer'}).count(),1);
    };
    await correctPrior(101);
    await panel.getByText(/increase size beyond plan after a win/).waitFor();
    await answer('Does not apply');
    await panel.getByText(/1\/1 · 100.0%/).waitFor();
    const savedAnswers=()=>page.evaluate(async()=>{
      const key='perp-atlas/reentry/["bulk","Alice"]';
      return (await chrome.storage.local.get(key))[key]?.records ?? [];
    });
    const saved=await savedAnswers();
    assert.equal(saved.length,1);
    assert.equal(saved[0].hypothesis,'afterWin');
    await correctPrior(99);
    await panel.getByText(/re-enter early to recover a loss/).waitFor();
    await answer('Delete previous answer');
    await panel.getByRole('button',{name:'Delete previous answer'}).waitFor({state:'detached'});
    assert.deepEqual(await savedAnswers(),[]);
    await answer('Prefer not to answer');
    await panel.getByText(/0\/0 · — · Skipped 1/).waitFor();
    await answer('Delete this answer');
    await panel.getByText(/0\/0 · — · Skipped 0/).waitFor();
    await answer('Applies');
    await panel.getByText(/0\/1 · 0.0%/).waitFor();
    const select=page.locator('[data-review-accounts]');
    await select.selectOption({index:1});
    assert.equal(await evidence(),null);
    await open();
    await panel.getByText(/0\/0 · — · Skipped 0/).waitFor();
    assert.equal((await evidence()).owner.account,'Bob');
    await answer('Does not apply');
    await panel.getByText(/1\/1 · 100.0%/).waitFor();
    await open();
    assert.equal(await evidence(),null);
    const erase=page.locator('#account-erasure');
    await erase.locator('summary').click();
    await erase.locator('input').first().fill('Alice');
    await erase.getByRole('button',{name:'Review data to delete'}).click();
    await erase.getByText('Re-entry answers · 1',{exact:true}).waitFor();
    await erase.getByRole('button',{name:'Delete this account’s data'}).click();
    await erase.getByText('Account data deleted.',{exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(async()=>Object.keys(await chrome.storage.local.get(null))
      .filter(k=>k.startsWith('perp-atlas/reentry/'))),['perp-atlas/reentry/["bulk","Bob"]']);
    assert.deepEqual(errors,[]);
    console.log('PASS local re-entry answers, edits, erasure, account isolation and evidence retirement');
  } finally {await browser.close();}
})().catch(error=>{ console.error(error);process.exitCode=1; });
