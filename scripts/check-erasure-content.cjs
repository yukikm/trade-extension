// Exercise the actual isolated content scripts with trusted native row clicks.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const {extension,launchOptions,panelDriver,pauseUntil} = require('./extension-browser.cjs');
const files = require('../extension/manifest.json').content_scripts[0].js;
const url='https://app.bulk.trade/trade/SOL-USD';
(async()=>{
  const browser=await chromium.launch(launchOptions(false));
  try {
    const page=await browser.newPage();
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>route.request().url()===url ? route.fulfill({contentType:'text/html',body:`
      <main style="margin:15px 0 0 450px"><table aria-label="Trade History"><thead><tr><th>Market</th><th>Side</th>
      <th>Quantity</th><th>Entry price</th><th>Exit price</th><th>Order ID</th></tr></thead>
      <tbody><tr><td>BTC-USD</td><td>Long</td><td>2 BTC</td><td>100</td><td id="target">105</td><td>exit-0</td></tr></tbody></table></main>`}) : route.abort());
    await page.goto(url);
    await page.evaluate(()=>{
      const listeners=new Set(), sender={id:'fixture'};
      chrome.storage={local:{get:async()=>({}),set:async()=>{}},onChanged:{addListener(){},removeListener(){}}};
      chrome.runtime={id:sender.id,getURL:p=>'chrome-extension://fixture/'+p,onMessage:{addListener:fn=>listeners.add(fn),removeListener:fn=>listeners.delete(fn)},
        sendMessage:async ({type})=>{
          if(type==='read-venue') return {available:true,context:{venue:'bulk',symbol:'SOL'}};
          if(type==='live-click-history') {
            if(window.delay) await new Promise(resolve=>{window.deliver=resolve;});
            return {ok:true,summary:{count:1,wins:1,net:47,netLabel:'$47.00',
              matched:{net:47,openedAt:1740000000000,closedAt:1740000900000},matchedNetLabel:'$47.00'}};
          }
          return {ok:false};
        }};
      window.notice=markets=>{
        let ack;for(const fn of listeners) fn({type:'account-erased',venue:'bulk',account:'A',markets},sender,r=>{ack=r;});
        return ack;
      };
    });
    for(const file of files) await page.addScriptTag({path:path.join(extension,file)});
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel=await panelDriver(page), row=page.locator('#target');
    const exposed=()=>panel.read(root=>!!root.querySelector('#imported-metrics [aria-label="$47.00"]'));
    await row.click(); await pauseUntil(exposed,10000,'matched private P&L');
    assert.deepEqual(await page.evaluate(()=>notice(['bulk/SOL'])),{invalidated:true});
    assert.equal(await exposed(),true);
    assert.deepEqual(await page.evaluate(()=>notice(['bulk/BTC'])),{invalidated:true});
    assert.equal(await exposed(),false);
    await page.evaluate(()=>{window.delay=true;}); await row.click();
    await page.waitForFunction(()=>!!window.deliver);
    await page.evaluate(()=>{notice(['bulk/BTC']);window.deliver();});
    await page.evaluate(()=>new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve))));
    assert.equal(await exposed(),false);
    assert.equal(await panel.read(root=>!!root.querySelector('#imported-metrics')),false);
    assert.deepEqual(errors,[]);
    console.log('PASS prior and delayed imported P&L cleared in the production panel; unrelated market retained');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
