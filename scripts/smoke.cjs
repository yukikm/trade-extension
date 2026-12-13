// Run with Node 22+, Playwright and Chromium. Set CHROME_PATH to select a browser.
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { createInterface } = require('node:readline');

const ROOT = path.resolve(__dirname, '..');
const BAR = 300_000;
const text = (page, id) => page.locator(id).innerText();
const has = (page, selector, fragment) =>
  page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent.includes(t), [selector, fragment]);
const amount = (raw) => Number(raw.replace(/[^0-9.-]/g, ''));
async function clickNav(page, section) {
  await page.locator(`nav [data-page="${section}"]`).click();
  await page.waitForSelector(`nav [data-page="${section}"][aria-current="page"]`);
}

async function dashboard(process) {
  const output = createInterface({ input: process.stdout });
  try {
    for await (const line of output) {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
      if (url) return url;
    }
    throw new Error('Dashboard server stopped before it reported an address');
  } finally {
    output.close();
  }
}

async function demo(page) {
  await page.waitForSelector('#save:enabled');
  const original = page.viewportSize();
  await page.setViewportSize({ width: 1366, height: 768 });
  for (const id of ['top-profit', 'top-loss', 'top-mean', 'selected', 'volume', 'notional', 'compareNotional']) {
    const rect = await page.locator('#' + id).boundingBox();
    assert.ok(rect && rect.y >= 0 && rect.y + rect.height <= 768, id + ' should be visible before scrolling');
  }
  await page.setViewportSize({ width: 320, height: 760 });
  const print = await page.locator('.landscape').boundingBox();
  const status = await page.locator('#status').boundingBox();
  assert.ok(status.y >= print.y + print.height, 'The replay notice needs a clear background on narrow screens');
  await clickNav(page, 'plans');
  await page.locator('#plan-list a[href="#analysis"]').click();
  await page.locator('#replay-guide').waitFor();
  await page.setViewportSize(original);
  const slider = page.getByRole('slider', { name: /先物5分足/ });
  const before = await slider.getAttribute('aria-valuenow');
  const time = await text(page, '#selected');
  const entry = await text(page, '#entry');
  await slider.press('ArrowLeft');
  assert.equal(Number(await slider.getAttribute('aria-valuenow')), Number(before) - 1);
  assert.notEqual(await text(page, '#selected'), time);
  assert.notEqual(await text(page, '#entry'), entry);
  await slider.press('End');

  await page.locator('#similar').click();
  await page.getByLabel('選択足との比較').waitFor();
  const firstTable = page.locator('.review-table').first();
  const matches = parseInt(await firstTable.locator('tbody td').first().innerText(), 10);
  await page.getByLabel('選択足との比較').selectOption('off');
  assert.ok(matches > 0 && matches < parseInt(await firstTable.locator('tbody td').first().innerText(), 10));
  await page.locator('.review-table button').first().click();
  await has(page, '.review-detail', '部分決済');
  await has(page, '.review-detail', 'デモ用の注文計画');
  await has(page, '.review-detail', '$8.23');
  await page.getByLabel('出口を試す保有時間').selectOption('30');
  await has(page, '.review-detail', '30分後');

  await clickNav(page, 'analysis');
  await page.locator('#notional').fill('1200');
  await page.locator('#compareNotional').fill('600');
  await page.waitForSelector('#save:enabled');
  const [take, stop] = (
    await page
      .locator('#metrics tr')
      .evaluateAll((rows) =>
        rows.slice(0, 2).map((row) => [...row.cells].slice(1).map((cell) => cell.textContent))
      )
  ).map((pair) => pair.map(amount));
  assert.ok(take[0] > 0 && stop[0] < 0);
  for (const [a, b] of [take, stop])
    assert.ok(Math.abs(a - 2 * b) < 0.021, `same market & proportional costs: ${a} / ${b}`);
  await page.locator('#presets summary').click();
  await page.getByLabel('ルール名').fill('比較チェック');
  await page.getByRole('button', { name: '条件を新しい版として保存' }).click();
  await has(page, '#presets [role=status]', 'v1 を保存');
  await page.locator('#save').click();
  await has(page, '#save-msg', '保存しました');
  await clickNav(page, 'plans');
  await has(page, '#plan-list', '1,200.00');
  await page.reload();
  await has(page, '#plan-list', '1,200.00');
  assert.equal(await text(page, '#plan-count'), '1 件');
  const savedExits = await page.locator('.plan-item > .amount-scroll tbody tr').evaluateAll((rows) =>
    rows.map((row) => [...row.cells].slice(1).map((cell) => cell.textContent))
  );
  assert.deepEqual(savedExits.map((pair) => pair.map(amount)), [take, stop]);
  await clickNav(page, 'analysis');
  await page.locator('#presets summary').click();
  await page.getByRole('button', { name: '選択した版を適用' }).click();
  assert.equal(await page.locator('#notional').inputValue(), '1200');
  assert.equal(await page.locator('#compareNotional').inputValue(), '600');
  await page.locator('details').filter({has:page.locator('#exitMode')}).locator('summary').click();
  await page.locator('#exitMode').selectOption('bracket');
  await page.locator('#targetPct').fill('0.000001');
  await page.locator('#stopPct').fill('0.000001');
  await slider.press('ArrowLeft');
  await page.waitForSelector('#save:enabled');
  const [takePrice, stopPrice] = await page.locator('#takeProfitPrice,#stopLossPrice').evaluateAll(
    fields => fields.map(field => field.valueAsNumber)
  );
  assert.ok(takePrice > stopPrice && takePrice - stopPrice < 0.0001, 'small exit widths retain precision');
}

