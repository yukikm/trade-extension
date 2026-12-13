// Installed MV3 extension in a temporary profile. All market responses are
// local fixtures. The second account's request finishes after switching back.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const minute = 60_000, day = 86_400_000;
const start = Date.UTC(2026, 11, 1), now = start + 8 * day;
const panel = page => page.locator('#review-body details.exit-comparison');
const checkbox = (page, minutes) => panel(page).locator('[name=exit-minutes][value="' + minutes + '"]');

async function expand(details) {
  const summary = details.locator(':scope > summary');
  await summary.waitFor();
  if (!await details.evaluate(el => el.open)) await summary.press('Enter');
}

async function coverage(page, common, total) {
  await expand(panel(page));
  await panel(page).locator('[data-exit-coverage]').filter({ hasText: '共通 ' + common + '件 ／ 対象 ' + total + '件' }).waitFor();
}

async function totals(page) {
  const rows = panel(page).locator('table[data-exit-stats] tbody tr');
  await rows.first().waitFor();
  return rows.evaluateAll(trs => trs.map(tr => Array.from(tr.cells, td => td.textContent.trim())));
}

async function editCost(page, key, value) {
  await panel(page).locator('input[name=exit-' + key + ']').fill(value);
}

async function demo(page, dashboard) {
  await page.goto(dashboard + '?mode=demo#journal');
  await coverage(page, 48, 48);
  const stats = await totals(page);
  assert.deepEqual(stats.map(row => row.slice(0, 2)), [
    ['実績', '+$4.79'], ['15分', '-$26.74'], ['30分', '-$15.14'], ['60分', '+$35.29'],
  ]);
  assert.deepEqual(stats[3].slice(2, 5), ['+$30.50', '+$0.74', '-$7.82']);
  await editCost(page, 'fee', '100');
  const expensive = await totals(page);
  assert.deepEqual(expensive[0], stats[0]);
  assert.notEqual(expensive[1][1], stats[1][1]);
  await editCost(page, 'fee', '');
  assert.equal(await panel(page).locator('table[data-exit-stats]').isVisible(), false);
  await editCost(page, 'fee', '3.5');
  for (const [key, value, reset] of [
    ['fee', '100.000000000000000001', '3.5'], ['slip', '100.000000000000000001', '2'],
    ['carry', '-100.000000000000000001', '0'],
  ]) {
    await editCost(page, key, value);
    assert.match(await panel(page).locator('[data-exit-coverage]').innerText(), /入力してください/);
    assert.equal(await panel(page).locator('table[data-exit-stats]').count(), 0);
    await editCost(page, key, reset);
  }
  assert.deepEqual(await totals(page), stats);

  // Every synthetic round trip has a scale-in at +10 minutes. Including
  // a +5 minute exit must remove it from all cohorts, including actuals.
  await checkbox(page, 5).check();
  await coverage(page, 0, 48);
  assert.doesNotMatch(await panel(page).innerText(), /\+\$35\.29/);
  assert.match(await panel(page).innerText(), /48件\s+仮の決済時刻以降に増玉/);
  for (const minutes of [5, 15, 30, 60]) await checkbox(page, minutes).uncheck();
  assert.equal(await panel(page).locator('table[data-exit-stats]').isVisible(), false);
  for (const minutes of [15, 30, 60]) await checkbox(page, minutes).check();
  await coverage(page, 48, 48);
  await page.locator('#review-body').getByLabel(/^方向/).selectOption('short');
  await coverage(page, 16, 16);
  assert.equal((await totals(page))[0][1], '+$4.35');
  const breakdown = panel(page).locator('details.exit-breakdown');
  await expand(breakdown);
  assert.equal(await breakdown.locator('table button').count(), 10);
  await breakdown.getByRole('button', { name: '次の10件' }).click();
  assert.equal(await breakdown.locator('table button').count(), 6);
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await panel(page).evaluate(el => el.scrollWidth <= el.clientWidth &&
      document.documentElement.scrollWidth <= innerWidth), 'comparison should fit ' + width + 'px');
  }
  const open = breakdown.locator('table button').first();
  const stamp = (await open.innerText()).match(/\d{4}-\d\d-\d\d \d\d:\d\d/)[0];
  await open.press('Enter');
  const detail = page.locator('.review-detail');
  await detail.waitFor();
  assert.ok((await detail.innerText()).includes(stamp));
  assert.match(await detail.innerText(), /SOL · ショート/);
}

