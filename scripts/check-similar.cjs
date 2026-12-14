// Installed extension, temporary profile, no external network. The mocked market
// and ledger make account separation and the candle cutoff independently testable.
const { replaceJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const bar = 300_000;
const until = Date.UTC(2026, 11, 9, 12);
const at = i => until + (i - 240) * bar;
const account = sub => JSON.stringify(['bulk', 'test-owner', sub]);
const bars = Array.from({ length: 240 }, (_, i) => [at(i), 100, 101, 99, i === 169 ? 99 : 101, 10]);
const prior = Array.from({ length: 12 }, (_, i) => [at(i - 12), 100, 101, 99, 101, 10]);

function history() {
  const events = [];
  function trade(subaccount, start, net, short = false) {
    const fill = { venue: 'bulk', account: 'test-owner', subaccount, symbol: 'SOL-USD',
      type: 'fill', quantity: 1, fee: '0.5' };
    const id = subaccount + '-' + start;
    events.push(
      { ...fill, id: id + '-open', time: at(start), price: 100, side: short ? 'sell' : 'buy' },
      { ...fill, id: id + '-exit', time: at(start + 1), price: 100 + (short ? -1 : 1) * (net + 1),
        side: short ? 'buy' : 'sell' }
    );
  }
  // The oldest outlier raises the mean from $1 to $2 only in the full range.
  for (let i = 20; i <= 120; i++) trade(null, i, i === 20 ? 102 : 1);
  trade('isolated', 5, 300); // no 12-bar volume baseline
  trade('isolated', 170, 400); // falling spot bar before entry
  trade('isolated', 180, 9);
  trade('isolated', 200, 7, true);
  trade('isolated', 239, -5); // settled exactly at the latest cutoff
  trade('late', 239, 500);
  events.at(-1).time = new Date(until).toISOString().replace('.000Z', '.000001Z');
  trade('precise', 210, 1);
  events.at(-1).price = '102.004999999999999999';
  trade('b'.repeat(44), 215, 4);
  for (const row of events.slice(-2)) row.account = 'a'.repeat(44);
  return { version: 1, startsFlat: true, events };
}

function value(text) {
  const match = text.replaceAll('−', '-').replaceAll(/[$,]/g, '').match(/[+-]?\d+(?:\.\d+)?/);
  assert.ok(match, 'Expected a displayed number in ' + text);
  return Number(match[0]);
}

async function preview(page, expected) {
  for (const [key, amount] of Object.entries(expected)) {
    const field = page.locator('#similar-stats [data-stat="' + key + '"]');
    await field.waitFor();
    assert.equal(value(await field.innerText()), amount, key);
  }
}

async function journal(page, expected) {
  await page.locator('#similar').click();
  const body = page.locator('#review-body');
  const select = name => body.locator('label').filter({ hasText: new RegExp('^' + name) }).locator('select');
  assert.equal(await select('選択足との比較').inputValue(), 'on');
  assert.equal(await select('方向').inputValue(), expected.side);
  assert.equal(await select('期間').inputValue(), expected.range);
  if (expected.account) assert.equal(await select('口座').inputValue(), expected.account);
  const stats = body.locator('.review-table').filter({ has: page.getByRole('columnheader', { name: '該当', exact: true }) });
  const headers = await stats.locator('th').allTextContents();
  const cells = await stats.locator('tbody td').allTextContents();
  for (const [label, key] of [['該当', 'count'], ['1回平均', 'mean'], ['費用合計', 'cost']])
    assert.equal(value(cells[headers.indexOf(label)]), expected[key], label);
  const tail = (await body.locator('.review-similar').innerText()).split('下位10%平均').at(-1);
  assert.equal(value(tail), expected.tailMean);
}

async function replay(page, dashboard) {
  await page.goto(dashboard + '?mode=demo');
  const stats = { count: 9, mean: 0.69, tailMean: -3.83, cost: 2.72 };
  await preview(page, stats);
  await page.locator('#similar-outcomes summary').press('Enter');
  const trades = page.locator('#similar-trades button');
  assert.equal(await trades.count(), stats.count);
  const selected = trades.nth(1);
  const stamp = await selected.locator('time').innerText();
  await selected.press('Enter');
  const evidence = page.locator('.review-detail');
  await evidence.waitFor();
  assert.ok((await evidence.innerText()).includes(stamp), 'detail opens on the chosen close');
  assert.equal(await evidence.evaluate(el => el === document.activeElement), true);
  assert.equal(new URL(page.url()).hash, '#journal');
  await page.locator('nav [data-page="analysis"]').click();
  await preview(page, stats);
  await page.locator('#save').click();
  await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
  await journal(page, { ...stats, side: 'long', range: '100' });
  const direction = page.locator('#review-body label').filter({ hasText: /^方向/ }).locator('select');
  await direction.selectOption('short');
  assert.match(await page.locator('.review-source').innerText(), /ショートの取引/);
  await direction.selectOption('');
  assert.match(await page.locator('.review-source').innerText(), /両方向の取引/);
  await page.locator('#review-body').getByLabel('選択足との比較').selectOption('off');
  assert.doesNotMatch(await page.locator('.review-source').innerText(), /決済締切/);
  await page.locator('#review-body tr').filter({ hasText: '計画例付き' }).getByRole('button').click();
  const detail = page.locator('.review-attribution');
  await detail.waitFor();
  // Both exit scenarios and the common entry effect must survive rendering.
  for (const [label, effects] of [['入口価格', [0.49, 0.49]], ['出口価格', [-8.78, 4.3]], ['純損益差', [-8.28, 4.79]]]) {
    const row = detail.locator('tr').filter({ hasText: label });
    assert.deepEqual((await row.locator('td').allTextContents()).slice(1).map(value), effects, label);
  }
  await page.locator('nav [data-page="analysis"]').click();
  await page.locator('.seg label').filter({ hasText: 'ショート' }).click();
  await preview(page, { count: 3, mean: 1.73 });
  await page.locator('nav [data-page="plans"]').click();
  await page.locator('.plan-similar').waitFor({ state: 'attached' });
  await page.reload();
  assert.match(await page.locator('.plan-similar').textContent(), /\$0\.69/);
}

async function live(page, dashboard) {
  const other = await page.context().newPage();
  await other.goto(dashboard + '?mode=demo');
  await replaceJournal(other, history());
  // The fixture ledger uses SOL. Preserve that market when reloading #plans,
  // where a venue-only URL can intentionally mean all markets.
  await page.goto(dashboard + '?venue=bulk&symbol=SOL');
  await page.locator('#save:enabled').waitFor();
  const group = page.locator('#similar-account');
  await page.setViewportSize({ width: 375, height: 850 });
  const longGroup = JSON.stringify(['bulk', 'a'.repeat(44), 'b'.repeat(44)]);
  await group.selectOption(longGroup);
  await preview(page, { count: 1, mean: 4 });
  await journal(page, { count: 1, mean: 4, cost: 1, tailMean: 4, side: 'long', range: '100', account: longGroup });
  assert.ok(await page.locator('#review-body').evaluate(el => el.scrollWidth <= el.clientWidth),
    'a full account and subaccount must fit the mobile journal');
  await page.locator('nav [data-page="analysis"]').click();
  await page.setViewportSize({ width: 1280, height: 850 });
  await group.selectOption(account('late'));
  await preview(page, { count: 0 });
  await page.locator('#similar').click();
  await page.locator('#review-body').getByText(/決済済み 0件.*保有中 1件/).waitFor();
  await page.locator('nav [data-page="analysis"]').click();
  await group.selectOption(account('precise'));
  await preview(page, { count: 1, mean: 1, total: 1 });
  await page.locator('#similar-outcomes summary').click();
  assert.equal(await page.locator('#similar-trades strong').innerText(), '+$1.00');
  await page.locator('#similar-outcomes summary').click();
  await group.selectOption(account(null));
  await preview(page, { count: 100, mean: 1, tailMean: 1, cost: 100 });
  await page.locator('#similar-range').selectOption('all');
  await preview(page, { count: 101, mean: 2, cost: 101 });
  await page.locator('.seg label').filter({ hasText: 'ショート' }).click();
  await preview(page, { count: 0 });
  await page.locator('.seg label').filter({ hasText: 'ロング' }).click();
  await group.selectOption(account('isolated'));
  await preview(page, { count: 2, mean: 2, tailMean: -5, cost: 2 });
  assert.match(await page.locator('#similar-coverage').innerText(), /現物不足\s*1件/);
  await page.locator('.seg label').filter({ hasText: 'ショート' }).click();
  await preview(page, { count: 1, mean: 7, cost: 1 });
  await page.locator('.seg label').filter({ hasText: 'ロング' }).click();
  const slider = page.getByRole('slider', { name: /先物5分足/ });
  await slider.press('Home');
  assert.equal(await page.locator('#similar-stats').isVisible(), false);
  assert.match(await page.locator('#similar-coverage').innerText(), /不足/);
  await slider.press('End');
  await slider.press('ArrowLeft');
  const earlier = { count: 1, mean: 9, tailMean: 9, cost: 1 };
  await preview(page, earlier);
  await journal(page, { ...earlier, side: 'long', range: 'all', account: account('isolated') });
  await page.locator('nav [data-page="analysis"]').click();
  await preview(page, earlier);

  // Only the explicit backfill request supplies the 12-bar baseline for the
  // first entry. Its +$300 now joins the +$9, but the later -$5 stays excluded.
  const simulated = await page.locator('#metrics').textContent();
  await page.locator('#similar-backfill').click();
  await page.locator('#similar-stats [data-stat="mean"]').filter({ hasText: '154.50' }).waitFor();
  const enriched = { count: 2, mean: 154.5, tailMean: 9, cost: 2 };
  await preview(page, enriched);
  assert.equal(await page.locator('#metrics').textContent(), simulated);
  await page.locator('#similar-outcomes summary').click();
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    assert.ok(await page.locator('#similar-preview').evaluate(node =>
      node.scrollWidth <= node.clientWidth && document.documentElement.scrollWidth <= innerWidth
    ), 'preview should fit a ' + width + 'px viewport');
  }
  // Switch accounts synchronously, before the IndexedDB completion event.
  await page.evaluate(next => {
    document.getElementById('draft').requestSubmit();
    const account = document.getElementById('similar-account');
    account.value = next;
    account.dispatchEvent(new Event('change'));
  }, account('precise'));
  await page.locator('#save:enabled').waitFor();
  assert.equal(await page.locator('#save-msg').innerText(), '');
  await preview(page, { count: 1, mean: 1 });
  await group.selectOption(account('isolated'));
  // A changed account cancels the pending write. Save the verified snapshot
  // explicitly once the original account is selected again.
  assert.equal(await page.evaluate(async () => (await (await import('./storage.js')).allPlans())
    .filter(plan => plan.mode === 'live').length), 0);
  await page.locator('#save:enabled').click();
  await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
  await journal(page, { ...enriched, side: 'long', range: 'all', account: account('isolated') });
  await page.locator('nav [data-page="analysis"]').click();
  await preview(page, enriched);
  const reduced = history();
  reduced.events = reduced.events.filter(e => e.subaccount !== 'isolated');
  await replaceJournal(other, reduced);
  await page.locator('#similar-coverage').filter({ hasText: '口座を選んでください' }).waitFor();
  assert.equal(await group.inputValue(), '');
  await page.locator('#similar').click();
  await page.locator('#review-body').getByText(/口座を選んでください/).waitFor();
  assert.equal(await page.locator('#review-body .review-table').count(), 0);
  await page.locator('nav [data-page="analysis"]').click();
  assert.equal(await group.inputValue(), '');
  await group.selectOption(account(null));
  await preview(page, { count: 101, mean: 2 });
  await replaceJournal(other, { version: 1, startsFlat: true, events: [] });
  await page.locator('#similar-stats').waitFor({ state: 'hidden' });
  assert.match(await page.locator('#similar-preview').innerText(), /取引レビュー/);
  assert.doesNotMatch(await page.locator('#similar-preview').innerText(), /\$154\.50|test-owner/);
  await page.locator('nav [data-page="plans"]').click();
  await page.locator('.plan-similar').waitFor();
  await page.reload();
  assert.match(await page.locator('.plan-similar').textContent(), /\$154\.50/);
  const saved = await page.evaluate(async () => {
    const { allPlans } = await import('./storage.js');
    return (await allPlans()).find(plan => plan.mode === 'live');
  });
  const {referenceAccount, similarSnapshot:{matchedRows,candidates,...summary}, ...visible} = saved;
  assert.equal(referenceAccount, 'test-owner');
  assert.equal(matchedRows.length,2);
  assert.ok(matchedRows.every(row=>JSON.parse(row.id)[1]===referenceAccount && JSON.parse(row.id)[2]==='isolated'));
  // Preserve the account only in the local erasure key and the IDs
  // required to reproduce the selected ledger rows.
  assert.ok(candidates.length>=matchedRows.length);
  assert.ok(candidates.every(row=>JSON.parse(row.id)[1]===referenceAccount && JSON.parse(row.id)[2]==='isolated'));
  assert.doesNotMatch(JSON.stringify([visible,summary]), /test-owner|isolated/);
  assert.doesNotMatch(await page.locator('.plan-similar > summary').innerText(), /test-owner|isolated/);
  // The public window from the first backfill survives a dashboard reload
  // independently of the account history. No repeat lookup is necessary.
  await replaceJournal(other, history());
  await page.locator('nav [data-page="analysis"]').click();
  await selectEarlyCandle(page);
  await preview(page, { count: 1, mean: 300 });
  assert.ok(await page.locator('#similar-backfill').isHidden());
  await other.close();
}