async function chartRevisions(page) {
  const result = await page.evaluate(async () => {
    const { renderChart } = await import('/chart.js');
    const step = 300_000;
    const candle = (time, close, availableAt = time + step) =>
      ({ time, open: 100, high: 110, low: 90, close, availableAt, volume: 1 });
    const perp = [candle(0, 100), candle(step, 101)];
    const original = candle(0, 99);
    const correction = candle(0, 104, 2 * step);
    const next = candle(step, 98);
    const chart = document.createElement('div');
    document.body.append(chart);
    function spotPath(spot, selectedTime) {
      renderChart(chart, { perp, spot, selectedTime });
      return chart.querySelector('.mc-spot').getAttribute('d');
    }
    try {
      const revisions = [original, correction, next];
      return [
        spotPath(revisions, 0), spotPath([original, next], 0),
        spotPath(revisions, step), spotPath([correction, next], step),
      ];
    } finally {
      chart.remove();
    }
  });
  assert.equal(result[0], result[1]);
  assert.equal(result[2], result[3]);
  assert.notEqual(result[0], result[2]);
}

async function live(page) {
  // Hold the older venue response until the replacement result has rendered.
  let releaseBulk;
  const gate = new Promise((resolve) => {
    releaseBulk = resolve;
  });
  let fail = false;
  const unexpected = [];
  const bulkCandles = req => req.url().startsWith('https://mainnet-api1.bulk.trade/api/v1/klines?');
  const bulkSeen = page.waitForRequest(bulkCandles);
  const bulkFinished = page.waitForEvent('requestfinished', bulkCandles);
  await page.route('https://**/*', async (route) => {
    const url = new URL(route.request().url());
    const endParam = (name) => Number(url.searchParams.get(name)) + 1 - BAR;
    let payload;
    switch (url.hostname) {
      case 'mainnet-api1.bulk.trade':
        await gate;
        payload = [[endParam('endTime'), 99, 100, 98, 99, 20]];
        break;
      case 'api.geckoterminal.com':
        payload = {
          data: {
            attributes: {
              ohlcv_list: [
                [Number(url.searchParams.get('before_timestamp')) + 1 - BAR / 1000, 162, 164, 161, 163, 100],
              ],
            },
          },
        };
        break;
      case 'api.pacifica.fi':
        if (fail) return route.fulfill({ status: 429, body: 'rate limited' });
        payload = {
          success: true,
          data: [3, 2, 1, 0].map(offset => ({
            s: 'SOL', i: '5m', t: endParam('end_time') - offset * BAR,
            o: 162, h: 164, l: 161, c: 163, v: 20,
          })),
        };
        break;
      case 'perp-api.phoenix.trade': {
        const from = Number(url.searchParams.get('from')), to = Number(url.searchParams.get('to'));
        payload = {
          symbol: 'SOL', timeframe: '5m', from, to,
          bars: [{ time: to - BAR, open: 162, high: 164, low: 161, close: 163, volume: 20, isFinal: true }],
        };
        break;
      }
      default:
        unexpected.push(url.origin);
        return route.abort();
    }
    await route.fulfill({ json: payload });
  });
  await page.locator('#mode').selectOption('live');
  const firstRequest = await bulkSeen;
  // The dashboard cancels a superseded read when its last subscriber leaves.
  // A second reader keeps this exact request alive for the late-response test.
  await page.evaluate(async url => {
    const { publicMarketFetch } = await import('/public-market-reads.js');
    window.delayedBulk = publicMarketFetch(url).then(response => response.json());
  }, firstRequest.url());
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.equal(await text(page, '#last'), '—');
  await page.locator('#venue').selectOption('pacifica');
  await has(page, '#status', '公開市場 · Pacifica');
  assert.equal(amount(await text(page, '#last')), 163);
  releaseBulk();
  assert.equal(await bulkFinished, firstRequest);
  assert.equal(await page.evaluate(async () => (await window.delayedBulk)[0][4]), 99);
  // Allow the original fetch and its rendering continuation to complete.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.match(await text(page, '#status'), /公開市場 · Pacifica/);
  assert.equal(amount(await text(page, '#last')), 163);
  await clickNav(page, 'plans');
  await has(page, '#plan-count', '0 件');
  await clickNav(page, 'analysis');
  await page.locator('#presets summary').click();
  await has(page, '#presets select', '保存したルールはありません');
  await page.locator('#venue').selectOption('bulk');
  await has(page, '#status', '公開市場 · BULK');
  assert.equal(amount(await text(page, '#last')), 99);
  // Same venue as the saved demo plan and preset, now in live mode.
  await clickNav(page, 'plans');
  assert.equal(await text(page, '#plan-count'), '0 件');
  await clickNav(page, 'analysis');
  await has(page, '#presets select', '保存したルールはありません');
  await page.locator('#venue').selectOption('phoenix');
  await has(page, '#status', '1 USDC＝1 USD');
  await page.locator('#save').click();
  await has(page, '#save-msg', '保存しました');
  const storedAssumption = await page.evaluate(async () => {
    const { allPlans, addPlan } = await import('/storage.js');
    const plan = (await allPlans()).find((p) => p.venue === 'phoenix' && p.mode === 'live');
    const { usdAssumption, ...legacy } = plan;
    await addPlan({
      ...legacy, id: crypto.randomUUID(),
      assumptions: plan.assumptions.filter((str) => str !== usdAssumption),
    });
    return { label: usdAssumption, assumptions: plan.assumptions };
  });
  assert.match(storedAssumption.label, /1 USDC＝1 USD/);
  assert.ok(storedAssumption.assumptions.includes(storedAssumption.label));
  await page.goto(new URL('/dashboard.html?venue=phoenix#plans', page.url()).href);
  await has(page, '#plan-count', '2 件');
  for (const plan of await page.locator('.plan-item').all())
    assert.match(await plan.innerText(), /1 USDC＝1 USD/);
  await clickNav(page, 'analysis');
  const linked = new URL('/dashboard.html?venue=pacifica&symbol=SOL', page.url());
  const start = Math.floor((Date.now() - 86400000) / (3 * BAR)) * 3 * BAR;
  linked.searchParams.set('bar', JSON.stringify({
    exchange:'Pacifica', symbol:'SOL', start, minutes:15, open:162, high:164, low:161, close:163,
  }));
  await page.goto(linked.href);
  await has(page, '#status', '公開市場 · Pacifica');
  const slider = page.getByRole('slider', {name:/先物5分足/});
  const cutoff = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';
  await has(page, '#chart-simulation', '決済締切は ' + cutoff(start + 3 * BAR));
  await slider.press('ArrowLeft');
  await has(page, '#chart-simulation', '分析画面で選び直した5分足');
  await has(page, '#chart-simulation', '決済締切は ' + cutoff(start + 2 * BAR));
  await slider.press('ArrowRight');
  await has(page, '#chart-simulation', '決済締切は ' + cutoff(start + 3 * BAR));
  fail = true;
  await page.locator('#reload').click();
  await has(page, '#status', '429');
  assert.equal(await text(page, '#last'), '—');
  assert.equal(await page.locator('#metrics tr').count(), 0);
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.deepEqual(unexpected, []);
}

