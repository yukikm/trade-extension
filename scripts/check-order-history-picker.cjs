// Installed MV3 dashboard, isolated storage and synthetic Pacifica order responses.
// The plan is created through the estimate/save path without a native guard click.
const assert = require('node:assert/strict');
const {launchInstalled,workerInfo,panelDriver,pauseUntil} = require('./extension-browser.cjs');

async function main() {
  const context = await launchInstalled('en-US',['--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']);
  try {
    await workerInfo(context,'en');
    const venue='https://app.pacifica.fi/trade/SOL';
    context.setDefaultTimeout(6000);
    const account = '1'.repeat(32), id='12345678901234567890';
    const row = {account,order_id:id,symbol:'SOL',side:'bid',order_type:'limit',price:'110.00',
      reduce_only:false,initial_amount:'3.0',filled_amount:'1',
      cancelled_amount:'2',order_status:'cancelled'};
    const errors=[], reads=[];
    context.on('weberror',event=>errors.push(event.error().message));
    let data=[row], delayed;
    await context.route(/^https?:/,async route=>{
      const req=route.request(), url=new URL(req.url());
      if (url.href===venue) return route.fulfill({contentType:'text/html',body:`<style>form{margin-left:50vw}</style>
        <header><div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu"
         aria-expanded="false" title="${account}">Account</button></div></header>
        <form id="placeorder-section" onsubmit="return false">
          <div role="group" data-segmented-control="direction"><button type="button" aria-pressed="true">Buy SOL</button>
          <button type="button" aria-pressed="false">Sell SOL</button></div>
          <button type="button" aria-label="Order Type: Limit" aria-haspopup="menu">Limit</button>
          <div><input placeholder="Amount" value="3"><div><span>SOL</span></div></div>
          <div><input placeholder="Price" value="110"><div><span>USD</span></div></div>
          <button type="button" role="switch" aria-label="Reduce Only" aria-checked="false"></button>
          <button type="button" role="switch" aria-label="TP/SL" aria-checked="false"></button>
          <div class="flex"><button type="submit" class="flex-1">Long / Buy</button></div>
        </form>`});
      if(url.origin==='https://api.pacifica.fi' && url.searchParams.get('account')===account &&
         ['/api/v1/positions','/api/v1/orders','/api/v1/orders/twap'].includes(url.pathname))
        return route.fulfill({json:{success:true,data:[],last_order_id:100}});
      if (url.origin!=='https://api.pacifica.fi' || url.pathname!=='/api/v1/orders/history')
        return route.fulfill({status:503,body:'offline'});
      reads.push(url);
      assert.equal(req.method(),'GET');
      assert.equal(url.searchParams.get('account'),account);
      assert.deepEqual([...url.searchParams.keys()].sort(),['account','limit']);
      if(delayed) await delayed;
      await route.fulfill({json:{data,success:true,has_more:false,next_cursor:null}});
    });
    const ticket = await context.newPage();
    await ticket.goto(venue);
    await ticket.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const driver = await panelDriver(ticket);
    await driver.setUnit('SOL');
    await driver.click('#pick-size');
    await ticket.getByPlaceholder('Amount').click();
    await driver.select('source','field');
    await driver.click('#pick-price');
    await ticket.getByPlaceholder('Price').click();
    await driver.read(root=>{
      root.getElementById('position-change').open=true;
      root.getElementById('change-account').open=true;
    });
    await driver.click('Track in this tab');
    await pauseUntil(()=>driver.read(root=>root.querySelector('#position-change').textContent.includes('Positions 0, open orders 0') &&
      !root.querySelector('#save').disabled),6000,'linked account and limit estimate');
    await driver.click('#save');
    await pauseUntil(()=>driver.read(root=>root.getElementById('manage-status').textContent.includes('Plan saved')),6000,'explicit save');
    let page = await driver.openDetail('#saved-plans');
    async function reopen() {
      await driver.closeDetail(page);
      page = await driver.openDetail('#saved-plans');
      await page.locator('.plan-item').waitFor();
    }
    await page.locator('.plan-item').waitFor();
    const read=()=>page.evaluate(async()=>(await (await import('./storage.js')).allPlans())[0]);
    const initial=await read();
    assert.equal(initial.capture,undefined);
    assert.equal(initial.orderIntent.rawQuantity,'3');
    assert.equal(initial.orderIntent.limitPrice,'110');
    row.created_at=initial.time+1;
    row.updated_at=initial.time+2;
    const panel=page.locator('.history-candidates'), select=panel.locator('select');
    const search=panel.getByRole('button',{name:'Load candidates'});
    const attach=panel.getByRole('button',{name:'Recheck and register selection'});
    const open=()=>panel.locator('summary').click();
    await open();
    assert.equal(reads.length,0);
    await search.click();
    await select.waitFor();
    assert.ok(await attach.isDisabled());
    assert.match(await select.textContent(),new RegExp(id));
    await select.selectOption('0');
    assert.deepEqual(await read(),initial);
    data=[{...row,price:'111'}];
    await attach.click();
    await panel.getByText(/incomplete or duplicated/).waitFor();
    assert.deepEqual(await read(),initial);
    data=[row];
    let release;
    delayed=new Promise(resolve=>{release=resolve;});
    const pending = ticket.waitForRequest(req=>req.url().includes('/orders/history'));
    await attach.click();
    await pending;
    await open();
    await select.waitFor({state:'detached'});
    release();
    delayed=null;
    await open();
    await search.click();
    await select.selectOption('0');
    assert.deepEqual(await read(),initial);
    await attach.click();
    const entry=page.locator('.entry-reference summary');
    await entry.waitFor();
    assert.match(await entry.textContent(),new RegExp(id));
    const registered=await read();
    assert.equal(registered.entryReference,id);
    assert.equal(registered.capture,undefined);
    const proof=registered.entryReferenceEvidence;
    assert.deepEqual([proof.createdAt,proof.updatedAt,proof.state,proof.limitPrice,proof.filled],
      [row.created_at,row.updated_at,'partialCancel','110','1']);
    assert.ok(registered.entryReferenceRegisteredAt>=row.created_at);
    assert.equal(reads.length,5);
    await reopen();
    await page.locator('.entry-reference summary').click();
    await page.getByRole('button',{name:'Remove registered ID'}).click();
    await page.locator('.history-candidates').waitFor();
    assert.equal((await read()).entryReference,undefined);
    assert.equal((await read()).entryReferenceEvidence,undefined);
    assert.equal(reads.length,5);
    // Replay an automatically verified acceptance before the later split fill.
    const accepted={...proof,state:'accepted',source:'ticket-notice',activatedAt:initial.time,
      updatedAt:row.created_at,filled:'0',cancelled:'0',remaining:'3'};
    await page.evaluate(async ({accepted,id})=>{
      const {allPlans,replaceEntryReference}=await import('./storage.js');
      await replaceEntryReference((await allPlans())[0],id,()=>true,{...accepted,checkedAt:Date.now()});
    },{accepted,id});
    await reopen();
    const saved=await read();
    await page.getByText(/Order ID from the ticket notification.*Accepted.*Ordered 3 · Filled 0 · Cancelled 0 · Remaining 3 SOL.*Checked at/).waitFor();
    const update=page.getByRole('button',{name:'Update saved order status with Pacifica'});
    await update.click();
    await page.getByText(/Order ID from the ticket notification.*Cancelled after partial fill.*Filled 1 · Cancelled 2 · Remaining 0 SOL/).waitFor();
    const latest=await read(), updated=latest.entryReferenceEvidence;
    assert.equal(updated.source,'ticket-notice');
    assert.equal(updated.activatedAt,accepted.activatedAt);
    assert.equal(updated.registeredAt,saved.entryReferenceRegisteredAt);
    assert.ok(updated.checkedAt>=saved.entryReferenceEvidence.checkedAt);
    assert.notEqual(latest.pacificaOrderRevision,saved.pacificaOrderRevision);
    data=[{...row,order_status:'open',filled_amount:'0',cancelled_amount:'0',updated_at:row.created_at}];
    await update.click();
    await page.getByText(/conflicts with the saved order/).waitFor();
    assert.deepEqual(await read(),latest);
    data=[];
    await update.click();
    await page.getByText(/Latest order status for the registered ID is unverified/).waitFor();
    // An in-flight refresh holding the old revision cannot undo newer proof.
    assert.equal(await page.evaluate(async stale=>{
      const {replaceEntryReference}=await import('./storage.js');
      try { await replaceEntryReference(stale,stale.entryReference,()=>true,stale.entryReferenceEvidence); return false; }
      catch { return true; }
    },saved),true);
    assert.deepEqual(await read(),latest);
    assert.deepEqual(errors,[]);
    console.log('PASS manual estimate to exchange history, recheck, unlink, acceptance through cancellation and stale refresh');
  } finally { await context.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
