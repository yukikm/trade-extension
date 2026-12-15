// Installed MV3, synthetic offline ticket. The exchange serves a single
// confirmation ID, while order details come from an independent history read.
const assert = require('node:assert/strict');
const {launchInstalled,workerInfo,panelDriver,pauseUntil} = require('./extension-browser.cjs');

async function main() {
  const context = await launchInstalled('en-US',['--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']);
  try {
    const {worker}=await workerInfo(context,'en');
    const venue='https://app.pacifica.fi/trade/SOL';
    context.setDefaultTimeout(6000);
    const account = '1'.repeat(32), id='12345678901234567890';
    const row = {account,order_id:id,symbol:'SOL',side:'bid',order_type:'limit',price:'110.00',
      reduce_only:false,initial_amount:'3.0',filled_amount:'1',
      cancelled_amount:'2',order_status:'cancelled'};
    const errors=[], reads=[];
    context.on('weberror',event=>errors.push(event.error().message));
    const data=[row];
    let delayHistory=false, releasePage;
    const delayed=new Promise(resolve=>{releasePage=resolve;});
    await context.route(/^https?:/,async route=>{
      const req=route.request(), url=new URL(req.url());
      if (url.href===venue) return route.fulfill({contentType:'text/html; charset=utf-8',body:`<style>form{margin-left:50vw}</style>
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
        </form>
        <div role="alert">Order accepted · Order ID: 124</div>
        <script>
        window.submits=0;
        document.querySelector('form').onsubmit=e=>{
          e.preventDefault();
          window.submits++;
          window.created=Date.now();
          for (const value of window.noticeIds) {
            const alert=document.createElement('div');
            alert.setAttribute('role','status');
            alert.innerText='Order accepted · Order ID: '+value;
            document.body.append(alert);
          }
        };
        </script>`});
      if(url.origin==='https://api.pacifica.fi' && url.searchParams.get('account')===account &&
         ['/api/v1/positions','/api/v1/orders','/api/v1/orders/twap'].includes(url.pathname))
        return route.fulfill({json:{success:true,data:[],last_order_id:100}});
      if (url.origin!=='https://api.pacifica.fi' || url.pathname!=='/api/v1/orders/history')
        return route.fulfill({status:503,body:'offline'});
      reads.push(url);
      assert.equal(req.method(),'GET');
      assert.equal(url.searchParams.get('account'),account);
      if (delayHistory) {
        await delayed;
        return route.fulfill({json:{data:[{...row,order_id:'99'}],success:true,has_more:true,next_cursor:'next'}});
      }
      assert.deepEqual([...url.searchParams.keys()].sort(),['account','limit']);
      row.created_at=await ticket.evaluate(()=>window.created);
      row.updated_at=row.created_at;
      await route.fulfill({json:{data,success:true,has_more:false,next_cursor:null}});
    });
    const ticket = await context.newPage();
    const read=()=>worker.evaluate(async()=>{
      const db=await new Promise((resolve,reject)=>{
        const req=indexedDB.open('perp-atlas');
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
      });
      try { return await new Promise((resolve,reject)=>{
        const req=db.transaction('plans').objectStore('plans').getAll();
        req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
      }); } finally { db.close(); }
    });
    for(const scenario of ['success','conflict','cancel','stop-during-read']) {
    console.log('Browser case:',scenario);
    delayHistory=scenario==='stop-during-read';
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
      !root.querySelector('#save').disabled),12000,'linked account and limit estimate');

    await driver.read(root=>root.querySelector('#watch-options').open=true);
    await driver.click('#save-watch');
    const status=()=>driver.read(root=>root.querySelector('#watch-status').textContent);
    await pauseUntil(async()=>/Waiting for one/.test(await status()),3000,'armed');
    const count=reads.length;
    await ticket.evaluate(values=>window.noticeIds=values,scenario==='conflict'?[id,'987']:[id]);
    if (scenario==='cancel') await driver.click('#stop-watch');
    await ticket.locator('form button[type=submit]').click();
    assert.equal(await ticket.evaluate(()=>window.submits),1);
    if (scenario==='success') {
      await pauseUntil(async()=>/Result registered/.test(await status()),6000,'registration');
      const [plan]=await read();
      assert.equal(plan.entryReference,id);
      assert.equal(plan.entryReferenceEvidence.state,'partialCancel');
      assert.equal(plan.entryReferenceEvidence.source,'ticket-notice');
      assert.ok(plan.entryReferenceEvidence.activatedAt>=plan.time);
      assert.equal(plan.capture,undefined);
      assert.equal(reads.length,count+1);
    } else if (delayHistory) {
      await pauseUntil(()=>reads.length===count+1,4000,'history in flight');
      await driver.click('#stop-watch');
      await pauseUntil(async()=>/on hold/.test(await status()),2000,'stopped');
      // Let the worker process revocation before the server offers page two.
      await worker.evaluate(()=>new Promise(resolve=>setTimeout(resolve,150)));
      releasePage();
      await worker.evaluate(()=>new Promise(resolve=>setTimeout(resolve,500)));
      assert.equal(reads.length,count+1,'stopping must abort pagination');
      assert.equal((await read()).filter(p=>p.entryReference).length,1);
    } else {
      await pauseUntil(async()=>/on hold/.test(await status()),2000,'hold');
      assert.equal(reads.length,count);
      assert.equal((await read()).filter(p=>p.entryReference).length,1);
    }
    }
    assert.deepEqual(errors,[]);
    console.log('PASS explicit one-shot check, exact ID, partial cancellation, duplicate result and revoked consent');
  } finally { await context.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