async function delayedPlanComparison(page) {
  const plans = new URL('/dashboard.html?venue=pacifica#plans', page.url()).href;
  const review = page.locator('#review-body');
  const account = review.locator('[data-review-accounts]');
  await page.evaluate(async () => {
    const { addPlan, getPlan } = await import('./storage.js');
    await addPlan({ ...await getPlan('fixture-saved-plan'), id: 'pending-choice' });
  });
  for (const action of ['keep', 'choose', 'close', 'navigate']) {
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('https://api.pacifica.fi/api/v1/kline?**', async route => {
      const t = Number(new URL(route.request().url()).searchParams.get('end_time')) + 1 - BAR;
      await gate;
      await route.fulfill({ json: { success: true, data: [
        { s: 'SOL', i: '5m', t, o: 162, h: 164, l: 161, c: 163, v: 20 },
      ] } });
    }, { times: 1 });
    try {
      if (action === 'keep') await page.goto(plans);
      else {
        await clickNav(page, 'plans');
        await page.reload();
      }
      await has(page, '#status', '公開市場の5分足を取得しています');
      await page.getByRole('button', { name: '決済結果と比較する' }).click();
      await has(page, '.review-comparison', '本人が照合した注文 offline-entry-order');
      if (action === 'keep') {
        await page.getByLabel('出口を試す保有時間').selectOption('30');
        await review.getByText('Pacifica 公開アドレスで履歴を読む').click();
        await review.getByLabel('Solana公開アドレス').fill('11111111111111111111111111111111');
      }
      if (action === 'choose') {
        await review.getByRole('button', { name: '前へ', exact: true }).click();
        await review.locator('.review-table button').first().click();
        await review.getByLabel('入口の注文ID').selectOption('later-order-20-0');
        await review.getByLabel('保存済みの計画').selectOption('pending-choice');
      }
      if (action === 'close') await review.locator('button[aria-expanded=true]').click();
      if (action === 'navigate') {
        await clickNav(page, 'analysis');
        await clickNav(page, 'journal');
      }
    } finally { release(); }
    await has(page, '#status', '公開市場 · Pacifica');
    const expectedAccount = action === 'navigate' ? 'first-account' : 'test-account';
    assert.equal(await account.locator('option:checked').textContent(), 'JSON · ' + expectedAccount);
    if (action !== 'navigate') await has(page, '#review-body', action === 'choose' ? '1 / 2' : '2 / 2');
    assert.equal(await review.locator('.review-comparison').count(), ['keep', 'choose'].includes(action) ? 1 : 0);
    if (action === 'choose') {
      assert.equal(await review.getByLabel('入口の注文ID').inputValue(), 'later-order-20-0');
      assert.equal(await review.getByLabel('保存済みの計画').inputValue(), 'pending-choice');
      assert.equal(await review.getByRole('button', { name: 'この注文と計画を照合して保存' }).isEnabled(), true);
    }
    if (action === 'keep') {
      assert.equal(await review.getByLabel('Solana公開アドレス').inputValue(), '11111111111111111111111111111111');
      assert.equal(await review.getByLabel('Solana公開アドレス').evaluate(node => document.activeElement === node), true);
      assert.equal(await page.getByLabel('出口を試す保有時間').inputValue(), '30');
    }
  }
}

