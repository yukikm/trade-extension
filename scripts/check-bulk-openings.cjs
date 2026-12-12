// Production account form, journal reconciliation and IndexedDB with local BULK responses.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const { readJournal } = require('./history-fixture.cjs');
const owner = '11111111111111111111111111111111', symbol = 'SOL-USD';
const nano = slot => String(BigInt(Date.UTC(2026,11,1) + slot * 1000) * 1000000n);
// The split entry averages 1.5s. After reducing to one lot, add one at 4s.
const weightedOpen = String(BigInt(nano(2)) + 750_000_000n);

async function verify(locale, liquidation = false) {
  const browser = await chromium.launch(launchOptions(false, true, locale));
  try {
    const page = await browser.newPage({ locale });
    page.setDefaultTimeout(6000);
    const ja = locale.startsWith('ja');
    let from = liquidation ? 0 : 1, closed = liquidation, coverage = 'complete';
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === 'http://localhost:8874') {
        if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<main id="journal"></main>'});
        if (/^\/[a-z0-9-]+\.js$/.test(url.pathname))
          return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
      }
      if (url.origin !== 'https://mainnet-api1.bulk.trade') return route.abort();
      if (url.pathname.endsWith('/exchangeInfo')) return route.fulfill({json:[{symbol,sizeDecimals:3,sizeIncrement:'0.001'}]});
      if (!url.pathname.endsWith('/account')) return route.abort();
      const {type,user,startSlot = from} = route.request().postDataJSON();
      assert.equal(user, owner);
      if (type === 'fullAccount') return route.fulfill({json:[{fullAccount:{kind:'MasterEOA',owner,positions:closed ? [] :
        [{symbol,iso:false,size:'2',price:'13',funding:'-0.10',fees:'-0.08',realizedPnl:'2'}]}}]});
      const fills = [[1,true,1,10,'split'],[2,true,1,10,'split'],[3,false,1,12,'reduce'],[4,true,1,16,'increase']];
      if (closed) fills.push([7,false,2,15,'close']);
      const data = type === 'fills' ? fills.filter(([slot]) => slot >= startSlot).map(([slot,isBuy,amount,price,orderIdTaker]) =>
        ({symbol,iso:false,taker:owner,slot,sequence:1,timestamp:nano(slot),amount,price,isBuy,orderIdTaker,reasonCode:0,fee:'-0.02'})) :
        type === 'fundingHistory' ? [{owner,symbol,iso:false,slot:5,sequence:1,timestamp:nano(5),size:'2',payment:'-0.10'}].filter(r => r.slot >= startSlot) :
        type === 'positions' && closed ? [{owner,symbol,iso:false,openTime:weightedOpen,closeTime:nano(7),closeSlot:7,sequence:1,quantity:'2',
          totalVolume:'6',avgOpenPrice:'12',avgClosePrice:'14',fees:'-0.1',funding:'-0.1',realizedPnl:'6'}] : [];
      if (liquidation) {
        // Put the reduction between two independently posted funding balances.
        if (type === 'fills') {
          for (const row of data) {
            if (row.slot >= 3) row.slot += 3;
            if (row.slot === 6) Object.assign(row, { amount: '1.0004', reasonCode: 1, reason: 'liquidation', takerFee: row.fee });
          }
        } else if (type === 'positions') data[0].closeSlot = 10;
        else if (type === 'fundingHistory') {
          data[0].slot = 8;
          data.push(...[5, 7].map(slot => ({...data[0], slot, timestamp: nano(slot === 5 ? 2.5 : 3.5),
            size: slot === 5 ? '2' : '1', payment: '0' })));
        }
      }
      const endSlot = liquidation ? 11 : closed ? 8 : 6;
      return route.fulfill({json:{data,page:{coverage,startSlot,endSlot,asOfSlot:endSlot,hasMore:false,nextCursor:null}}});
    });
    async function journal() {
      await page.goto('http://localhost:8874/');
      await page.evaluate(async () => {
        await (await import('./review-history.js')).refreshStoredHistory();
        (await import('./review-ui.js')).renderReview(document.querySelector('main'), {venue:'bulk'});
      });
    }
    async function account() {
      await page.locator('summary').filter({hasText:ja ? /BULK 公開アドレス/ : /BULK.*Look up history/}).click();
      await page.getByLabel(ja ? 'Solana公開アドレス' : 'Public Solana address').fill(owner);
    }
    async function full() {
      await page.getByRole('button',{name:ja?'履歴を取得':'Load history',exact:true}).click();
      await page.getByRole('button',{name:ja?/約定・資金調達を照合して/:/Verify fills and funding/}).click();
    }
    await journal();
    await account();
    await full();
    if (liquidation) {
      await page.getByText(ja ? /部分清算1件の数量/ : /Verified 1 partial liquidation/).waitFor();
      await journal();
      const stored = await readJournal(page);
      assert.equal(stored.events.find(e => e.liquidation).liquidation.reported, '1.0004');
      assert.equal(stored.syncPoints.length, 0);
      const details = page.locator('table').filter({has:page.getByRole('columnheader', { name:ja ? /決済 UTC/ : /Clos.*UTC/ })});
      await details.getByRole('button').first().click();
      await page.locator('.review-detail').getByText(/1\.0004.*2 → 1/).waitFor();
      assert.deepEqual(errors, []);
      return;
    }
    const gap = page.locator('summary').filter({hasText:ja?'BULK 照合保留の明細・不足範囲':'Unresolved BULK records and coverage'});
    await gap.first().waitFor();
    await page.waitForFunction(async () => (await (await import('./review-history.js')).loadStoredHistory()).bulkGaps.length === 1);
    assert.equal((await readJournal(page)).events.length,0);
    await journal();
    await gap.first().click();
    await page.locator('summary').filter({hasText:ja?/SOL-USD.*開始/:/SOL-USD.*unknown/}).click();
    await page.getByText(/1:1.*split/).waitFor();
    await page.getByText(/5:1.*-0.1/).waitFor();
    from = 0;
    await account();
    await full();
    await page.getByText(ja?/保有中 1 \/ 1件を照合/:/Verified 1 of 1 open positions/).waitFor();
    let file = await readJournal(page);
    assert.equal(file.bulkGaps.length,0);
    assert.equal(file.events.length,5);
    await journal();
    closed = true;
    await account();
    await page.getByRole('button',{name:ja?'差分を照合して取り込む':'Verify and import updates'}).click();
    await page.getByText(ja?/差分を反映しました（追加1件）/:/Updates verified. New records: 1/).waitFor();
    file = await readJournal(page);
    assert.equal(file.events.length,6);
    assert.equal(file.events.at(-1).settlement.fees,'0.1');
    assert.equal(file.events.at(-1).settlement.funding,'0.1');
    coverage = 'unknown';
    await full();
    const notice = page.getByText(ja ? /取得期間の網羅性は未確認です/ : /Coverage of the requested period is unconfirmed/);
    await notice.waitFor();
    await journal();
    await notice.waitFor();
    file = await readJournal(page);
    assert.equal(file.events.length, 6);
    assert.equal(file.syncPoints.length, 0);
    coverage = 'complete';
    await account();
    await full();
    await page.getByRole('button', {name:ja?'差分を照合して取り込む':'Verify and import updates'}).waitFor();
    await notice.waitFor({ state: 'detached' });
    assert.equal((await readJournal(page)).events.length, 6);
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
(async () => {
  for (const language of ['ja-JP','en-US']) {
    await verify(language);
    await verify(language, true);
  }
  console.log('BULK opening, remaining basis, gaps, partial liquidation and settlement in Japanese and English');
})().catch(error => { console.error(error); process.exitCode=1; });
