// Fresh installed extension. Neither the synthetic ledger nor the JSON fixture
// needs market data, account access or network requests for this calculation.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const panel = page => page.locator('#review-body details.review-streaks');
const threshold = page => panel(page).getByLabel('連続回数');
const rows = page => panel(page).locator('table[data-streak-stats] tbody tr');

async function stats(page) {
  const details = panel(page);
  const summary = details.locator(':scope > summary');
  await summary.waitFor();
  if (!await details.evaluate(el => el.open)) await summary.press('Enter');
  await rows(page).first().waitFor();
  return rows(page).evaluateAll(trs => trs.map(tr => Array.from(tr.cells, td => td.textContent.trim())));
}

async function demo(page, dashboard) {
  await page.goto(dashboard + '?mode=demo#journal');
  // Independently calculated from each round's four cash flows less fees.
  // The first two entries have fewer than two preceding settlements.
  assert.deepEqual(await stats(page), [
    ['連勝後', '13', '+$15.37', '+$1.18', '-$4.36', '$3.94'],
    ['連敗後', '15', '-$14.86', '-$0.99', '-$5.84', '$4.51'],
    ['その他', '18', '+$6.59', '+$0.37', '-$4.90', '$5.39'],
    ['判定保留', '2', '-$2.31', '-$1.16', '-$2.08', '$0.61'],
  ]);
  assert.equal(await threshold(page).inputValue(), '2');
  assert.deepEqual(await panel(page).locator('.streak-skip tbody tr')
    .evaluateAll(trs => trs.map(tr => Array.from(tr.cells, td => td.textContent.trim()))), [
    ['連勝後', '$12.77', '$28.14', '-$10.58', '-$15.37'],
    ['連敗後', '$32.23', '$17.37', '+$19.65', '+$14.86'],
  ]);
  await rows(page).first().getByRole('button').press('Enter');
  const positions = panel(page).locator('.streak-positions');
  const dates = positions.getByRole('button', { name: /\d{4}-\d\d-\d\d/ });
  await dates.first().waitFor();
  assert.equal(await dates.count(), 10);
  await positions.getByRole('button', { name: /次の/ }).click();
  assert.equal(await dates.count(), 3);
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    assert.ok(await panel(page).evaluate(el => el.scrollWidth <= el.clientWidth &&
      document.documentElement.scrollWidth <= innerWidth), 'streak review should fit ' + width + 'px');
  }
  await threshold(page).selectOption('3');
  assert.deepEqual((await stats(page)).map(row => row.slice(1, 3)), [
    ['8', '+$23.12'], ['10', '-$26.22'], ['27', '+$11.66'], ['3', '-$3.78'],
  ]);
  await threshold(page).selectOption('5');
  await page.locator('#review-body').getByLabel(/^方向/).selectOption('short');
  // The direction filter narrows target entries only. The preceding results
  // still include longs, and a redraw must retain the selected threshold.
  assert.deepEqual((await stats(page)).map(row => row.slice(1, 3)), [
    ['1', '+$4.48'], ['2', '-$9.08'], ['11', '+$15.10'], ['2', '-$6.15'],
  ]);
  assert.equal(await threshold(page).inputValue(), '5');
  await rows(page).nth(1).getByRole('button').click();
  assert.equal(await dates.count(), 2);
  const evidence = positions.locator('.streak-evidence').first();
  assert.equal(await evidence.locator(':scope > span').count(), 5);
  assert.ok((await evidence.locator(':scope > span').allTextContents()).every(text => text.includes('-$')));
  const stamp = (await dates.first().innerText()).match(/\d{4}-\d\d-\d\d \d\d:\d\d/)[0];
  await dates.first().press('Enter');
  const detail = page.locator('#review-body .review-detail');
  await detail.waitFor();
  assert.ok((await detail.innerText()).includes(stamp));
  assert.match(await detail.innerText(), /SOL · ショート/);
  assert.equal(await detail.evaluate(el => el === document.activeElement), true);
}

function history() {
  const events = [];
  function trade(subaccount, minute, net) {
    const time = Date.UTC(2026, 11, 1) + minute * 60_000;
    const fill = { type: 'fill', venue: 'bulk', account: 'fixture', subaccount, symbol: 'SOL-USD',
      quantity: 1, fee: '0.50' };
    events.push({ ...fill, id: 'entry-' + minute, time, price: 100, side: 'buy' });
    if (net != null) events.push({ ...fill, id: 'exit-' + minute, time: time + 300_000, price: 101 + net, side: 'sell' });
  }
  // Three earlier wins fall outside the most recent 100, but still establish
  // the first streak. Losses interleaved on a second subaccount cannot break it.
  for (let i = 0; i < 103; i++) trade('main', 10 * i, i === 102 ? -5 : 1);
  trade('other', 51, -10);
  trade('other', 61, -20);
  // Vary the number of digits in plotted labels. The average of the two
  // initial wins is small while the subsequent gain is six figures.
  trade('scale', 1, 1);
  trade('scale', 11, 1);
  trade('scale', 21, 123456);
  trade('main', 1030, null);
  return { version: 1, startsFlat: true, events };
}

async function imported(page, dashboard) {
  await page.goto(dashboard + '?venue=bulk#journal');
  const body = page.locator('#review-body');
  await body.getByLabel('正規化済みの履歴JSON').setInputFiles({
    name: 'streaks.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(history())),
  });
  const recent = await stats(page);
  assert.deepEqual(recent[0], ['連勝後', '100', '+$94.00', '+$0.94', '+$0.40', '$100.00']);
  assert.deepEqual(recent[1].slice(1), ['0', '—', '—', '—', '—']);
  assert.equal(await rows(page).nth(1).getByRole('button').count(), 0);
  await body.getByLabel(/^期間/).selectOption('all');
  assert.deepEqual((await stats(page)).map(row => row[1]), ['101', '0', '0', '2']);
  await body.getByLabel(/^期間/).selectOption('open');
  assert.equal(await panel(page).count(), 0);
  await body.getByLabel(/^期間/).selectOption('100');
  // The same wallet/subaccount can also have an exchange-import lane.
  // Select the exact JSON label and verify the stored scope after redraw.
  const accounts = body.locator('[data-review-accounts]');
  async function chooseFile(subaccount) {
    await accounts.selectOption({label:'JSON · fixture / ' + subaccount});
    assert.deepEqual(JSON.parse(await accounts.inputValue()), ['bulk','fixture',subaccount,'file']);
  }
  await chooseFile('other');
  assert.deepEqual((await stats(page)).map(row => row[1]), ['0', '0', '0', '2']);
  await chooseFile('scale');
  const centers = await panel(page).locator('[data-streak-stats] .review-scale').evaluateAll(items =>
    items.map(item => {
      const rect = item.getBoundingClientRect();
      return rect.left + rect.width / 2;
    })
  );
  assert.equal(centers.length, 2);
  assert.ok(centers[0] > 0 && Math.abs(centers[0] - centers[1]) < 1, 'averages share a zero axis');
}

(async () => {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await context.route(/^https?:/, route => route.abort());
    await demo(page, dashboard);
    await imported(page, dashboard);
    assert.deepEqual(errors, []);
    console.log('PASS installed streak results, thresholds, filters, drilldown, mobile layout and account isolation');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