function history() {
  const events = [];
  function trade(subaccount, offset, side, price) {
    const fill = { venue: 'bulk', account: 'fixture-owner', subaccount, symbol: 'SOL-USD',
      type: 'fill', quantity: 1, fee: '0.50' };
    const time = start + offset * minute;
    events.push(
      { ...fill, id: 'entry-' + offset, time, side, price: 100 },
      { ...fill, id: 'exit-' + offset, time: time + 10 * minute, side: side === 'buy' ? 'sell' : 'buy', price }
    );
  }
  trade('first', 0, 'buy', 101);
  trade('first', 120, 'sell', 90);
  trade('second', 1440, 'buy', 200);
  trade('current', 8 * 1440, 'buy', 105);
  return { version: 1, startsFlat: true, events };
}

async function imported(page, dashboard, errors) {
  const reads = [];
  const release = Promise.withResolvers();
  const lateFailure = Promise.withResolvers();
  let currentReads = 0;
  const candle = (time, price) => [time, price, price + 1, price - 1, price, 5];
  const last = now - 5 * minute;
  await page.context().route(/^https?:/, async route => {
    const request = route.request(), url = new URL(request.url());
    if (request.method() !== 'GET' || /fixture-owner|entry-|exit-|first|second/.test(url.href)) errors.push(url.href);
    if (url.hostname === 'api.geckoterminal.com')
      return route.fulfill({ json: { data: { attributes: { ohlcv_list: [candle(last / 1000, 100)] } } } });
    if (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines') return route.abort();
    const from = Number(url.searchParams.get('startTime'));
    if (from === now - 3 * day) return route.fulfill({ json: [candle(last, 100)] });
    reads.push([from, Number(url.searchParams.get('endTime')), url.searchParams.get('symbol')]);
    if (from === now) {
      if (++currentReads === 1) {
        await lateFailure.promise;
        return route.fulfill({ status: 503 });
      }
      return route.fulfill({ json: [candle(now + 15 * minute, 102)] });
    }
    if (from === start + day) {
      await release.promise;
      return route.fulfill({ json: [15, 30, 60].map(m => candle(from + m * minute, 200)) });
    }
    // Second position has no +60 minute candle. An unmatched exit must
    // exclude its +$9 from the actual baseline until that horizon is removed.
    const rows = [[15, 101], [30, 104], [60, 90], [135, 95], [150, 107]];
    return route.fulfill({ json: rows.map(([m, price]) => candle(start + m * minute, price)) });
  });
  await page.goto(dashboard + '?venue=bulk&symbol=SOL#journal');
  await page.locator('#status').filter({ hasText: '公開市場 · BULK' }).waitFor();
  const body = page.locator('#review-body');
  await body.getByLabel('正規化済みの履歴JSON').setInputFiles({
    name: 'trades.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(history())),
  });
  await coverage(page, 0, 2);
  assert.deepEqual(reads, []);
  const fetch = panel(page).getByRole('button', { name: /不足する先物足を取得/ });
  await fetch.click();
  await coverage(page, 1, 2);
  assert.deepEqual(reads, [[start, start + day - 1, 'SOL-USD']]);
  const breakdown = panel(page).locator('details.exit-breakdown');
  await expand(breakdown);
  await breakdown.getByLabel('表示する建玉').selectOption('held');
  assert.equal(await breakdown.locator('table button').count(), 1);
  assert.match(await breakdown.locator('tbody').innerText(), /ショート.*集計外/s);
  assert.match(await breakdown.locator('tbody td').last().innerText(), /5分足を取得できていません/);
  await breakdown.getByLabel('表示する建玉').selectOption('common');
  assert.match(await breakdown.locator('tbody').innerText(), /ロング/);
  for (const key of ['fee', 'slip', 'carry']) await editCost(page, key, '0');
  assert.deepEqual((await totals(page)).map(row => row[1]), ['$0.00', '+$0.50', '+$3.50', '-$10.50']);
  // 100 bps per hour on $100 leaves exactly $0.25 after fifteen minutes.
  await editCost(page, 'carry', '100');
  assert.deepEqual((await totals(page)).map(row => row[1]), ['$0.00', '+$0.25', '+$3.00', '-$11.50']);
  await editCost(page, 'carry', '0');
  await checkbox(page, 60).uncheck();
  await coverage(page, 2, 2);
  assert.deepEqual((await totals(page)).map(row => row.slice(1, 4)), [
    ['+$9.00', '—', '+$4.50'], ['+$5.00', '-$4.00', '+$2.50'], ['-$4.00', '-$13.00', '-$2.00'],
  ]);
  // The short's +30 minute price is $107. Its $0.50 entry fee is fixed,
  // and 100 bp in additional exit fees costs exactly another $1.07.
  await checkbox(page, 15).uncheck();
  await breakdown.locator('tr').filter({ hasText: 'ショート' }).getByRole('button').click();
  const detail = body.locator('.review-detail');
  assert.equal(await detail.evaluate(el => el === document.activeElement), true);
  assert.equal(await detail.getByLabel('出口を試す保有時間').inputValue(), '30');
  const cells = detail.locator('table').filter({ hasText: '仮想の純損益' }).locator('tbody td');
  assert.deepEqual(await cells.allTextContents(), ['-$7.50', '-$16.50', '$107.00', '2026-12-01 02:30']);
  await editCost(page, 'fee', '100');
  assert.deepEqual((await cells.allTextContents()).slice(0, 2), ['-$8.57', '-$17.57']);
  assert.match(await breakdown.locator('tr').filter({ hasText: 'ショート' }).innerText(), /-\$8\.57\s*-\$17\.57/);
  await editCost(page, 'fee', '0');
  await checkbox(page, 15).check();
  const account = body.locator('label').filter({ hasText: /^口座/ }).locator('select');
  const key = sub => JSON.stringify(['bulk', 'fixture-owner', sub, 'file']);
  await account.selectOption(key('second'));
  await coverage(page, 0, 1);
  const forSecond = req => new URL(req.url()).searchParams.get('startTime') === String(start + day);
  // Public price reads run in the service worker, outside page events.
  const network = page.context();
  const pending = network.waitForEvent('request', forSecond);
  // Switching accounts may abort the request or just discard its result.
  const settled = Promise.race(['requestfinished', 'requestfailed'].map(event => network.waitForEvent(event, forSecond)));
  try {
    await fetch.click();
    await pending;
    await account.selectOption(key('first'));
  } finally {
    release.resolve();
  }
  await settled;
  await expand(panel(page));
  await checkbox(page, 60).uncheck();
  await coverage(page, 2, 2);
  assert.equal((await totals(page))[0][1], '+$9.00');
  assert.deepEqual(reads, [[start, start + day - 1, 'SOL-USD'], [start + day, start + 2 * day - 1, 'SOL-USD']]);

  // Leave the journal open until the 00:15 candle closes. The comparison and
  // single-position views must use the same fresh clock when inputs change.
  await page.clock.setFixedTime(new Date(now + 19 * minute));
  await account.selectOption(key('current'));
  await checkbox(page, 30).uncheck();
  await coverage(page, 0, 1);
  assert.match(await panel(page).innerText(), /未確定/);
  assert.equal(await fetch.isVisible(), false);
  await breakdown.locator('table button').first().click();
  await page.clock.setFixedTime(new Date(now + 21 * minute));
  await editCost(page, 'slip', '0');
  await fetch.waitFor();
  // The detail request fails after the comparison has filled its cache.
  // Neither the stale error nor its retry button should displace the price.
  const isDetail = req => {
    const q = new URL(req.url()).searchParams;
    return q.get('startTime') === String(now) && q.get('endTime') === String(now + 20 * minute - 1);
  };
  const requested = network.waitForEvent('request', isDetail);
  const failed = network.waitForEvent('requestfinished', isDetail);
  try {
    await detail.getByRole('button', { name: 'BULKの出口日の5分足を取得' }).click();
    await requested;
    // The worker coalesces identical requests. Wait until a second closed bar
    // changes the requested range, keeping the same +15 minute exit.
    await page.clock.setFixedTime(new Date(now + 26 * minute));
    await fetch.click();
    await coverage(page, 1, 1);
  } finally {
    lateFailure.resolve();
  }
  assert.equal((await (await failed).response()).status(), 503);
  assert.deepEqual(reads.slice(2), [[now, now + 20 * minute - 1, 'SOL-USD'], [now, now + 25 * minute - 1, 'SOL-USD']]);
  assert.equal((await totals(page))[1][1], '+$1.50');
  assert.equal(await cells.first().innerText(), '$1.50');
  assert.doesNotMatch(await detail.innerText(), /503|出口日の5分足を取得/);
}

(async () => {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await page.clock.setFixedTime(new Date(now));
    await context.route(/^https?:/, route => route.abort());
    await demo(page, dashboard);
    await imported(page, dashboard, errors);
    assert.deepEqual(errors, []);
    console.log('PASS installed exit comparison, common cohort, costs, detail, responsive layouts and isolated day reads');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
