// Exercise order suggestions separately from confirmed links. No wallet or live API.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, launchOptions } = require('./extension-browser.cjs');
const { chromium } = require('playwright');
const { spawn } = require('node:child_process');
const { once } = require('node:events');

const owner = '1'.repeat(32);
const symbol = 'SOL-USD';
const id = n => '1'.repeat(31) + n;
const start = Date.UTC(2026, 11, 1);
const at = slot => start + slot * 100;
const nano = slot => String(BigInt(at(slot)) * 1000000n);
const base = { symbol, iso: false, reduceOnly: false, trigger: null };
const terminal = (n, slot, originalSize) => ({
  ...base, orderId: id(n), side: 'buy', orderType: 'market', tif: 'ioc', price: 0,
  originalSize, executedSize: 0, vwap: 0, status: 'cancelledIoc', slot, timestamp: nano(slot), sequence: 2,
});
const history = [
  terminal(6, 404, 4), terminal(5, 403, 4), terminal(3, 204, 5),
  { ...terminal(2, 104, 2), executedSize: 1, vwap: 13.5 },
];
const resting = {
  ...base, orderId: id(4), orderType: 'limit', tif: 'gtc', price: 11,
  originalSize: 3, size: 3, filledSize: 0, vwap: 0, maker: true, status: 'resting', timestamp: nano(304),
};
const fills = [
  [102, true, '0.25', '12', 2], [104, true, '0.75', '14', 2], [110, false, '1', '16.5', 7],
].map(([slot, isBuy, amount, price, order]) => ({
  slot, sequence: 1, timestamp: nano(slot), iso: false, symbol, taker: owner, maker: id(8),
  isBuy, amount, price, fee: '-0.02', orderIdTaker: id(order), orderIdMaker: id(9),
  reasonCode: 0, reason: 'normal',
}));
const positions = [{
  owner, iso: false, symbol, openTime: nano(102), closeTime: nano(110), closeSlot: 110, sequence: 2,
  totalVolume: '2', quantity: '1', avgOpenPrice: '13.5', avgClosePrice: '16.5',
  realizedPnl: '3', fees: '-0.06', funding: '0',
}];
// The next import must follow the confirmed ID from resting to fully filled.
const later = {
  orderHistory: [{ ...terminal(4, 450, 3), orderType: 'limit', price: 11, tif: 'gtc',
    executedSize: 3, vwap: 11, status: 'filled' }, ...history],
  fills: [
    { ...fills[0], slot: 450, timestamp: nano(450), amount: '3', price: '11', maker: owner,
      taker: id(8), orderIdMaker: id(4), orderIdTaker: id(9) },
    { ...fills[2], slot: 480, timestamp: nano(480), amount: '3', price: '12', orderIdTaker: id('A') },
  ].reverse().concat(fills),
  positions: [{ ...positions[0], openTime: nano(450), closeTime: nano(480), closeSlot: 480,
    totalVolume: '6', quantity: '3', avgOpenPrice: '11', avgClosePrice: '12', fees: '-0.04' }, ...positions],
};

async function seedPlans(page) {
  return page.evaluate(async ({ owner, start }) => {
    const { nativeEntryPlan } = await import('./native-plan.js');
    const { addPlan } = await import('./storage.js');
    const ids = [];
    for (const [offset, value] of [[10, 2], [20, 5], [30, 3], [40, 4]]) {
      const clickedAt = start + offset * 1000, limit = value === 3;
      const estimate = {
        id: crypto.randomUUID(), status: 'held', venue: 'bulk', time: clickedAt - 100,
        asOf: clickedAt - 100, inputUnit: 'SOL', inputValue: value, side: 'long',
        quote: { priceKind: limit ? 'limit-field' : 'ticker', price: limit ? 11 : 13, validUntil: clickedAt + 5000,
          source: limit ? 'Exchange limit price field' : 'BULK public ticker · last trade' },
        thresholdPct: 0.5, evaluated: 0, compareNotional: value * (limit ? 11 : 13) / 2,
        entryPrice: limit ? 11 : 13, notional: value * (limit ? 11 : 13),
        takeProfitPrice: 15, stopLossPrice: limit ? 10 : 12, holdMinutes: 15, feeBps: 100,
        slippageBps: 0, carryBpsPerHour: 0,
        exits: limit ? { takeProfit: 11.22, stopLoss: -3.63 } : { takeProfit: 3.44, stopLoss: -2.5 },
      };
      const plan = nativeEntryPlan('bulk', {
        account: owner, clickedAt, value, rawQuantity: String(value), unit: 'SOL', side: 'long',
        purpose: 'open', orderType: limit ? 'limit' : 'market', eventId: crypto.randomUUID(),
        estimateId: estimate.id, pdaIndex: 0, subaccount: 0,
      }, value <= 3 ? estimate : null, clickedAt);
      await addPlan(plan);
      ids.push(plan.id);
    }
    return ids;
  }, { owner, start });
}