async function importReview(page) {
  const session = await page.context().newCDPSession(page);
  const journalListeners = async () => {
    await page.evaluate(async () => {
      window.historyEvents = (await import('./review-history.js')).localHistoryChanges;
    });
    const { result } = await session.send('Runtime.evaluate', {
      expression: '[(getEventListeners(window).storage || []).length, (getEventListeners(window.historyEvents).change || []).length]',
      includeCommandLineAPI: true, returnByValue: true,
    });
    return result.value;
  };
  const [storage, history] = await journalListeners();
  await page.evaluate(async () => {
    const { addPlan } = await import('./storage.js');
    const time = Date.UTC(2026, 10, 30);
    await addPlan({ id: 'fixture-saved-plan', mode: 'live', dataMode: 'live-order', venue: 'pacifica',
      symbol: 'SOL', side: 'long', time, savedAt: time, notional: 300, entryPrice: 150,
      inputUnit: 'SOL', inputValue: 2, holdMinutes: 15, feeBps: 0, slippageBps: 0, carryBpsPerHour: 0,
      takeProfitPrice: 160, stopLossPrice: 140, exits: {takeProfit: 20, stopLoss: -20} });
    const {nativeEntryPlan} = await import('./native-plan.js');
    await addPlan(nativeEntryPlan('pacifica', {eventId:crypto.randomUUID(), clickedAt:time,
      account:'11111111111111111111111111111111', side:'long', unit:'SOL', value:2, purpose:'open',
      pdaIndex:0, subaccount:0, rawQuantity:'2.00', timeZone:'UTC', dailyLimit:'10', lossThreshold:'', cooldownMs:0},
      null, time));
    window.dispatchEvent(new Event('focus'));
  });
  await clickNav(page, 'plans');
  await has(page, '#plan-list', 'fixture-saved-plan');
  await has(page, '#plan-list', '操作時点の試算なし');
  const captured = page.locator('.plan-item').filter({hasText:'操作時点の試算なし'});
  assert.ok(!(await captured.innerText()).includes('undefined'));
  // Captured orders now create a journal account even without imported fills.
  // Remove only this fixture before checking a completely empty journal.
  page.once('dialog', dialog => dialog.accept());
  await captured.getByRole('button', { name: 'この計画を削除' }).click();
  await captured.waitFor({ state: 'detached' });
  await clickNav(page, 'journal');
  await has(page, '#review-body', 'この取引所の履歴はまだありません');
  assert.deepEqual(await journalListeners(), [storage, history + 1]);
  const file = page.getByLabel('正規化済みの履歴JSON');
  const trade = {
    venue: 'pacifica',
    account: 'test-account',
    symbol: 'SOL',
    type: 'fill',
    price: '150',
    quantity: '2',
    fee: '0.10',
  };
  const rows = [
    { ...trade, id: 'entry', orderId: 'offline-entry-order', side: 'buy', time: '2026-12-01T00:00:00Z' },
    { ...trade, id: 'exit', side: 'sell', time: '2026-12-01T00:15:00Z', price: '160' },
  ];
  const upload = (content) =>
    file.setInputFiles({ name: 'history.json', mimeType: 'application/json', buffer: Buffer.from(content) });
  await upload(JSON.stringify({ version: 1, startsFlat: true,
    events: [rows[0], { ...rows[1], planId: 'fixture-saved-plan' }] }));
  await has(page, '.review-status', '2件の明細を保存');
  await page.getByRole('combobox', { name: '注文計画' }).selectOption('要確認');
  await page.locator('.review-table button').first().click();
  await has(page, '.review-comparison', '計画IDが決済だけ');
  // A disputed plan may show the original exit receipt, never a comparison.
  await has(page, '.review-comparison .plan-fill-receipt table', 'exit');
  assert.equal(await page.locator('.review-comparison table').count(), 1);
  assert.doesNotMatch(await text(page, '.review-comparison'), /実績 − 計画|純損益差/);
  await page.getByRole('combobox', { name: '注文計画' }).selectOption('');
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: rows }));
  await has(page, '.review-status', '2件の明細を保存');
  await page.getByRole('cell', { name: '未照合', exact: true }).waitFor();
  await has(page, '.review-table', '$19.80');
  const historical = page.getByRole('button', { name: '過去のSOL現物足を取得' });
  let reads = 0;
  const historyRoute = 'https://api.geckoterminal.com/**';
  const oldData = async (route) => {
    reads++;
    const url = new URL(route.request().url());
    assert.equal(url.searchParams.get('limit'), '876');
    assert.equal(url.href.includes(trade.account), false);
    // Exhaust the public reader's single automatic retry before manual retry.
    if (reads <= 2) return route.fulfill({ status: 429, headers: { 'Retry-After': '0' }, body: 'rate limited' });
    const entry = Date.parse(rows[0].time);
    const bars = Array.from({ length: 13 }, (_, i) => [(entry - (13 - i) * BAR) / 1000, 98, 101, 95, 100, 100]);
    await route.fulfill({ json: { data: { attributes: { ohlcv_list: bars } } } });
  };
  await page.route(historyRoute, oldData);
  await historical.click();
  await has(page, '#review-body', 'HTTP 429');
  assert.equal(reads, 2);
  await historical.click();
  await has(page, '#review-body', '現物足照合 1件');
  assert.equal(reads, 3);
  assert.equal(await historical.count(), 0);
  await page.unroute(historyRoute, oldData);
  const openPosition = () => page.locator('.review-table button').first().click();
  await openPosition();
  await page.getByLabel('入口の注文ID').selectOption('offline-entry-order');
  await page.getByLabel('保存済みの計画').selectOption('fixture-saved-plan');
  await page.getByRole('button', { name: 'この注文と計画を照合して保存' }).click();
  await has(page, '.review-detail', '本人が照合した注文 offline-entry-order');
  await has(page, '.review-comparison', '純損益差');
  await has(page, '.review-comparison', '-$0.20');
  // A normalized file can end with an open position after a partial exit.
  const partial = [{ ...rows[0], quantity: '1.500000000000000001' }, { ...rows[1], quantity: '1' }];
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: partial }));
  await has(page, '#review-body', '取込時点で保有中 1件');
  await clickNav(page, 'plans');
  await page.getByRole('button', { name: '保有中の約定を見る' }).click();
  await has(page, '.review-detail', '保有数量 0.500000000000000001');
  await has(page, '.review-comparison', '未確認 0.499999999999999999 SOL');
  assert.equal(await page.getByText('純損益差').count(), 0);
  assert.equal(await page.getByLabel('出口を試す保有時間').count(), 0);
  // A later import closes that order and moves it beyond the first page.
  const later = Array.from({ length: 21 }, (_, index) => rows.map((row, leg) => ({
    ...row, id: 'later-' + index + '-' + leg, orderId: 'later-order-' + index + '-' + leg,
    time: Date.UTC(2026, 11, 1, 1 + index, leg * 15),
  }))).flat();
  const earlier = rows.map((row) => ({ ...row, account: 'first-account', time: Date.parse(row.time) - 86400000 }));
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: [...earlier, ...rows, ...later] }));
  await has(page, '.review-status', '46件の明細を保存');
  await clickNav(page, 'plans');
  await page.getByRole('button', { name: '決済結果と比較する' }).click();
  await has(page, '#review-body', '2 / 2');
  await has(page, '.review-comparison', '本人が照合した注文 offline-entry-order');
  await has(page, '.review-comparison', '実現純損益 $19.80');
  await delayedPlanComparison(page);
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '表示口座の履歴を消去' }).click();
  await has(page, '.review-status', '削除しました');
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: rows }));
  await has(page, '.review-status', '2件の明細を保存');
  await openPosition();
  await has(page, '.review-detail', '本人が照合した注文 offline-entry-order');
  await page.getByRole('button', { name: '注文 offline-entry-order と計画の照合を解除' }).click();
  await has(page, '.review-detail', '計画未照合');
  await upload('not JSON');
  await has(page, '.review-status', '取込を完了できません');
  await has(page, '.review-table', '$19.80');
  // The same demo venue displays its own sample trades, not the imported account.
  await page.locator('#mode').selectOption('demo');
  await has(page, '.review-source', '架空の約定');
  assert.ok(!(await text(page, '#review-body')).includes('test-account'));
  await page.locator('#mode').selectOption('live');
  await has(page, '.review-table', '$19.80');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '表示口座の履歴を消去' }).click();
  await has(page, '.review-status', '削除しました');
  await has(page, '#review-body', 'この取引所の履歴はまだありません');
  await page.locator('#venue').selectOption('bulk');
  await has(page, '#status', '公開市場 · BULK');
  const bulkRows = rows.map((r) => ({ ...r, venue: 'bulk', symbol: 'NEAR-USD' }));
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: bulkRows }));
  await has(page, '.review-status', '2件の明細を保存');
  await page.locator('.review-table button').first().click();
  const exitRead = page.getByRole('button', { name: 'BULKの出口日の5分足を取得' });
  const exitRoute = 'https://mainnet-api1.bulk.trade/api/v1/klines?**';
  let exitReads = 0;
  const historicalExit = async (route) => {
    const url = new URL(route.request().url());
    const date = Date.parse(bulkRows[0].time);
    assert.equal(url.searchParams.get('symbol'), 'NEAR-USD');
    assert.equal(Number(url.searchParams.get('startTime')), date);
    assert.equal(Number(url.searchParams.get('endTime')), date + 86400000 - 1);
    exitReads++;
    await route.fulfill({ json: [15, 30].map((minute) => [date + minute * 60000, 110, 111, 109, 110, 20]) });
  };
  await page.route(exitRoute, historicalExit);
  await exitRead.click();
  await has(page, '.review-detail', '出口の出典　BULK公開NEAR-USD約定足');
  await page.getByLabel('出口を試す保有時間').selectOption('30');
  await has(page, '.review-detail', '30分後');
  assert.equal(exitReads, 1);
  await page.unroute(exitRoute, historicalExit);
  await clickNav(page, 'analysis');
  assert.deepEqual(await journalListeners(), [storage, history]);
  await session.detach();
}

