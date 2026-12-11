// Exercise saved native plans, explicit order-ID associations and re-imported
// P&L in the production journal. All exchange inputs are local fixtures.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {extension,launchOptions}=require('./extension-browser.cjs');

(async()=>{
  const browser=await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const page=await browser.newPage({locale:'en-US'}), errors=[];
    page.on('pageerror',e=>{errors.push(e.stack);console.error(e.stack);});
    const origin='http://localhost:8746';
    await page.route('**/*',req=>{
      const url=new URL(req.request().url());
      if(url.origin!==origin)return req.abort();
      if(url.pathname==='/')return req.fulfill({contentType:'text/html',body:'<!doctype html><main></main>'});
      if(!/^\/[a-z0-9-]+\.js$/.test(url.pathname))return req.abort();
      return req.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(origin);
    await page.evaluate(async()=>{
      const {nativeEntryPlan}=await import('./native-plan.js'), {createGuardService}=await import('./guard-evidence.js');
      const {addPlan,allPlans}=await import('./storage.js'), {renderReview}=await import('./review-ui.js');
      const {parseHistory,reconstructPositions}=await import('./review.js');
      const {orderIndex,confirmPlanOrder}=await import('./plan-link.js'), {writeReviewHistory}=await import('./click-history.js');
      const account='1'.repeat(32), at=Date.UTC(2026,11,9,14,59,59), plans=[];
      const params={account,pdaIndex:0,subaccount:0,dailyLimit:'200',lossThreshold:'200',cooldownMs:60000,
        timeZone:'Asia/Tokyo',ruleRevision:'saved-JST',ruleVersion:2};
      const source={cashflows:[{time:at-5000,amount:'-55'},{time:at+1000,amount:'-1000'}],closes:[{time:at-5000,pnl:'-35'}],
        dailyComplete:true,closesComplete:true,coverage:'All account markets'};
      let now=at-1;
      const marker={sourceAt:at,sequence:'1',verified:true};
      const guard=createGuardService({clock:()=>now,
        freshnessPolicies:{bulk:{ttlMs:5000,calibration:'confirmed-replay-fixture'}},
        readHistory:async()=>({...source,historySource:marker}),
        readPosition:async()=>({position:'0',stateSource:marker})});
      now=at;
      const {guardLedger}=await guard('bulk',params);
      const {timedBulkReceipt}=await import('./bulk-receipt.js');
      const ids=['2','3','4','5','6','7'].map(digit=>'1'.repeat(31)+digit);
      for(let i=0;i<6;i++){
        const plan=nativeEntryPlan('bulk',{...params,eventId:crypto.randomUUID(),clickedAt:at+10+i,side:'long',unit:'SOL',
          value:1,rawQuantity:'1',purpose:i===3?'increase':'open',orderType:'limit',clickLedger:guardLedger},null,at+100);
        if (i!==5) plan.bulkReceipt=timedBulkReceipt(plan,{orderId:ids[i],status:'resting',limitPrice:'100',submittedAt:plan.time+1},at+100);
        plans.push(plan);
        await addPlan(plan);
      }
      // All three button actions remain in storage alongside the six eligible entries.
      for (const purpose of ['close','reduce','unknown']) {
        await addPlan(nativeEntryPlan('bulk',{...params,eventId:crypto.randomUUID(),clickedAt:at+20,side:'long',
          unit:'SOL',value:1,rawQuantity:'1',purpose,documentId:'page-1',inputRevision:1,
          confirmation:{route:'bulk.order-button.v1',activation:'click',decision:'pass',observedAt:at}},null,at+100));
      }
      if ((await allPlans()).length !== 9) throw Error('Missing saved button actions');
      const fill=(id,index,side,price,quantity)=>({venue:'bulk',account,symbol:'SOL-USD',orderId:ids['ABCD'.indexOf(id)] ?? id,id,type:'fill',
        time:at+index*60000,side,price:String(price),quantity:String(quantity),fee:'0'});
      const events=[fill('A',1,'buy',100,1),fill('outA',2,'sell',88,1),fill('B',3,'buy',100,1),fill('outB',4,'sell',107,1),
        fill('C',5,'buy',100,1),fill('D',6,'buy',120,1),fill('trimCD',7,'sell',105,1),fill('outCD',8,'sell',115,1)];
      async function publish(price) {
        events[1].price=price;
        const file=parseHistory({version:1,startsFlat:true,events}), positions=reconstructPositions(file), orders=orderIndex(positions);
        file.orderLinks=[];
        for(const [i,id] of ids.slice(0,4).entries()){
          const p=positions.closed.find(p=>p.events.some(e=>e.orderId===id));
          file.orderLinks.push(confirmPlanOrder(plans[i],p,id,orders,file,file.orderLinks));
        }
        await writeReviewHistory(file);
        renderReview(document.querySelector('main'),{venue:'bulk',plans:await allPlans()});
      }
      window.publishCorrection=()=>publish('85');
      await publish('88');
    });
    const panel=page.locator('details.confirmed-replay');
    const open=async()=>{if(!await panel.evaluate(el=>el.open))await panel.locator(':scope > summary').click();};
    await open();
    await panel.getByText(/Target orders/).waitFor();
    assert.match(await panel.innerText(),/Target orders 6 · Matched 4 · Unmatched 2/);
    const either=panel.locator('tbody tr').filter({hasText:'Either (counted once)'});
    const values=()=>either.locator('td').allTextContents();
    assert.deepEqual(await values(),['Either (counted once)','2','0','$0.00','$0.00','4','0']);
    await panel.getByLabel('Settings to simulate').selectOption('custom');
    assert.deepEqual(await values(),['Either (counted once)','2','2','$12.00','$7.00','4','0']);
    const mixed=panel.locator('details').filter({hasText:'Settlement or fees not allocated between entries'}).first();
    await mixed.locator(':scope > summary').click();
    await mixed.getByRole('button',{name:'View associated fills and fees'}).click();
    await page.locator('.review-detail').waitFor();
    await page.evaluate(()=>window.publishCorrection());
    await open();
    await panel.getByLabel('Settings to simulate').selectOption('custom');
    assert.deepEqual(await values(),['Either (counted once)','2','2','$15.00','$7.00','4','0']);
    const proof=panel.locator('details').filter({hasText:'Attributed net P&L -$15.00'}).first();
    await proof.locator(':scope > summary').click();
    assert.match(await proof.innerText(),/Confirmation ledger version.*Read started.*Evidence available.*Day start.*Cooldown coverage from/);
    assert.match(await proof.innerText(),/saved-JST.*200 USD.*Asia\/Tokyo/);
    assert.match(await panel.innerText(),/Self-reported actions appear in the pause journal/);
    assert.deepEqual(errors,[]);
    console.log('PASS confirmation-time ledger, delay across midnight, corrected outcomes and unresolved allocation in journal');
  }finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
