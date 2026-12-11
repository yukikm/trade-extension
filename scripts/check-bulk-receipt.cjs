// Installed extension, synthetic BULK ticket and exchange responses. The page
// has no transaction sender or wallet, and the browser has no network access.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

const launchGuardBrowser = require('./installed-guard-fixture.cjs');
const owner = '1'.repeat(32), oid = '1'.repeat(31) + '2';
const venue = 'https://app.bulk.trade/trade/SOL-USD';

async function ticket(page, scenario) {
  await page.evaluate(({ owner, oid, scenario }) => {
    const scope = document.getElementById('orderForm');
    const buy = document.getElementById('buy'), sell = document.getElementById('sell');
    // Simulate the browser's capture-phase callback. No real socket is opened.
    window.WebSocket = class extends EventTarget {
      static OPEN = 1;
      readyState = 1;
      url = 'wss://mainnet-ws1.bulk.trade/';
      addEventListener(name, fn, options) {
        if (name === 'message') this.deliver = data => {
          if (!options.signal.aborted) fn({ isTrusted: true, data: JSON.stringify(data)
            .replace('"almost-two"', '1.999999999999999999')
            .replace('"almost-id"', '101.000000000000000001') });
        };
        else super.addEventListener(name, fn, options);
      }
    };
    const manager = { account: owner, connectionType: 'trading', status: 'open', postId: 101,
      ws: new WebSocket(), postResolvers: {} };
    const root = { stateNode: {}, memoizedProps: { value: { tradingManager: manager } } };
    root.stateNode.current = root;
    const risk = { owner, positions: {} };
    const modal = { instrumentId: 'SOL-USD', subaccountAddress: null, isOrderConfirmationOpen: false, pendingOrder: null };
    const order = { symbol: 'SOL-USD', baseSymbol: 'SOL', sizeUnit: 'BASE', size: '2', price: '100.00',
      availableMargin: '25', authenticated: true, isLoading: false, isMobileView: false,
      reduceOnly: false, tpslEnabled: false, isBuyMarginInsufficient: false, isSellMarginInsufficient: false };
    window.activations = 0;
    order.onBuy = () => {
      window.activations++;
      order.isLoading = true;
      const id = manager.postId++;
      manager.postResolvers[id] = { sentAt: Date.now() };
      if (scenario === 'concurrent') manager.postId++;
      if (scenario === 'switch') manager.account = oid;
      const rows = scenario === 'rounded' ? [{ filled: { oid, totalSz: 'almost-two', avgPx: 100 } }] : [{ resting: { oid } }];
      if (scenario === 'changed-price') order.price = '101';
      if (scenario === 'batch') rows.push({ resting: { oid } });
      setTimeout(() => {
        if (scenario === 'resolver-replaced') manager.postResolvers[id] = { sentAt: Date.now() };
        if (scenario === 'detached') buy.remove();
        manager.ws.deliver?.({ type: scenario === 'invalid-frame' ? 'action' : 'post',
          id: scenario === 'wrong' ? id - 1 : scenario === 'rounded-id' ? 'almost-id' : id, data: { type: 'action',
          payload: { status: 'ok', response: { type: 'order', data: { statuses: rows } } } } });
        order.isLoading = false;
        window.delivered = true;
      }, 35);
    };
    order.onSell = () => {};
    buy.onclick = order.onBuy;
    buy.__reactProps$fixture = { onClick: order.onBuy };
    sell.__reactProps$fixture = { onClick: order.onSell };
    scope.__reactFiber$fixture = { stateNode: scope, return: root };
    const riskFiber = { memoizedProps: {}, memoizedState: { memoizedState: [
      { isolatedPro: false, accountRisk: risk, crossAccountRisk: risk }, []] },
      child: { memoizedProps: modal }, return: scope.__reactFiber$fixture };
    buy.__reactFiber$fixture = { return: { memoizedProps: order, return: {
      memoizedProps: { activeTab: 'limit', tabs: [] }, return: riskFiber } } };
  }, { owner, oid, scenario });
}

