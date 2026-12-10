// Scoped plan review from the regular journal, including a real terminal
// order reconciliation and a corrected import. All external requests are blocked.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

async function check(locale) {
  const browser = await chromium.launch(launchOptions(false,true,locale));
  try {
    const page = await browser.newPage({locale});
    await page.route('**/*',route=>{
      const url=new URL(route.request().url());
      if(url.origin!=='http://localhost:9211')return route.abort();
      if(url.pathname==='/')return route.fulfill({contentType:'text/html',body:'<main id="journal"></main>'});
      if(!/^\/[a-z0-9-]+\.js$/.test(url.pathname))return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto('http://localhost:9211/');
    await page.evaluate(async ()=>{
      const {scenario,scenarioSettlement}=await import('./analysis.js');
      const {textAmount}=await import('./decimal.js');
      const {parseHistory}=await import('./review.js');
      const {writeReviewHistory}=await import('./click-history.js');
      const {updateBulkOrders}=await import('./bulk-plan-match.js');
      const {renderReview}=await import('./review-ui.js');
      const {reviewPositions}=await import('./review-history.js');
      const {accountKey}=await import('./similar-trades.js');
      const time=Date.UTC(2026,11,1);
      const base={mode:'live',venue:'bulk',account:'owner',symbol:'SOL',side:'long',time,holdMinutes:15,
        dataMode:'live-order',status:'held',inputUnit:'SOL',inputValue:2,notional:200,entryPrice:100,
        takeProfitPrice:110,stopLossPrice:90,slippageBps:0,feeBps:0,carryBpsPerHour:0};
      const a={...base,id:'plan-a',capture:{purpose:'open',rawQuantity:'2',orderType:'limit'}};
      const b={...base,id:'plan-b',inputValue:1,entryPrice:120,notional:120,takeProfitPrice:130,stopLossPrice:110,
        capture:{purpose:'increase',rawQuantity:'1'}};
      const rev={...base,id:'plan-reverse',side:'short',inputValue:2,entryPrice:130,notional:260,takeProfitPrice:120,
        stopLossPrice:140,capture:{purpose:'reverse',rawQuantity:'2'},observation:{account:'owner'}};
      rev.positionComparison={symbol:'SOL',mode:'net',current:{purpose:'reverse',side:'short',unit:'SOL',quantity:'2',
        closed:'1',added:'1',realized:'10',openingFee:'0',openingNotional:'130',exits:Object.fromEntries(Object.entries(
          scenarioSettlement({...rev,notional:130})).map(([k,r])=>[k,{net:textAmount(r.net),exitFee:'0',carry:'0'}]))}};
      const plans=[a,b,rev].map(p=>({...p,exits:scenario(p)}));
      function fill(i,side,quantity,price,fee,orderId,planId,extra) {
        return {type:'fill',id:'1:'+i,time:time+100*i,venue:'bulk',symbol:'SOL-USD',account:'owner',side,quantity,
          price,fee,orderId,planId,...extra};
      }
      const ref=(fillId,quantity)=>({fillId,quantity});
      const events=[fill(1,'buy','0.5','100','0.1','split'), fill(2,'buy','0.5','104','0.1','split'),
        fill(4,'buy','1','120','0.2','add','plan-b'), fill(5,'sell','1','110','0.4','reduce',null,
          {entryAllocations:[ref('1:1','0.5'),ref('1:2','0.5')]}),
        fill(7,'sell','2','130','0.6','flip','plan-reverse'), fill(8,'buy','1','120','0.1','cover')];
      const fee={type:'tradeFee',id:'late-fee',time:time+600,venue:'bulk',symbol:'SOL-USD',account:'owner',amount:'0.7',
        entryAllocations:[{fillId:'1:1',amount:'0.7'}]};
      window.show=async function(version,side='long') {
        const copy=structuredClone(events);
        if(version==='hold')delete copy[3].entryAllocations;
        if(version==='split-reversal')copy.splice(4,1,
          fill(7,'sell','1','130','0.3','flip','plan-reverse'),
          fill(7.5,'sell','1','130','0.3','flip','plan-reverse'));
        if(version!=='first')copy.push(fee);
        const file=parseHistory({version:1,startsFlat:true,events:copy});
        const order={orderId:'split',type:'limit',side:'buy',time:time+300,quantity:'2',filled:'1',
          price:'104',vwap:'102',status:'canceled',slot:'1',sequence:'3'};
        file.bulkOrders=updateBulkOrders([{account:'owner',links:[{planId:a.id,orderId:'split'}]}],'owner',
          {account:'owner',orders:[order],asOf:time+1000,coveredFrom:time-10},plans,file,new Map([['split',true]]));
        const saved=await writeReviewHistory(file);
        const p=reviewPositions(saved).closed.find(p=>p.side===side);
        renderReview(document.querySelector('#journal'),{venue:'bulk',plans,focusTrade:{positionId:p.id,group:accountKey(p),
          asset:p.symbol,revision:saved.revision}});
      };
      await window.show('first');
    });
    const box=page.locator('.review-comparison');
    let text=await box.innerText();
    assert.match(text,/一部約定後に取消|Partially filled · remainder canceled/);assert.match(text,/\$7\.40/);
    await page.evaluate(()=>window.show('later'));
    text=await box.innerText();
    assert.match(text,/\$6\.70/);assert.match(text,/\$9\.50/);assert.match(text,/102/);
    await page.evaluate(()=>window.show('hold'));
    const summary=box.locator('.plan-allocation > details').first().locator(':scope > summary');
    await summary.click();
    const pending=box.locator('.plan-fill-receipt').filter({hasText:/1:5/}).first();
    await pending.locator('summary').click();
    assert.match(await pending.innerText(),/reduce/);assert.match(await pending.innerText(),/0\.4/);
    await page.evaluate(()=>window.show('later','short'));
    text=await box.innerText();
    assert.match(text,/Previous position at this close|旧建玉の決済時損益/);assert.match(text,/\$18\.70/);
    assert.match(text,/\$9\.60/); // Newly opened short earns 10 less 0.3 and 0.1.
    assert.equal(await box.locator('.review-attribution').count(),1);
    await page.evaluate(()=>window.show('split-reversal','short'));
    const separate = await box.innerText();
    assert.match(separate,/Previous position at this close|旧建玉の決済時損益/);
    assert.match(separate,/\$18\.70/); assert.match(separate,/\$9\.60/);
  } finally {await browser.close();}
}
(async()=>{for(const locale of ['ja-JP','en-US'])await check(locale);console.log('Plan allocation: partial cancellation, mixed entries, late costs, unresolved receipts and reversal');})()
  .catch(e=>{console.error(e);process.exitCode=1;});
