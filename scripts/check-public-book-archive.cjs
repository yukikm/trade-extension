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
      const view=mountExecution(document.querySelector('#panel'),()=>view(data,calc,at+bar*2,draft,window.fixtureCosts));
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
    await state.page.evaluate(()=>{window.fixtureCosts={source:'USD schedule',scope:'test'};});
    await native.nth(1).fill('201');
    await state.page.getByText(/USDC建ての自動記録とUSD基準|native USDC book cannot be reconciled/).waitFor();
    assert.equal(await state.page.evaluate(()=>window.archiveCalculation.nativeBookExecution),undefined);
    await state.page.evaluate(()=>{delete window.fixtureCosts;});
    await native.nth(1).fill('200');
    assert.equal(await state.page.evaluate(()=>window.archiveCalculation.nativeBookExecution.count),1);
    const counts=await state.page.evaluate(async({at,bar})=>{
      const {readCaptures,saveCaptures}=await import('./public-book-archive.js');
      const rows=await readCaptures('pacifica','SOL',at,at+bar);
      await Promise.all([saveCaptures(rows),saveCaptures(rows)]);
      return (await readCaptures('pacifica','SOL',at,at+bar)).map(r=>[r.book.bids.length, r.mark.low]);
    },{at,bar});
    assert.deepEqual(counts,[[1,'98'],[1,'98']]);
    // The dashboard's USD draft must not become a USDC budget in the current
    // market metrics, even when the visible book could fill that amount.
    await state.page.evaluate(async () => {
      const {showVenueMetrics} = await import('./venue-metrics.js');
      showVenueMetrics(document.body, 'pacifica', 'SOL', () => window.archiveCalculation.draft);
    });
    await state.page.locator('details').last().locator('summary').click();
    await state.page.getByRole('button',{name:/Get latest public|市場の最新公表値を照会/}).click();
    const comparison = await state.page.locator('.book-impact').innerText();
    assert.match(comparison, /USD.*USDC/);
    assert.doesNotMatch(comparison, /9000|9,000|9999|9,999|平均価格|Average price/);

    // A correction on page one and a 429 on page two leave both the visible
    // and persisted replay on the same previously committed set of marks.
    await state.page.evaluate(async ({at,bar}) => {
      const {readCaptures,saveCaptures} = await import('./public-book-archive.js');
      const {mountBookArchive} = await import('./public-book-archive-ui.js');
      const [entry] = await readCaptures('pacifica','SOL',at,at);
      await saveCaptures([{...entry,time:at+300*bar,mark:undefined}]);
      window.fixtureNow = at + 301*bar;
      const node = (tag, text) => { const el=document.createElement(tag); el.textContent=text ?? ''; return el; };
      const archive = window.longArchive = mountBookArchive(node, () => {});
      archive.box.id = 'long-archive';
      document.body.append(archive.box);
      archive.select({mode:'live',exchange:'pacifica',symbol:'SOL',perp:[{time:at},{time:at+300*bar}]});
    },{at,bar});
    let pages = 0;
    await state.context.route('**/kline/mark?**', async route => {
      const start = Number(new URL(route.request().url()).searchParams.get('start_time'));
      pages++;
      const headers = {'access-control-allow-origin':'*'};
      if(start === at+300*bar) return route.fulfill({status:429,
        headers:{...headers,'Retry-After':'60','Access-Control-Expose-Headers':'Retry-After'},body:''});
      assert.equal(start,at);
      return route.fulfill({headers,json:{success:true,data:[
        {s:'SOL',i:'5m',t:at,T:at+bar,o:'100',h:'120',l:'98',c:'101',v:'0'},
      ]}});
    });
    const archive = state.page.locator('#long-archive');
    await archive.getByRole('button',{name:/Reload archive|記録を再読込/}).click();
    await archive.getByRole('status').filter({hasText:'429'}).waitFor();
    assert.equal(pages,2);
    const stateAfterFailure = await state.page.evaluate(async ({at,bar}) => {
      const {readCaptures,recordedEvidence} = await import('./public-book-archive.js');
      const saved = await readCaptures('pacifica','SOL',at,at);
      return [window.longArchive.evidence(at+bar),recordedEvidence('pacifica','SOL',saved,at+bar)]
        .map(data=>data.rows.get(at).markHigh);
    },{at,bar});
    assert.deepEqual(stateAfterFailure,['103','103']);
    console.log('PASS · recorded venue snapshots, browser restart, native quote replay, duplicate writes');
  } finally {
    if(state) await state.context.close();
    fs.rmSync(directory,{recursive:true,force:true});
  }
})().catch(e=>{console.error(e);process.exitCode=1;});
