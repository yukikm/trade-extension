// Saved-plan controls, durable order receipts and stale-response fences in
// the production dashboard. Only local fixtures are served to Chromium.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {extension,launchOptions}=require('./extension-browser.cjs');
const origin='http://localhost:8771', account='11111111111111111111111111111111';
const time=Date.UTC(2026,6,1), ref='order:40/2/0/5';
(async()=>{
  const browser=await chromium.launch(launchOptions(false,true,'en-US'));
  try {
    const page=await browser.newPage({locale:'en-US'}), errors=[], calls=[];
    let fee='0.2';
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin==='https://perp-api.phoenix.trade' && url.pathname.startsWith('/v1/users/'+account+'/')) {
        calls.push(url.pathname);
        const order={traderPdaIndex:0,traderSubaccountIndex:0,marketSymbol:'SOL',slot:40,slotIndex:2,instructionIndex:0,eventIndex:5,
          userId:1,traderId:1,createdAt:new Date(time).toISOString(),isReduceOnly:false,isStopLoss:false,
          instructionType:'PlaceLimitOrder',intended:{baseQty:'3',side:'buy',isReduceOnly:false},status:'cancelled',
          fillBeforePlacement:null,placedOrder:{side:'buy',eventIndex:5,transactionTimestamp:new Date(time).toISOString(),orderSequenceNumber:42,baseQty:'3'},
          currentOrderState:{side:'buy',orderSequenceNumber:42,baseQty:'3',filledBaseQty:'1',remainingBaseQty:'0',
            releasedBaseQty:'2',orderStatus:'cancelled'}};
        const fill={traderPdaIndex:0,subaccountIndex:0,marketSymbol:'SOL',slot:40,slotIndex:3,instructionIndex:0,eventIndex:5,
          userId:1,traderId:1,baseLotsDelta:'1',tradeType:'limit',fees:fee,price:'10',liquidity:'maker',orderSequenceNumber:42,
          timestamp:new Date(time+100).toISOString()};
        return route.fulfill({json:{data:[url.pathname.endsWith('orders_v2')?order:fill],nextCursor:null,hasMore:false}});
      }
      if(url.origin!==origin) return route.abort();
      if(url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<main></main>'});
      if(!/^\/[a-z0-9-]+\.(js|html|css)$/.test(url.pathname)) return route.abort();
      return route.fulfill({path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(origin+'/');
    await page.evaluate(async ({account,time})=>{
      const {addPlan}=await import('/storage.js');
      await addPlan({id:'native-a',mode:'live',venue:'phoenix',dataMode:'live-order',side:'long',symbol:'SOL',
        subaccount:'PDA 0 / 0',account,time:time-1,status:'no-estimate',inputValue:3,inputUnit:'SOL',capture:{purpose:'open',orderType:'limit',rawQuantity:'3'}});
    },{account,time});
    await page.goto(origin+'/dashboard.html?venue=phoenix&mode=live#plans');
    const card=page.locator('#plan-list article');
    await card.getByText(/confirmation screen does not identify/).waitFor();
    await card.locator('.entry-reference summary').click();
    await card.locator('.entry-reference input').fill(ref);
    await card.getByRole('button',{name:'Register ID'}).click();
    await card.getByRole('button',{name:/Check registered order/}).click();
    await card.getByText(/Cancelled after partial fill/).waitFor({timeout:5000}).catch(async e=>{throw Error(e.message+' '+JSON.stringify({text:await card.textContent(),errors,calls}));});
    assert.match(await card.textContent(),/Ordered 3 · Filled 1 · Cancelled 2 · Remaining 0 SOL/);
    assert.match(await card.textContent(),/40\/3\/5/);
    await page.reload();
    await card.getByText(/Cancelled after partial fill/).waitFor();
    // The independent position settlement arrives after the order evidence.
    await page.evaluate(async ({account,time})=>{
      const {parseHistory}=await import('/review.js'), {writeReviewHistory}=await import('/click-history.js');
      const {loadPhoenixPositions}=await import('/account.js'), {phoenixImport}=await import('/phoenix-import.js');
      const openKey={slot:40,slotIndex:3,eventIndex:5},closeKey={slot:41,slotIndex:0,eventIndex:7};
      const openedAt=new Date(time+100).toISOString(),closedAt=new Date(time+1100).toISOString();
      const summary={userPubkey:account,traderPdaIndex:0,subaccountIndex:0,positionId:'p1',marketSymbol:'SOL',
        side:'long',status:'closed',complete:true,openedAt,closedAt,openKey,closeKey,entrySize:'1',exitSize:'1',
        avgEntryPrice:'10',avgExitPrice:'11',fees:'0.4',fundingPayment:'0',realizedPnl:'1',netPnl:'0.6'};
      const envelope=data=>Response.json({data,nextCursor:null,hasMore:false});
      const positions=await loadPhoenixPositions(account,0,{fetcher:async()=>envelope([summary])});
      const fills=[{...closeKey,action:'close',size:'1',sizeAfter:'0',fees:'0.2',funding:'0',realizedPnl:'1',price:'11',timestamp:closedAt},
        {...openKey,action:'open',size:'1',sizeAfter:'1',fees:'0.2',funding:'0',realizedPnl:'0',price:'10',timestamp:openedAt}];
      const native=await phoenixImport(account,0,positions,{fetcher:async()=>envelope(fills)});
      if (native.positions.length!==1) throw Error('Expected one verified native position');
      await writeReviewHistory({...parseHistory({version:1,startsFlat:true,events:[]}),nativePositions:native.positions});
    },{account,time});
    await page.reload();
    await card.getByRole('button',{name:'Compare with realized P&L'}).waitFor();
    const old=await page.evaluate(async()=>(await import('/storage.js')).getPlan('native-a'));
    await card.locator('.entry-reference summary').click();
    await card.getByRole('button',{name:'Remove registered ID'}).click();
    await card.getByText(/Register an ID before/).waitFor();
    await card.locator('.entry-reference summary').click();
    await card.locator('.entry-reference input').fill(ref);
    await card.getByRole('button',{name:'Register ID'}).click();
    await card.getByRole('button',{name:/Check registered order/}).waitFor();
    assert.equal(await page.evaluate(async stale=>{
      const {storePhoenixOrder,getPlan}=await import('/storage.js');
      try { await storePhoenixOrder(stale,stale.phoenixOrder,()=>true); return false; }
      catch { return !(await getPlan(stale.id)).phoenixOrder; }
    },old),true);
    // Once the reference is reassigned, history is already present. Re-fetch
    // the packet and check that the dashboard reconstructs the same match.
    await card.getByRole('button',{name:/Check registered order/}).click();
    await card.getByRole('button',{name:'Compare with realized P&L'}).waitFor();
    assert.equal(calls.length,4);
    const read=()=>page.evaluate(async()=>(await import('/storage.js')).getPlan('native-a'));
    await page.evaluate(async ()=>{
      const {getPlan,storePhoenixOrder}=await import('/storage.js');
      const plan=await getPlan('native-a');
      await storePhoenixOrder(plan,{...plan.phoenixOrder,source:'ticket-notice',activatedAt:plan.time},()=>true);
    });
    await page.reload();
    await card.getByText(/Order ID from the ticket notification/).waitFor();
    const saved=await read(), update=card.getByRole('button',{name:/Check registered order/});
    fee='0.3';
    await update.click();
    await card.getByText(/Saved data is unchanged/).waitFor();
    assert.deepEqual(await read(),saved);
    fee='0.2';
    await update.click();
    await card.getByText(/Checking order and fill history/).waitFor({state:'hidden'});
    await card.getByText(/Order ID from the ticket notification/).waitFor();
    const latest=await read();
    assert.notEqual(latest.phoenixOrderRevision,saved.phoenixOrderRevision);
    assert.equal(latest.phoenixOrder.activatedAt,saved.time);
    assert.equal(latest.phoenixOrder.source,'ticket-notice');
    assert.deepEqual(latest.phoenixOrder.fills,saved.phoenixOrder.fills);
    assert.deepEqual(errors,[]);
    console.log('Phoenix saved plan, registration, split fill, cancellation, unlink, relink, refresh and contradictory fees.');
  } finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
