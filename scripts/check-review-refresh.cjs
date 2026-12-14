// Installed extension in a temporary profile. Hold the initial market response
// while a real journal action waits for either its exit bars or the storage lock.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const store = 'perp-review.history.v1';
const start = Date.UTC(2026, 11, 1);
const now = Date.UTC(2026, 11, 9);
const minute = 60_000;
const plan = {
  id: 'plan-a', venue: 'bulk', mode: 'live', dataMode: 'live-order', symbol: 'SOL', side: 'long',
  time: start - minute, savedAt: start - minute, inputUnit: 'SOL', inputValue: 1, notional: 100, entryPrice: 100,
};
const events = [
  [0, 'order-a', 'buy', 1], [1, 'order-b', 'buy', 1], [2, 'close-a', 'sell', 2],
  [60, 'order-c', 'buy', 1], [62, 'close-c', 'sell', 1],
].map(([offset, orderId, side, quantity]) => ({
  type: 'fill', venue: 'bulk', account: 'fixture', symbol: 'SOL-USD', id: 'fill-' + orderId,
  time: start + offset * minute, orderId, side, quantity, fee: '0.01', price: '100',
}));

async function saveWhileLocked(page, action, finishMarket) {
  const journal = page.locator('#review-body');
  const order = journal.getByLabel('入口の注文ID');
  const saved = journal.getByLabel('保存済みの計画');
  await order.selectOption('order-a');
  await saved.selectOption('plan-a');
  // Hold the same Web Lock as a second journal tab editing the local history.
  await page.evaluate(key => new Promise(acquired => {
    navigator.locks.request(key, () => new Promise(release => {
      window.releaseHistory = release;
      acquired();
    }));
  }), store);
  try {
    await journal.getByRole('button', { name: 'この注文と計画を照合して保存' }).click();
    await page.waitForFunction(async key => (await navigator.locks.query()).pending.some(lock => lock.name === key), store);
    if (action === 'order') await order.selectOption('order-b');
    if (action === 'plan') await saved.selectOption('plan-b');
    if (action === 'delete') await page.evaluate(async () => (await import('./storage.js')).removePlan('plan-a'));
    if (action === 'position') await journal.getByRole('button', { name: '2026-12-01 01:02' }).click();
    await finishMarket();
    assert.equal(await order.inputValue(), action === 'position' ? '' : action === 'order' ? 'order-b' : 'order-a');
    if (action === 'keep' || action === 'plan')
      assert.equal(await saved.inputValue(), action === 'keep' ? 'plan-a' : 'plan-b');
  } finally {
    // The queued edit must complete before we inspect storage, even on a rejection.
    await page.evaluate(async key => {
      window.releaseHistory();
      await navigator.locks.request(key, () => {});
    }, store);
  }
  const links = (await readJournal(page)).orderLinks ?? [];
  assert.deepEqual(links.map(link => [link.orderId, link.planId]), action === 'keep' ? [['order-a', 'plan-a']] : [], action);
  if (action === 'delete') {
    await journal.getByText('保存済み計画が見つかりません。').waitFor();
    await page.evaluate(async plan => (await import('./storage.js')).addPlan(plan), plan);
  }
  if (action === 'keep') await journal.locator('.review-comparison').filter({ hasText: '本人が照合した注文 order-a' }).waitFor();
}

async function main() {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(now));
    let market, exits, exitReads = 0;
    const last = now - 5 * minute;
    await context.route('https://**/*', async route => {
      const url = new URL(route.request().url());
      if (url.hostname === 'api.geckoterminal.com')
        return route.fulfill({ json: { data: { attributes: { ohlcv_list: [[last / 1000, 100, 101, 99, 100, 5]] } } } });
      if (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines') return route.abort();
      if (Number(url.searchParams.get('startTime')) === start) {
        exitReads++;
        await exits.promise;
        return route.fulfill({ json: [[start + 30 * minute, 110, 112, 109, 111, 5]] });
      }
      await market.promise;
      await route.fulfill({ json: [[last, 100, 101, 99, 100, 5]] });
    });
    await page.goto(dashboard + '?mode=demo');
    await page.evaluate(async ({ plan, store, events }) => {
      const { addPlan } = await import('./storage.js');
      await addPlan(plan);
      await addPlan({ ...plan, id: 'plan-b' });
      localStorage.setItem(store, JSON.stringify({ version: 1, startsFlat: true, events }));
    }, { plan, store, events });
    for (const action of ['exit', 'switch-hold', 'order', 'plan', 'position', 'delete', 'keep']) {
      market = Promise.withResolvers();
      exits = Promise.withResolvers();
      const finishMarket = async () => {
        market.resolve();
        await page.locator('#status').filter({ hasText: '公開市場 · BULK' }).waitFor();
      };
      try {
        if (action === 'exit') await page.goto(dashboard + '?venue=bulk&symbol=SOL#journal');
        else await page.reload();
        const entry = page.getByRole('button', { name: '2026-12-01 00:02' });
        const review = page.locator('.trade-history .review-detail .fund-host[open] .fund-brief');
        if (action === 'exit') {
          await entry.evaluate(button => button.click());
          assert.equal(await review.count(), 0);
          await entry.locator('xpath=ancestor::tr').locator('td').nth(1).click();
        } else await entry.click();
        await review.waitFor();
        const widget = await review.elementHandle();
        if (action !== 'exit' && action !== 'switch-hold') {
          await saveWhileLocked(page, action, finishMarket);
          continue;
        }
        const hold = page.getByLabel('出口を試す保有時間');
        if (action === 'exit') await hold.selectOption('30');
        const request = context.waitForEvent('request', {predicate:req=>new URL(req.url()).searchParams.get('startTime')===String(start),timeout:8000});
        await page.getByRole('button', { name: 'BULKの出口日の5分足を取得' }).click();
        await request;
        // One day response can also supply a different horizon selected in flight.
        if (action === 'switch-hold') await hold.selectOption('30');
        await finishMarket();
        assert.ok(await widget.evaluate(node => node.isConnected), 'market refresh discarded the selected trade review');
        assert.equal(await entry.getAttribute('aria-expanded'), 'true');
        exits.resolve();
        await page.getByRole('columnheader', { name: '仮想の純損益' }).waitFor();
        assert.equal(await page.getByLabel('出口を試す保有時間').inputValue(), '30');
        assert.equal(exitReads, action === 'exit' ? 1 : 2);
        await page.getByRole('button', { name: '取引履歴に戻る' }).click();
        assert.equal(await review.count(), 0);
        assert.ok(await entry.evaluate(button => button === document.activeElement));
      } finally {
        market.resolve();
        exits.resolve();
      }
    }
    assert.deepEqual(errors, []);
    console.log('PASS installed journal refresh during exit replay and plan linking, including changed orders, plans and positions');
  } finally {
    await context.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