async function selectEarlyCandle(page) {
  await page.locator('#similar-account').selectOption(account('isolated'));
  const slider = page.getByRole('slider', { name: /先物5分足/ });
  await slider.press('Home');
  for (let i = 0; i < 6; i++) await slider.press('ArrowRight');
}

async function missingBaseline(page, dashboard) {
  // Use a fresh profile so the reference candle really lacks its baseline.
  await page.goto(dashboard + '?mode=demo');
  await replaceJournal(page, history());
  await page.goto(dashboard + '?venue=bulk&symbol=SOL');
  await page.locator('#save:enabled').waitFor();
  await selectEarlyCandle(page);
  assert.match(await page.locator('#similar-coverage').innerText(), /不足/);
  assert.ok(await page.locator('#similar-stats').isHidden());
  const simulated = await page.locator('#metrics').textContent();
  await page.locator('#similar-backfill').click();
  await preview(page, { count: 1, mean: 300 });
  assert.equal(await page.locator('#metrics').textContent(), simulated);
  await journal(page, { count: 1, mean: 300, cost: 1, tailMean: 300, side: 'long', range: '100' });
  // The trade has settled, but none of its hypothetical exits has closed
  // yet at the chosen candle. The tab already has all of those future bars.
  const comparison = page.locator('#review-body .exit-comparison');
  const streaks = page.locator('#review-body .review-streaks');
  await streaks.locator(':scope > summary').press('Enter');
  const held = streaks.locator('[data-streak-stats] tbody tr').last();
  await held.waitFor();
  assert.deepEqual((await held.locator('td').allTextContents()).slice(0, 3), ['判定保留', '1', '+$300.00']);
  await comparison.locator(':scope > summary').press('Enter');
  await comparison.getByText(/共通 0件 ／ 対象 1件/).waitFor();
  assert.match(await comparison.innerText(), /評価時点で未確定/);
  assert.equal(await comparison.locator('[data-exit-stats]').count(), 0);
  assert.equal(await comparison.getByRole('button', { name: /不足する先物足/ }).count(), 0);
  await comparison.locator('.exit-breakdown summary').press('Enter');
  await comparison.locator('table button').press('Enter');
  await page.locator('.review-detail').getByText(/評価時点で未確定/).waitFor();
  await page.getByLabel('選択足との比較').selectOption('off');
  await comparison.getByText(/共通 3件 ／ 対象 4件/).waitFor();
  assert.match(await streaks.innerText(), /判定 2件 ／ 対象 4件/);
  await page.getByLabel('選択足との比較').selectOption('on');
  await comparison.getByText(/共通 0件 ／ 対象 1件/).waitFor();
  assert.match(await streaks.innerText(), /判定 0件 ／ 対象 1件/);
  assert.doesNotMatch(await streaks.innerText(), /\$400\.00/);
  assert.equal(await comparison.locator('[data-exit-stats]').count(), 0);
}