async function verifyAndImport(page, count, partial = false) {
  await page.locator('summary', { hasText: 'BULK · Look up history by public address' }).click();
  await page.getByLabel('Public Solana address').fill(owner);
  await page.getByRole('button', { name: 'Load history', exact: true }).click();
  await page.getByRole('button', { name: /Verify fills and funding/ }).click();
  await page.getByText(partial ? 'Partial BULK response' :
    count ? `${count} / ${count} closed positions verified` : 'No verified positions to import this time.').waitFor();
  await page.locator('nav [data-page="plans"]').click();
}

async function run() {
  const web = process.argv.includes('--web');
  const context = web ? await chromium.launchPersistentContext('', launchOptions(false, true, 'en-US'))
    : await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  let server;
  try {
    const errors = [], requested = new Set();
    let executed = false, orderHistoryAvailable = true, ordersOnly = true, badFill = null;
    let paginatedOrders = false, cursorThrottled = false;
    const orderCursors = [];
    context.on('weberror', event => errors.push(event.error().message));
    context.setDefaultTimeout(8000);
    let origin;
    if (web) {
      server = spawn(process.execPath, [require.resolve('./demo.js')], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
      const [line] = await once(server.stdout, 'data');
      origin = new URL(String(line).trim().split(' ').at(-1)).origin;
    } else {
      origin = 'chrome-extension://' + (await workerInfo(context, 'en')).manifest.id;
    }
    const url = origin + '/dashboard.html?venue=bulk&symbol=SOL#journal';
    await context.route(/^https?:/, route => {
      const request = route.request(), url = new URL(request.url());
      if (url.origin === origin) return route.continue();
      if (url.origin !== 'https://mainnet-api1.bulk.trade') return route.abort();
      if (url.pathname === '/api/v1/exchangeInfo')
        return route.fulfill({ json: [{ symbol, sizeDecimals: 3, sizeIncrement: '0.001' }] });
      if (url.pathname !== '/api/v1/account') return route.abort();
      const { user, type, cursor } = request.postDataJSON();
      assert.equal(user, owner);
      requested.add(type);
      if (type === 'fullAccount')
        return route.fulfill({ json: [{ fullAccount: { kind: 'MasterEOA', owner, positions: [], openOrders: executed ? [] : [resting] } }] });
      if (type === 'openOrders') return route.fulfill({ json: executed ? [] : [{ openOrder: resting }] });
      if (type === 'orderHistory' && !orderHistoryAvailable) return route.fulfill({ status: 503 });
      let data = type === 'fundingHistory' ? [] : ordersOnly ? (type === 'orderHistory' ? [history[2]] : []) :
        (executed ? later : { fills, positions, orderHistory: history })[type];
      assert.ok(data, type);
      const moreOrders = type === 'orderHistory' && paginatedOrders && !cursor;
      if (type === 'orderHistory' && paginatedOrders) {
        orderCursors.push(cursor ?? null);
        if (cursor === 'older' && cursorThrottled) return route.fulfill({ status: 429 });
        data = moreOrders ? data.slice(0, 2) : data.slice(2);
      }
      if (type === 'fills' && badFill)
        data = data.map(f => f.slot === 102 ? { ...f, ...badFill } : f);
      return route.fulfill({ status: type === 'fills' && badFill?.partial ? 206 : 200, json: {
        data, page: { startSlot: 0, endSlot: executed ? 500 : 410, asOfSlot: executed ? 500 : 410,
          coverage: 'complete', hasMore: moreOrders, nextCursor: moreOrders ? 'older' : null },
      } });
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(at(410)));
    await page.goto(url);
    await page.locator('#review-body summary', { hasText: 'BULK · Look up history by public address' }).waitFor();
    // Simulate a worker writing after the dashboard has read its initial plans.
    const [split, cancelled, open, ambiguous] = await seedPlans(page);
    await verifyAndImport(page, 0);
    assert.ok(requested.has('openOrders') && requested.has('orderHistory'));
    const plan = key => page.locator('#plan-list .plan-item').filter({ hasText: key });
    const match = key => plan(key).locator('.bulk-order-match');
    const compare = plan(split).getByRole('button', { name: 'Compare with realized P&L' });
    const confirm = key => match(key).getByRole('button', { name: 'Confirm order ID' });
    const unlink = key => match(key).getByRole('button', { name: 'Unlink order ID' });
    await confirm(cancelled).click();
    await unlink(cancelled).waitFor();
    assert.equal((await readJournal(page)).events.length, 0);
    await unlink(cancelled).click();
    await confirm(cancelled).waitFor();
    ordersOnly = false;
    await page.locator('nav [data-page="journal"]').click();
    await verifyAndImport(page, 1);
    for (const [key, order] of [[split, 2], [cancelled, 3], [open, 4]]) {
      assert.equal(await match(key).locator('select').inputValue(), id(order));
    }
    assert.equal(await compare.count(), 0, 'A suggested ID does not establish execution');
    assert.doesNotMatch(await plan(split).innerText(), /undefined|NaN|Infinity/);
    assert.match(await plan(open).locator('p').first().innerText(), /00:00:30\.000 UTC · Limit \$11\.00/);
    const choices = match(ambiguous).locator('select');
    assert.equal(await choices.inputValue(), '');
    assert.deepEqual((await choices.locator('option').evaluateAll(rows => rows.map(row => row.value))).filter(Boolean).sort(), [id(5), id(6)]);
    assert.ok(await confirm(ambiguous).isDisabled());
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 920 });
      assert.ok(await match(ambiguous).evaluate(box =>
        box.scrollWidth <= box.clientWidth && box.getBoundingClientRect().right <= innerWidth
      ), `Order choices overflow at ${width}px`);
    }

    for (const [key, order] of [[cancelled, 3], [open, 4]]) {
      await confirm(key).click();
      await unlink(key).waitFor();
      assert.ok((await match(key).innerText()).includes(id(order)));
    }
    // Open the journal before a queued write completes. Same-document
    // localStorage writes do not send a storage event to that journal.
    await page.evaluate(() => new Promise(acquired => {
      navigator.locks.request('perp-review.history.v1', () => new Promise(release => {
        window.releaseHistory = release;
        acquired();
      }));
    }));
    try {
      await confirm(split).click();
      await page.waitForFunction(async () => (await navigator.locks.query()).pending.some(l => l.name === 'perp-review.history.v1'));
      await page.locator('nav [data-page="journal"]').click();
      await page.getByRole('cell', { name: 'Unlinked', exact: true }).waitFor();
    } finally {
      await page.evaluate(() => window.releaseHistory());
    }
    await page.getByRole('cell', { name: 'Linked', exact: true }).waitFor();
    await page.locator('nav [data-page="plans"]').click();
    await unlink(split).waitFor();
    assert.ok((await match(split).innerText()).includes(id(2)));
    assert.match(await match(cancelled).innerText(), /Canceled without fills · Filled 0 \/ 5 SOL/);
    assert.match(await match(open).innerText(), /Open · unfilled · Filled 0 \/ 3 SOL/);
    assert.match(await match(split).innerText(), /Partially filled · remainder canceled · Filled 1 \/ 2 SOL · Unfilled 1 SOL/);
    for (const key of [cancelled, open])
      assert.equal(await plan(key).getByRole('button', { name: /Compare with realized|View fills/ }).count(), 0);
    await page.reload();
    await compare.click();
    const detail = page.locator('.review-detail .review-comparison');
    await detail.getByText(/Realized net P&L \$2\.94/).waitFor();
    assert.ok((await detail.innerText()).includes(split));
    assert.match(await detail.innerText(), /Entry · 2 fills/);
    assert.match(await detail.innerText(), /Matched by confirmed order ID/);
    assert.doesNotMatch(await detail.innerText(), /Check open and canceled orders/);
    assert.deepEqual(await detail.locator('tbody tr').nth(0).locator('td').allTextContents(), ['Quantity (SOL)', '2', '1', '-1']);
    assert.deepEqual(await detail.locator('tbody tr').nth(2).locator('td').allTextContents(),
      ['Entry price / weighted avg.', '$13.00', '$13.50', '+$0.50']);

    // A liquidation or self-trade may reconstruct a round trip but must not
    // certify an entry. Contradictory fee receipts must hold the entire market
    // and leave previously verified events unchanged, just like a partial feed.
    for (badFill of [{ reasonCode: 1, reason: 'liquidation' },
      { maker: owner, orderIdMaker: id(2) }, { takerFee: '-0.04' }, { partial: true, fee: '-1' }]) {
      const events = async () => (await readJournal(page)).events;
      const before = await events();
      await verifyAndImport(page, badFill.takerFee ? 0 : 1, badFill.partial);
      if (badFill.partial || badFill.takerFee) assert.deepEqual(await events(), before);
      if (badFill.takerFee) {
        const { bulkGaps } = await readJournal(page);
        assert.deepEqual(bulkGaps.map(g => [g.account, g.symbol, g.reason]), [[owner, symbol, 'receipts']]);
      }
      await unlink(split).waitFor();
      assert.equal(await compare.count(), 0, JSON.stringify(badFill));
      await page.locator('nav [data-page="journal"]').click();
    }
    badFill = null;
    executed = true;
    await page.clock.setFixedTime(new Date(at(500)));
    await verifyAndImport(page, 2);
    assert.deepEqual((await readJournal(page)).bulkGaps, [], 'matching fee receipts resolve the held market');
    await plan(open).getByRole('button', { name: 'Compare with realized P&L' }).click();
    await detail.getByText(/Realized net P&L \$2\.96/).waitFor();
    assert.ok((await detail.innerText()).includes(open));
    // Losing just the order feed must suspend comparisons without dropping
    // the local choices. A fresh successful import restores them.
    orderHistoryAvailable = false;
    await verifyAndImport(page, 2);
    await match(split).getByText(/Order status unavailable/).waitFor();
    assert.equal(await compare.count(), 0);
    assert.ok((await match(split).innerText()).includes(id(2)));
    orderHistoryAvailable = true;
    paginatedOrders = cursorThrottled = true;
    await page.locator('nav [data-page="journal"]').click();
    await verifyAndImport(page, 2);
    assert.deepEqual(orderCursors, [null, 'older']);
    await page.locator('nav [data-page="journal"]').click();
    await page.locator('summary', { hasText: 'BULK · Look up history by public address' }).click();
    await page.getByLabel('Public Solana address').fill(owner);
    cursorThrottled = false;
    await page.locator('[data-history-resume]').click();
    await page.getByRole('button', { name: /Verify fills and funding/ }).click();
    await page.getByText('2 / 2 closed positions verified').waitFor();
    // Revalidate the current first page before combining saved terminal rows with live orders.
    assert.deepEqual(orderCursors, [null, 'older', null, 'older']);
    await page.locator('nav [data-page="plans"]').click();
    await compare.waitFor();
    paginatedOrders = false;
    // The identical JSON copy has its own account lane. Only the exchange
    // fills may inherit the independently checked order status.
    const peer = await context.newPage();
    await peer.goto(url);
    const { events } = await readJournal(page);
    const replacement = JSON.stringify({ version: 1, startsFlat: true, events });
    await peer.getByLabel('Normalized history JSON').setInputFiles({
      name: 'orders.json', mimeType: 'application/json', buffer: Buffer.from(replacement),
    });
    await peer.getByText('Saved ' + events.length + ' events', { exact: false }).waitFor();
    const sources = await peer.evaluate(async split => {
      const { loadStoredHistory, reviewPositions } = await import('./review-history.js');
      const { orderIndex } = await import('./plan-link.js');
      const { reconcileBulkPlans } = await import('./bulk-plan-match.js');
      const { allPlans } = await import('./storage.js');
      const file = await loadStoredHistory(), positions = reviewPositions(file);
      reconcileBulkPlans(file, await allPlans(), orderIndex(positions));
      return positions.closed.filter(p => p.events.some(e => e.orderId === '1'.repeat(31) + '2'))
        .map(p => [p.importSource, p.events.some(e => e.planId === split)]).sort();
    }, split);
    assert.deepEqual(sources, [['exchange', true], ['file', false]]);
    await compare.waitFor();
    await peer.close();
    await page.locator('nav [data-page="journal"]').click();
    await verifyAndImport(page, 2);
    await compare.waitFor();
    await unlink(split).click();
    await confirm(split).waitFor();
    assert.equal(await compare.count(), 0);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
    await page.locator('html[lang="ja"]').waitFor();
    await match(split).getByRole('button', { name: 'この注文IDを確認' }).waitFor();
    await match(open).getByRole('button', { name: '注文IDの照合を解除' }).waitFor();
    assert.match(await match(cancelled).innerText(), /取消/);
    await page.locator('nav [data-page="journal"]').click();
    await page.getByRole('combobox', { name: /^口座/ }).selectOption(JSON.stringify(['bulk', owner, null]));
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: '表示口座の履歴を消去' }).click();
    await page.getByText('口座の取込履歴を削除しました。').waitFor();
    await page.locator('nav [data-page="plans"]').click();
    await plan(open).waitFor();
    assert.equal(await page.locator('.bulk-order-match').count(), 0);
    assert.deepEqual(errors, []);
    console.log('PASS BULK order suggestions, ambiguity, open and cancelled orders, verified split fills, unlink and localization');
  } finally {
    await context.close();
    server?.kill();
  }
}

run().catch(error => { console.error(error); process.exitCode = 1; });
