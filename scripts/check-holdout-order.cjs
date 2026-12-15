// Real content UI, service and IndexedDB; the BULK account and public receipts
// are local fixtures. Nothing is sent to an exchange.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {extension, launchOptions, panelDriver, pauseUntil} = require('./extension-browser.cjs');
const origin='https://app.bulk.trade', account='11111111111111111111111111111111';
const ticket='<main style="margin:100px 0 0 50vw"><div id="orderForm"><div><div><input id="size" inputmode="decimal" value="200"></div><div><div><button aria-haspopup="menu">USD</button></div></div></div><label><input type="checkbox">Reduce Only</label><button type="button">Buy / Long</button><button type="button">Sell / Short</button></div></main>';

(async()=>{
  const {holdoutFixture,hour}=await import('../test/fixtures/holdout.js');
  const now=Date.now(), data=holdoutFixture(Math.floor(now/hour)*hour-101*hour);
  // The order panel retains a half-size baseline for saved assessments.
  data.rule.notionals.reverse();
  for (const window of data.orders.windows) window.orders.reverse();
  const browser=await chromium.launch(launchOptions(false));
  try {
    const page=await browser.newPage({locale:'en-US'}), errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      const u=new URL(route.request().url());
      if (u.origin!==origin) return route.abort();
      if (u.pathname==='/trade/SOL-USD') return route.fulfill({contentType:'text/html',body:ticket});
      return /^\/[a-z0-9-]+\.js$/.test(u.pathname) ? route.fulfill({path:path.join(extension,u.pathname.slice(1))}) : route.abort();
    });
    await page.goto(origin+'/trade/SOL-USD');
    await page.clock.setFixedTime(data.rule.evaluationFrom-1000);
    await page.evaluate(async rule=>{
      chrome.i18n={getUILanguage:()=>'en'};
      const {registerAssessmentRule}=await import('/holdout-assessment.js');
      await registerAssessmentRule(JSON.stringify({version:2,rule}),rule);
    },data.rule);
    await page.clock.setFixedTime(now);
    await page.evaluate(async({data,account})=>{
      const listeners=new Set();
      chrome.storage={onChanged:{addListener:f=>listeners.add(f),removeListener:f=>listeners.delete(f)},
        local:{set:async o=>listeners.forEach(f=>f(o,'local'))}};
      const {installAssessment}=await import('/holdout-assessment.js');
      await installAssessment(JSON.stringify(data));
      window.replaceEvidence=async input=>{await installAssessment(JSON.stringify(input));await chrome.storage.local.set({holdoutAssessmentRevision:'updated'});};
      const {createLiveService}=await import('/live-worker.js');
      const service=createLiveService({readLot:async()=>({unit:'SOL',step:'1',rounding:'floor'})});
      let snapshot=null;
      window.orderType='market';
      window.addEventListener('perp-atlas-bulk-wallet-fixture',event=>{
        if (event.detail==null || (event.detail==='assessment-market' && window.orderType==='market')) event.preventDefault();
      });
      chrome.runtime={id:'fixture',getURL:p=>origin+'/'+p,onMessage:{addListener(){},removeListener(){}},
        sendMessage:async({type,draft,id})=>{
          if (type==='read-venue') return {available:true,context:{venue:'bulk',symbol:'SOL',side:'long'}};
          if(type==='live-account-snapshot') {
            snapshot={complete:true,mode:'net',marketId:'SOL-USD',venue:'bulk',account,symbol:'SOL',subaccount:0,pdaIndex:0,
              fetchedAt:Date.now(),validUntil:Date.now()+15000,source:'synthetic account',orders:[],positions:[]};
            return {ok:true,snapshot,identityChannel:'fixture'};
          }
          if(type==='live-estimate') return service.estimate('bulk','1:fixture',draft,'SOL',()=>snapshot);
          if(type==='live-save') return service.save('1:fixture',id,()=>snapshot);
          return {ok:false};
        }};
      for (const file of ['i18n-core','live-direction','live-binding','bulk-guard-form','position-estimate-ui','account-snapshot-ui','panel-layout','content'])
        await import('/'+file+'.js');
    },{data,account});
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel=await panelDriver(page);
    await panel.setUnit('USD');await panel.click('#pick-size');await page.locator('#size').click();
    // This fixture checks the fixed-time exit independently of the default target/stop replay.
    await panel.manage();
    await panel.read(root => {
      root.getElementById('order-rules').open = true;
      root.getElementById('timing-test').open = true;
    });
    await panel.select('exit-mode', 'time');
    await panel.select('signal-mode', 'threshold');
    await panel.simulator();
    await panel.select('source','manual');
    await panel.read((root,account)=>{
      for(const [id,value] of [['manual','100'],['threshold','0.5']]){
        const field=root.getElementById(id);field.value=value;field.dispatchEvent(new Event('input'));
      }
      root.getElementById('position-change').open=true;
      root.getElementById('change-account').open=true;
      root.querySelector('#change-account input[maxlength="44"]').value=account;
    },account);
    await panel.click('Track in this tab');
    const report=()=>panel.read(root=>root.getElementById('order-assessment').textContent);
    try {
      await pauseUntil(async()=> (await report()).includes('Expected P&L from independent evaluation'),15000,'qualified order-panel estimate');
    } catch(error) {
      throw Error(error.message+' · '+await report()+' · '+(await panel.read(root=>root.getElementById('status')?.textContent)??'')+' · '+errors.join(' / '));
    }
    assert.match(await report(),/\$8\.00 \/ \$4\.00/);
    assert.match(await report(),/-\$60\.00 \(10\)/);
    await panel.manage();
    await panel.click('#save');
    const plans=()=>page.evaluate(async()=>(await import('/storage.js')).allPlans());
    await pauseUntil(async()=> (await plans()).length===1);
    assert.deepEqual((await plans())[0].assessment.sizes.map(x=>[x.mean,x.bottomMean]),[['8','-60'],['4','-30']]);
    await page.evaluate(()=>{window.orderType='limit';});
    await pauseUntil(async()=> (await report()).includes('Expected P&L withheld'));
    await page.evaluate(()=>{window.orderType='market';});
    await pauseUntil(async()=> (await report()).includes('Expected P&L from independent evaluation'));
    data.dataset='Corrected fill receipts r2';data.orders.windows[8].orders[0].feeCashUsd=null;
    await page.evaluate(data=>window.replaceEvidence(data),data);
    await pauseUntil(async()=> (await report()).includes('Expected P&L withheld') && (await report()).includes('99 / 100'));
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(async()=> (await plans()).length===2);
    const held=(await plans()).find(p=>p.assessment.status==='held');
    assert.equal(held.assessment.exclusions.order_fees,1);
    assert.ok(held.exits.takeProfit>0 && held.exits.stopLoss<0);
    const replayed=await page.evaluate(async()=>{
      await (await import('/holdout-assessment.js')).removeAssessment('bulk','SOL');
      const {reproducePlan}=await import('/plan-evidence.js');
      return Promise.all((await (await import('/storage.js')).allPlans()).map(async plan=>(await reproducePlan(plan)).assessment?.state));
    });
    assert.deepEqual(replayed,['matched','matched']);
    assert.deepEqual(errors,[]);
    console.log('PASS linked USD order, independent evaluation, correction, held scenarios and saved plans');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
