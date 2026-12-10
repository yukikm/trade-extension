// Record a synthetic public response on the dashboard, restart Chromium using
// the same IndexedDB profile, and verify the replay in the original quote unit.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions, extension } = require('./extension-browser.cjs');
const bar = 300_000, at = Date.UTC(2026, 0, 4, 12), origin = 'http://127.0.0.1:41999';
const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'perp-public-book-'));
const testPage = '<meta charset="utf-8"><details id="panel" open></details>';
const clockScript = ({ clock }) => { Date.now = () => window.fixtureNow ?? clock; };

async function start(clock) {
  const context = await chromium.launchPersistentContext(directory, launchOptions(false));
  try {
    await context.addInitScript(clockScript, { clock });
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) {
        if (url.pathname === '/') return route.fulfill({ contentType:'text/html', body:testPage });
        assert.match(url.pathname, /^\/[\w-]+\.js$/);
        return route.fulfill({ path:path.join(extension,url.pathname.slice(1)),contentType:'text/javascript' });
      }
      assert.equal(url.origin,'https://api.pacifica.fi');
      const symbol = url.searchParams.get('symbol') ?? 'SOL';
      let data;
      if (url.pathname.endsWith('/book')) data={s:symbol,t:clock,l:[[{p:'99',a:'10'}],[{p:'101',a:'10'}]]};
      else if (url.pathname.endsWith('/prices')) data=[{symbol,mark:'100',timestamp:clock,funding:0,next_funding:0}];
      else {
        assert.equal(url.pathname,'/api/v1/kline/mark');
        const start=Number(url.searchParams.get('start_time')), end=Number(url.searchParams.get('end_time'));
        data=[];
        for (let time=start;time<end;time+=bar) data.push({s:symbol,i:'5m',t:time,T:time+bar,o:'100',h:'103',l:'98',c:'101',v:'0'});
      }
      return route.fulfill({headers:{'access-control-allow-origin':'*'},json:{success:true,data}});
    });
    const page = await context.newPage();
    await page.goto(origin);
    await page.evaluate(async ({at,bar}) => {
      const { mountExecution } = await import('./execution-ui.js');
      const { ready } = await import('./i18n.js');
      await ready;
      const data={mode:'live',exchange:'pacifica',symbol:'SOL',perp:[{time:at-bar},{time:at},{time:at+bar}]};
      const draft={side:'long',notional:'9000',compareNotional:'9999',feeBps:0,carryBpsPerHour:0};
      const calc=window.archiveCalculation={draft,sim:{signals:1,missingSpot:0,cases:[{time:at-bar,entryTime:at,exitTime:at+bar}],period:{holdoutStart:at+bar*2}}};
      const view=mountExecution(document.querySelector('#panel'),()=>view(data,calc,at+bar*2,draft));
      view(data,calc,at+bar*2,draft);
    },{at,bar});
    return {context,page};
  } catch(e) { await context.close(); throw e; }
}

(async()=>{
  let state;
  try {
    state=await start(at-4000);
    await state.page.getByRole('button',{name:/Record this market|この市場の板/}).click();
    await state.page.waitForFunction(()=>document.body.innerText.includes('99 / 101 USDC'));
    await state.page.getByRole('button',{name:/Stop recording|記録を停止/}).click();
    await state.context.close();
    state=await start(at+bar-4000);
    await state.page.getByRole('button',{name:/Record this market|この市場の板/}).click();
    await state.page.waitForFunction(()=>/books 2\/3|板 2\/3/.test(document.body.innerText));
    await state.page.getByRole('button',{name:/Stop recording|記録を停止/}).click();
    await state.context.close();
    state=await start(at+bar*2);
    await state.page.getByRole('button',{name:/Reload archive|記録を再読込/}).click();
    await state.page.waitForFunction(()=>/mark candles 3\/3|マーク足 3\/3/.test(document.body.innerText));
    const native=state.page.locator('section input');
    await native.nth(0).fill('100');
    await native.nth(1).fill('200');
    const result=await state.page.locator('#execution-result').innerText();
    assert.match(result,/100 \/ 200 USDC/);
    assert.match(result,/Matched 1\/1|共通 1\/1/);
    assert.equal(await state.page.evaluate(()=>window.archiveCalculation.execution),undefined);
    const counts=await state.page.evaluate(async({at,bar})=>{
      const {readCaptures,saveCaptures}=await import('./public-book-archive.js');
      const rows=await readCaptures('pacifica','SOL',at,at+bar);
      await Promise.all([saveCaptures(rows),saveCaptures(rows)]);
      return (await readCaptures('pacifica','SOL',at,at+bar)).map(r=>[r.book.bids.length, r.mark.low]);
    },{at,bar});
    assert.deepEqual(counts,[[1,'98'],[1,'98']]);
    console.log('PASS · recorded venue snapshots, browser restart, native quote replay, duplicate writes');
  } finally {
    if(state) await state.context.close();
    fs.rmSync(directory,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