async function run(calibrated) {
  const context = await launchGuardBrowser('en-US', calibrated ? 'bulk' : null);
  try {
    const errors = [];
    context.on('weberror', event => errors.push(event.error().message));
    context.setDefaultTimeout(7000);
    const { manifest } = await workerInfo(context, 'en');
    let placedAt, captured;
    await context.route(/^https?:/, async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.href === venue) return route.fulfill({ contentType: 'text/html', body:
        '<main id="orderForm" style="margin:100px 0 0 50vw"><label>Order size in SOL <input type="number" id="size" value="2"></label><button id="buy">Buy / Long</button><button id="sell">Sell / Short</button></main>' });
      if (url.hostname !== 'mainnet-api1.bulk.trade') return route.abort();
      if (url.pathname.endsWith('/exchangeInfo'))
        return route.fulfill({ json: [{ symbol: 'SOL-USD', sizeDecimals: 3, sizeIncrement: '0.001' }] });
      if (!url.pathname.endsWith('/account')) return route.abort();
      const { type, user } = req.postDataJSON();
      assert.equal(user, owner);
      if (type === 'fullAccount') return route.fulfill({ json: [{ fullAccount: {
        owner, kind: 'MasterEOA', positions: [], openOrders: [] } }] });
      if (type === 'openOrders') return route.fulfill({ json: [{ openOrder: {
        symbol: 'SOL-USD', iso: false, reduceOnly: false, trigger: null, orderId: oid, orderType: 'limit',
        price: '100', size: '2', originalSize: '2', filledSize: '0', vwap: '0', status: 'resting',
        timestamp: String(BigInt(placedAt) * 1000000n) } }] });
      assert.ok(['positions', 'fills', 'fundingHistory', 'orderHistory'].includes(type));
      return route.fulfill({ json: { data: [], page: { startSlot: 0, endSlot: 10, asOfSlot: 10,
        coverage: 'complete', hasMore: false, nextCursor: null } } });
    });
    const review = await context.newPage();
    await review.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const plans = () => review.evaluate(async () => (await import('./storage.js')).allPlans());
    for (const scenario of calibrated ? ['wrong', 'concurrent', 'switch', 'batch', 'rounded', 'changed-price', 'invalid-frame',
      'rounded-id', 'resolver-replaced', 'detached', 'direct'] : ['direct']) {
      const page = await context.newPage();
      await page.goto(venue);
      await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
      await ticket(page, scenario);
      const panel = await panelDriver(page);
      await panel.setUnit('SOL');
      await panel.click('#pick-size');
      await page.locator('#size').click();
      await panel.read(root => { root.getElementById('daily').open = true; });
      await panel.click('#bulk-daily-settings');
      await panel.read((root, owner) => {
        for (const [label, value] of [['Public trading account address', owner], ['Daily loss limit (USD)', '10']]) {
          const field = [...root.querySelectorAll('label')].find(l => l.textContent === label).querySelector('input');
          field.value = value;
          field.dispatchEvent(new Event('input', { bubbles: true }));
        }
      }, owner);
      await panel.click('Enable in this tab');
      const expected = calibrated ? 'Order safeguards · Enabled' : 'This route has no measured freshness limit.';
      await pauseUntil(() => panel.read((root, text) => root.textContent.includes(text), expected), 5000, expected);
      const count = (await plans()).length;
      await page.locator('#buy').click();
      await page.waitForFunction(() => window.delivered);
      assert.equal(await page.evaluate(() => window.activations), 1);
      if (!calibrated) {
        assert.deepEqual(await plans(), [], 'uncalibrated release must pass the native click without saving a plan or receipt');
        return;
      }
      await pauseUntil(async () => (await plans()).length === count + 1, 3000, 'the saved click');
      if (scenario === 'direct') {
        await pauseUntil(async () => (await plans()).some(p => p.bulkReceipt), 3000, 'response ID storage');
        const linked = (await plans()).filter(p => p.bulkReceipt);
        assert.equal(linked.length, 1);
        const {submittedAt, ...receipt} = linked[0].bulkReceipt;
        assert.ok(submittedAt >= linked[0].time);
        assert.deepEqual(receipt, { orderId: oid, status: 'resting', limitPrice: '100', source:'bulk.post.v1' });
        captured = linked[0];
        placedAt = linked[0].time + 1;
      } else {
        assert.ok((await plans()).every(p => !p.bulkReceipt), scenario);
        await review.evaluate(async () => {
          const { allPlans, removePlan } = await import('./storage.js');
          for (const p of await allPlans()) await removePlan(p.id);
        });
      }
      await page.close();
    }
    async function load() {
      await review.reload();
      const summary = review.locator('summary', { hasText: 'BULK · Look up history by public address' });
      await summary.click();
      await review.getByLabel('Public Solana address').fill(owner);
      await review.getByRole('button', { name: 'Load history', exact: true }).click();
      await review.getByRole('button', { name: /Verify fills and funding/ }).click();
      await review.getByText('No verified positions to import this time.').waitFor();
      await review.locator('nav [data-page="plans"]').click();
    }
    await load();
    await review.getByText('BULK · Order ID matched to response', { exact: true }).waitFor();
    assert.equal(await review.getByRole('button', { name: 'Unlink order ID' }).count(), 1);
    // Both a rejected journal write and a late plan transaction abort must
    // preserve the prior receipt and link. Retry with the same rendered card.
    const savedHistory = () => readJournal(review);
    const linkedHistory = await savedHistory();
    for (const failure of ['quota', 'abort']) {
      await review.evaluate(failure => {
        const put = IDBObjectStore.prototype.put;
        IDBObjectStore.prototype.put = function (...args) {
          if (this.name !== 'journalMeta') return put.apply(this, args);
          IDBObjectStore.prototype.put = put;
          if (failure === 'quota') throw new DOMException('fixture', 'QuotaExceededError');
          const request = put.apply(this, args);
          request.addEventListener('success', () => this.transaction.abort());
          return request;
        };
      }, failure);
      await review.getByRole('button', { name: 'Unlink order ID' }).click();
      await review.getByText(failure === 'quota' ? /Not enough local storage/ : /Save interrupted/).waitFor();
      assert.deepEqual(await savedHistory(), linkedHistory);
      assert.deepEqual((await plans())[0].bulkReceipt, captured.bulkReceipt);
    }
    await review.getByRole('button', { name: 'Unlink order ID' }).click();
    await pauseUntil(async () => (await plans()).every(p => !p.bulkReceipt));
    await review.locator('.bulk-order-match select').waitFor();
    assert.equal(await review.getByText(/BULK returned an order ID/).count(), 0);
    await review.locator('nav [data-page="journal"]').click();
    await load();
    await review.locator('.bulk-order-match select').first().waitFor();
    assert.equal(await review.getByRole('button', { name: 'Unlink order ID' }).count(), 0);
    // A manual link created in Trade review before an independent order
    // lookup must also stay removed when a later lookup finds a matching ID.
    await review.evaluate(async plan => {
      const { removePlan, addPlan } = await import('./storage.js');
      await removePlan(plan.id);
      await addPlan(plan);
    }, captured);
    await review.reload();
    await review.getByText(/BULK returned an order ID/).waitFor();
    await review.locator('nav [data-page="journal"]').click();
    const events = ['buy', 'sell'].map((side, i) => ({
      type: 'fill', id: 'manual-' + i, orderId: i ? 'exit' : oid, venue: 'bulk', account: owner,
      symbol: 'SOL-PERP', time: placedAt + i, side, quantity: '2', price: '100', fee: '0',
    }));
    await review.getByLabel('Normalized history JSON').setInputFiles({
      name: 'manual.json', mimeType: 'application/json',
      buffer: Buffer.from(JSON.stringify({ version: 1, startsFlat: true, events })),
    });
    await review.locator('#review-body .review-table button').first().click();
    await review.getByLabel('Entry order ID').selectOption(oid);
    await review.locator('.review-plan').getByLabel('Saved plans').selectOption(captured.id);
    await review.getByRole('button', { name: 'Link order and plan' }).click();
    await review.getByRole('button', { name: 'Unlink order ' + oid + ' from the plan' }).click();
    await review.getByText('Removed the manual order link.').waitFor();
    assert.ok((await plans()).every(p => !p.bulkReceipt && p.ignoreBulkReceipt));
    await load();
    await review.getByText('BULK · Plan unmatched', { exact: true }).waitFor();
    assert.equal(await review.getByRole('button', { name: 'Unlink order ID' }).count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS BULK response, concurrent posts, account switch, ambiguous results, import and persistent unlink.');
  } finally { await context.close(); }
}
// Exercise the serialized native observer directly in Chromium, including
// profiles where enterprise policy disables installation of an unpacked MV3.
async function checkBridge() {
  const {chromium} = require('playwright');
  const {launchOptions} = require('./extension-browser.cjs');
  const {installBulkGuardIdentity} = await import('../extension/bulk-guard.js');
  const {timedBulkReceipt} = await import('../extension/bulk-receipt.js');
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const scenario of ['direct','wrong','concurrent','resolver-replaced']) {
      const page = await browser.newPage();
      await page.route('**/*',route => route.request().url()===venue ? route.fulfill({contentType:'text/html',body:
        '<main id="orderForm"><input id="size" value="2"><button id="buy">Buy / Long</button><button id="sell">Sell / Short</button></main>'}) : route.abort());
      await page.goto(venue);
      await ticket(page,scenario);
      await page.addScriptTag({content:'window.installBulkGuardIdentity='+installBulkGuardIdentity.toString()});
      await page.evaluate(owner=>{
        const channel=crypto.randomUUID(), name='perp-atlas-bulk-wallet-'+channel;
        if (!installBulkGuardIdentity(owner,channel,location.pathname,Date.now()+30000,'0','SOL')) throw Error('No fixture binding');
        window.addEventListener('click',()=>{
          window.clickedAt=Date.now();
          const check=new CustomEvent(name,{cancelable:true,detail:JSON.stringify({side:'long',quantity:'2'})});
          if(window.dispatchEvent(check)) throw Error('Unverified ticket');
          window.addEventListener(name+'-receipt',e=>{window.receipt=JSON.parse(e.detail);},{once:true});
          window.dispatchEvent(new Event(name+'-watch'));
        },{capture:true,once:true});
      },owner);
      await page.locator('#buy').click();
      await page.waitForFunction(()=>window.delivered);
      const {response,clickedAt}=await page.evaluate(()=>({response:window.receipt,clickedAt:window.clickedAt}));
      if (scenario==='direct') {
        const plan={time:clickedAt,venue:'bulk',mode:'live',dataMode:'live-order',symbol:'SOL',inputUnit:'SOL',inputValue:2,side:'long',
          capture:{orderType:'limit',purpose:'open',rawQuantity:'2',limitPrice:'100'}};
        const receipt=timedBulkReceipt(plan,response,Date.now());
        assert.equal(receipt?.source,'bulk.post.v1');
        assert.equal(receipt.orderId,oid);
        assert.ok(receipt.submittedAt>=clickedAt);
      } else assert.equal(response,undefined,scenario);
      await page.close();
    }
    console.log('PASS BULK submission time from the matching activation and exchange response in Chromium');
  } finally { await browser.close(); }
}
(process.argv.includes('--bridge-only') ? checkBridge() : run(false).then(() => run(true))).catch(error => { console.error(error); process.exitCode = 1; });