async function withDashboard(check) {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const errors = [];
    let backfills = 0;
    context.setDefaultTimeout(8000);
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route(/^https?:/, route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || /test-owner|isolated/i.test(url.href)) errors.push(url.href);
      if (url.hostname === 'api.geckoterminal.com') {
        const backfill = url.searchParams.get('limit') === '876';
        if (backfill) backfills++;
        const series = backfill ? prior.concat(bars) : bars;
        return route.fulfill({ json: { data: { attributes: {
          ohlcv_list: series.map(([time, ...rest]) => [time / 1000, ...rest]),
        } } } });
      }
      if (url.hostname === 'mainnet-api1.bulk.trade' && url.pathname === '/api/v1/klines')
        return route.fulfill({ json: bars });
      return route.abort();
    });
    const page = await context.newPage();
    await page.clock.setFixedTime(new Date(until));
    await check(page, dashboard);
    assert.equal(backfills, 1, 'only one explicit backfill per profile');
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}

async function main() {
  await withDashboard(async (page, dashboard) => {
    await replay(page, dashboard);
    await live(page, dashboard);
  });
  await withDashboard(missingBaseline);
  console.log('PASS installed similarity preview, plan snapshot, attribution, journal filters and cross-tab removal');
}

main().catch(error => { console.error(error); process.exitCode = 1; });