async function mobile(page) {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.locator('#mode').selectOption('demo');
  await page.locator('#venue').selectOption('bulk');
  for (const section of ['analysis', 'journal', 'plans']) {
    await clickNav(page, section);
    if (section === 'journal') await page.locator('.review-table button').first().click();
    assert.equal(await page.locator(`nav [data-page="${section}"]`).getAttribute('aria-current'), 'page');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `${section} overflows mobile viewport by ${overflow}px`);
    for (const field of await page.locator('input:visible,select:visible').all()) {
      assert.ok(
        await field.evaluate(
          (e) => e.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby')
        ),
        'Visible fields need an accessible name'
      );
    }
  }
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    throw new Error('Install the optional Playwright package and Chromium to run scripts/smoke.cjs');
  }
  const binary =
    process.env.CHROMIUM_PATH ||
    process.env.CHROME_PATH ||
    [chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const server = spawn(process.execPath, ['scripts/demo.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser;
  try {
    const url = await dashboard(server);
    browser = await chromium.launch({
      executablePath: binary, headless: true,
      args: ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1'],
    });
    const page = await browser.newPage({ locale: 'ja-JP', viewport: { width: 1250, height: 900 } });
    page.setDefaultTimeout(6_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);
    await page.getByRole('heading', { name: 'Chrome拡張を読み込む' }).waitFor();
    const initial = await browser.newPage({ locale: 'ja-JP' });
    try {
      await initial.route('https://**/*', (route) => route.abort());
      await initial.goto(new URL('/dashboard.html', url).href);
      await initial.getByRole('link', { name: /BULK のSOL注文画面を開く/ }).waitFor();
      assert.equal(await initial.locator('#mode').inputValue(), 'live');
      await has(initial, '#status', '取得できません');
      assert.equal(await initial.locator('#mode').inputValue(), 'live');
      assert.equal(await initial.locator('#save').isDisabled(), true);
    } finally {
      await initial.close();
    }
    await page.getByRole('link', { name: '合成データのリプレイを開く' }).click();
    await demo(page);
    await chartRevisions(page);
    await live(page);
    await importReview(page);
    await mobile(page);
    assert.deepEqual(errors, []);
    console.log(
      'PASS  Dashboard replay, sizing, journal, persistence, live response ordering, rate limits and mobile controls.'
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server.exitCode === null) {
        const exited = once(server, 'exit');
        server.kill();
        await exited;
      }
    }
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
