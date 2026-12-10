// Exercise the isolated real-replay viewer with clearly labeled synthetic
// receipts. Permissions, private records and a real distribution never enter CI.
import assert from 'node:assert/strict';
import {chromium} from 'playwright';
import {launchOptions} from './extension-browser.cjs';
import {prepareReplay} from './approved-replay/data.mjs';
import {candidateHash,renderTestReplay} from './approved-replay/package.mjs';
import {syntheticReplay,journey} from '../test/fixtures/approved-replay.js';

const data=prepareReplay(syntheticReplay()), html=await renderTestReplay(data,{hash:candidateHash(data),...journey});
const browser=await chromium.launch(launchOptions(false));
try{
  for(const locale of ['ja-JP','en-US']){
    const page=await browser.newPage({locale}), requests=[], errors=[];
    await page.addInitScript(()=>{
      window.walletRequests=0;window.storageRequests=0;
      Object.defineProperty(window,'solana',{get(){window.walletRequests++;throw Error('Unexpected wallet access');}});
      for(const key of ['localStorage','sessionStorage','indexedDB'])
        Object.defineProperty(window,key,{get(){window.storageRequests++;throw Error('Unexpected storage access');}});
    });
    page.on('pageerror',e=>errors.push(e.message));
    await page.route('**/*',route=>{
      requests.push(route.request().url());
      return requests.length===1?route.fulfill({contentType:'text/html',body:html}):route.abort();
    });
    const start=Date.now();
    await page.goto('http://localhost:9473/fixture');
    await page.context().setOffline(true);
    assert.match(await page.locator('h1').innerText(),/合成テスト|Synthetic test/);
    await page.locator('#bar').selectOption('4');
    await page.getByRole('button',{name:/類似|似た取引|similar trades/}).click();
    await page.locator('#size').fill('200.00');
    await page.getByRole('button',{name:/再試算|Recalculate/}).click();
    assert.match(await page.locator('output').innerText(),/17\.00/);
    await page.locator('details').last().locator('summary').click();
    assert.match(await page.locator('details').last().innerText(),/17\.00/);
    assert.ok(Date.now()-start<180000);
    assert.deepEqual(await page.evaluate(()=>[walletRequests,storageRequests]),[0,0]);
    assert.deepEqual(errors,[]);assert.equal(requests.length,1);
    console.log(locale+' · completed the synthetic fixture journey in '+((Date.now()-start)/1000).toFixed(1)+'s; zero subrequests, wallet and storage access');
    await page.close();
  }
}finally{await browser.close();}
