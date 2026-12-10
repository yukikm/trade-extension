// Render the production journal on a local origin. The two synthetic imports
// come from real RPC-byte decoding and indexer-page parsing of the same fills.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {extension,launchOptions}=require('./extension-browser.cjs');
const {replaceJournal}=require('./history-fixture.cjs');
const {behaviorPositions}=require('./gmtrade-rpc-fixture.cjs');

(async()=>{
  const browser=await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const imports=await behaviorPositions();
    for (const [route,positions] of Object.entries(imports)) {
      const page=await browser.newPage({locale:'en-US'});
      const errors=[];
      page.on('pageerror',e=>errors.push(e.stack));
      const origin='http://localhost:8765';
      await page.route('**/*',request=>{
        const url=new URL(request.request().url());
        if(url.origin!==origin)return request.abort();
        if(url.pathname==='/')return request.fulfill({contentType:'text/html',body:'<!doctype html><main></main>'});
        if(!/^\/[a-z0-9-]+\.js$/.test(url.pathname))return request.abort();
        return request.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
      });
      await page.goto(origin);
      await replaceJournal(page,{version:1,startsFlat:true,events:[],nativePositions:positions});
      await page.evaluate(async()=>{
        await (await import('./review-history.js')).loadStoredHistory();
        const {renderReview}=await import('./review-ui.js');
        renderReview(document.querySelector('main'),{venue:'gmtrade'});
      });
      const panel=page.locator('details.gmtrade-behavior');
      await panel.locator(':scope > summary').click();
      const raised=panel.getByRole('button',{name:'After a win · larger opening size',exact:true});
      assert.deepEqual((await raised.locator('xpath=ancestor::tr').locator('td').allTextContents()).slice(1),['1','+$0.97']);
      await raised.click();
      const current=panel.locator('details').filter({has:page.locator('summary').filter({hasText:'Current position ·'})}).first();
      const prior=panel.locator('details').filter({has:page.locator('summary').filter({hasText:'Previous close ·'})}).first();
      await current.locator(':scope > summary').click();
      await prior.locator(':scope > summary').click();
      await current.getByText(/Opening size 200 USD/).waitFor();
      await prior.getByText(/Opening size 100 USD/).waitFor();
      assert.match(await prior.innerText(),/Opening size 100 USD/);
      assert.match(await current.innerText(),route==='rpc' ? /Solana RPC/ : /GMTrade indexer/);
      assert.match(await current.textContent(),/Reduce|部分決済/);
      assert.match(await prior.textContent(),/9\.98/);
      await panel.getByLabel('Wait after a loss (min)').fill('1');
      const waited=panel.getByRole('button',{name:'After a loss · wait elapsed',exact:true});
      assert.equal(await waited.locator('xpath=ancestor::tr').locator('td').nth(1).innerText(),'2');
      assert.equal(await panel.getByRole('button',{name:'No prior close in imported scope',exact:true}).first()
        .locator('xpath=ancestor::tr').locator('td').nth(1).innerText(),'1');

      const changed=structuredClone(positions).sort((a,b)=>a.openedAt-b.openedAt);
      const [first,second,missing,unknown]=changed;
      // A single position PDA rejects ambiguous overlapping lifecycles during
      // import. Independent PDAs can validly meet without transaction order.
      Object.assign(first,structuredClone(imports.rpc.find(p=>p.id===first.id)));
      first.position=first.account;
      for(const e of first.events)e.position=first.position;
      const open=first.events[0];
      first.nativeId=JSON.stringify([open.store,first.position,open.order,open.slot,open.tradeId]);
      first.id=JSON.stringify(['native','gmtrade',first.account,null,first.nativeId]);
      const last=first.events.at(-1), entry=second.events[0];
      first.closedAt=last.time=second.openedAt;
      last.slot=entry.slot;
      missing.events[0].fees.claimShort.atoms='1';
      missing.tradeNetExact=missing.tradeCostExact=null; missing.tradeHoldReason='claim';
      unknown.events[1].continuous=false;
      unknown.tradeNetExact=unknown.tradeCostExact=null; unknown.tradeHoldReason='history';
      await replaceJournal(page,{version:1,startsFlat:true,events:[],nativePositions:changed});
      await page.evaluate(async()=>{
        await (await import('./review-history.js')).loadStoredHistory();
        (await import('./review-ui.js')).renderReview(document.querySelector('main'),{venue:'gmtrade'});
      });
      await panel.locator(':scope > summary').click();
      for(const name of ['Execution order unknown','Fee or receipt unverified','P&L or opening size unknown']){
        const group=panel.getByRole('button',{name,exact:true}).first();
        await group.click();
        assert.ok(await panel.getByText('Current position ·',{exact:false}).count()>0);
      }
      await panel.getByRole('button',{name:'Execution order unknown',exact:true}).first().click();
      const tied=panel.locator('summary').filter({hasText:'Close with unverified order ·'}).first();
      await tied.click();
      await panel.getByText(/Opening size 100 USD/).waitFor();
      assert.deepEqual(errors,[]);
      await page.close();
      console.log('PASS '+route+' journal behavior, cutoff, opening size and original receipt drilldown');
    }
  } finally {await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
