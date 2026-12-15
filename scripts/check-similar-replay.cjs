// Installed MV3 extension with a disposable profile. All market replies are local.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const bar = 300_000;
const rule = '5分足の類似局面';

async function fixture(route) {
  const url = new URL(route.request().url());
  if (url.href === venue) return route.fulfill({
    contentType: 'text/html',
    body: '<main style="margin:150px 0 0 50vw"><label>Order size in SOL <input id="size" type="number" value="2"></label></main>',
  });
  const spot = url.hostname === 'api.geckoterminal.com';
  if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
    return route.abort();
  const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
    : Number(url.searchParams.get('endTime')) + 1;
  // Constant closes never meet the 15m threshold. Every 5m candle rises on
  // exactly median volume. Indices 12 through 42 have 12 prior bars and
  // enough time for the delay, 15m hold and completed exit bar (31 cases).
  const rows = Array.from({ length: 48 }, (_, i) => [(end - (48 - i) * bar) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
  return route.fulfill({ json: spot ? { data: { attributes: { ohlcv_list: rows } } } : rows });
}

async function saved(page, mode) {
  return page.evaluate(async mode => {
    const { allPlans } = await import('./storage.js');
    return (await allPlans()).find(plan => plan.mode === mode);
  }, mode);
}

function activeRule(page) {
  return page.evaluate(async () =>
    (await import('./presets.js')).activePreset(document.getElementById('presets')));
}

async function assertCount(page, count) {
  const evidence = (await page.locator('#evidence').textContent()).replaceAll(',', '');
  assert.match(evidence, new RegExp('評価\\s*' + count + '件'));
}

async function demo(context, dashboard) {
  const page = await context.newPage();
  await page.goto(dashboard + '?mode=demo');
  await page.locator('#sample').filter({ hasText: '評価' }).waitFor();
  await page.locator('#save:enabled').waitFor();
  const mode = page.locator('#signalMode');
  const threshold = page.locator('#thresholdPct');
  const mean = page.locator('#top-mean');
  assert.equal(await mode.inputValue(), 'threshold');
  await threshold.fill('100');
  assert.equal(await mean.innerText(), '—');
  await threshold.fill('101');
  assert.ok(await page.locator('#save').isDisabled());
  await mode.selectOption('similar');
  assert.ok(await threshold.isDisabled());
  assert.ok(await page.locator('#save').isEnabled(), 'an inactive threshold cannot invalidate similar replay');
  await assertCount(page, 2151);
  const initial = await mean.innerText();
  assert.match(initial, /[-−]\$2\.68/);
  const means = page.locator('#metrics tr').filter({ hasText: '全局面の平均' });
  assert.match(await means.innerText(), /[-−]\$2\.68\s+[-−]\$1\.34/);

  const presets = page.locator('#presets');
  await presets.locator('summary').click();
  await presets.getByLabel('ルール名').fill(rule);
  await page.locator('details').filter({ has: page.locator('#feeBps') }).locator('summary').click();
  await page.locator('#feeBps').fill('');
  await presets.getByRole('button', { name: '条件を新しい版として保存' }).click();
  await presets.getByRole('status').filter({ hasText: '有効な値' }).waitFor();
  await page.locator('#feeBps').fill('3.5');
  await presets.getByRole('button', { name: '条件を新しい版として保存' }).click();
  await presets.getByRole('status').filter({ hasText: rule + ' v1' }).waitFor();
  await mode.selectOption('threshold');
  assert.ok(await threshold.isEnabled());
  assert.ok(await page.locator('#save').isDisabled(), 'an invalid threshold blocks its own mode');
  await presets.getByRole('button', { name: '選択した版を適用' }).click();
  assert.equal(await mode.inputValue(), 'similar');
  assert.equal(await mean.innerText(), initial);
  await page.locator('#save').click();
  await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();

  const slider = page.getByRole('slider', { name: /先物5分足/ });
  await page.locator('details').filter({ has: page.locator('#exitMode') }).locator('summary').click();
  await page.locator('#exitMode').selectOption('bracket');
  await page.locator('#targetPct').fill('-2');
  await page.locator('#exitMode').selectOption('time');
  await slider.press('ArrowLeft');
  assert.ok(await page.locator('#save').isEnabled(), 'a hidden invalid bracket must not set the new scenario price');
  await assertCount(page, 2150);
  // Three more steps change the reference to below-median volume.
  for (let i = 0; i < 3; i++) await slider.press('ArrowLeft');
  await assertCount(page, 2142);
  assert.match(await mean.innerText(), /[-−]\$2\.85/);
  await slider.press('Home');
  assert.equal(await mean.innerText(), '—');
  assert.notEqual(await page.locator('#top-profit').innerText(), '—', 'conditional exits remain available');
  assert.match(await page.locator('#estimate').textContent(), /現物|出来高/);
  await slider.press('End');
  await assertCount(page, 2151);
  await page.setViewportSize({ width: 375, height: 820 });
  await page.locator('details').filter({ has: page.locator('#evidence') }).locator('summary').first().click();
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await page.locator('nav [data-page="plans"]').click();
  await page.reload();
  await page.locator('.plan-item').filter({ hasText: rule }).waitFor();
  const plan = await saved(page, 'demo');
  assert.equal(plan.signalMode, 'similar');
  assert.equal(plan.preset.name, rule);
  assert.equal(plan.reference.time, Date.UTC(2026, 11, 7, 23, 55));
  assert.equal(plan.reference.move, -1);
  assert.ok(Math.abs(plan.reference.volumeRatio - 1.5168872452) < 1e-9);
  assert.equal(plan.evaluated, 2151);
  assert.equal(plan.results.cases.length, plan.evaluated);
  assert.ok(plan.results.cases.every(row => row.exitTime + bar <= plan.asOf));
  assert.ok(plan.results.cases.every(row => row.changePct < 0 && row.volumeRatio >= 1));
  const { earlier, later } = plan.results.split;
  for (const [stats, count, mean, comparison] of [
    [earlier, 1536, -2.6994314815, -1.3497157407],
    [later, 613, -2.6495674738, -1.3247837369],
  ]) {
    assert.equal(stats.count, count);
    assert.ok(Math.abs(stats.mean - mean) < 1e-9);
    assert.ok(Math.abs(stats.comparisonMean - comparison) < 1e-9);
  }
  await page.locator('.plan-item summary').filter({ hasText: '期間別の成績' }).click();
  const periods = await page.locator('.plan-item .replay-periods').innerText();
  assert.match(periods, /境界をまたぐ2件/);
  assert.match(periods, /前半.*1,536件\s+[-−]\$2\.70\s+[-−]\$1\.35/);
  assert.match(periods, /後半.*613件\s+[-−]\$2\.65\s+[-−]\$1\.32/);
  // Keep the live market response behind the user's plan interaction.
  const pending = Promise.withResolvers();
  const pendingURL = /^https:\/\/mainnet-api1\.bulk\.trade\/api\/v1\/klines/;
  const hold = async route => { await pending.promise; return fixture(route); };
  await context.route(pendingURL, hold);
  const id = 'delayed-market-plan';
  await page.evaluate(async ({plan,id}) => {
    await (await import('./storage.js')).addPlan({...plan,id,mode:'live'});
  }, {plan,id});
  try {
    await page.goto(dashboard + '?mode=live&venue=bulk&symbol=SOL#plans');
    await page.locator('.plan-item summary').filter({hasText:'期間別の成績'}).click();
    const split = page.locator('.plan-item .replay-periods');
    const before = await split.elementHandle();
    assert.match(await split.innerText(), /平均の開き/);
    assert.match(await page.locator('#status').textContent(), /取得しています/);
    pending.resolve();
    await page.locator('#status').filter({hasText:'公開市場 · BULK'}).waitFor();
    assert.ok(await split.evaluate((el,old) => el === old && el.closest('details').open, before));
    assert.match(await split.innerText(), /平均の開き/);
  } finally {
    pending.resolve();
    await context.unroute(pendingURL, hold);
    await page.evaluate(async id => (await import('./storage.js')).removePlan(id),id);
    await page.close();
  }
}

async function order(context) {
  const page = await context.newPage();
  await page.goto(venue);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.setUnit('SOL');
  // This fixture checks the fixed-time exit independently of the default target/stop replay.
  await panel.manage();
  await panel.read(root => {
    root.getElementById('order-rules').open = true;
    root.getElementById('timing-test').open = true;
  });
  await panel.select('exit-mode', 'time');
  await panel.select('signal-mode', 'threshold');
  await panel.simulator();
  await panel.select('side', 'long');
  await panel.click('#pick-size');
  await page.locator('#size').click();
  const ready = () => pauseUntil(async () => (await panel.observation())?.ready);
  const mean = () => panel.read(root => {
    const stats = root.getElementById('replay-stats');
    return stats.hidden ? '—' : root.getElementById('replay-mean').textContent;
  });
  await ready();
  assert.equal(await mean(), '—');
  await panel.manage();
  await panel.select('signal-mode', 'similar');
  await ready();
  assert.notEqual(await mean(), '—');
  assert.match(await panel.read(root => root.getElementById('signal-status').textContent), /上昇.*中央値以上.*31件/);
  await panel.read(root => {
    root.getElementById('order-rules').open = true;
    root.getElementById('rule-name').value = 'SOL replay';
  });
  await panel.click('#store-rule');
  await pauseUntil(() => panel.read(root =>
    root.getElementById('rule-list').selectedOptions[0]?.textContent === 'SOL replay · v1'));
  await panel.select('signal-mode', 'threshold');
  await ready();
  assert.equal(await mean(), '—');
  await panel.click('#apply-rule');
  await ready();
  assert.equal(await panel.read(root => root.getElementById('signal-mode').value), 'similar');
  assert.notEqual(await mean(), '—');
  const tabs = context.pages().length;
  await panel.manage();
  await panel.click('#order-analysis');
  const preview = await panel.read(root => {
    const table = root.querySelector('#insight .replay-table');
    return {
      headers: [...table.querySelectorAll('thead [aria-label]')].map(n => n.getAttribute('aria-label')),
      means: [...table.querySelectorAll('tbody tr:first-child [aria-label]')].map(n => n.getAttribute('aria-label')),
      periods: table.innerText,
      overflow: root.querySelector('.card').scrollWidth - root.querySelector('.card').clientWidth,
    };
  });
  assert.deepEqual(preview.headers, ['$202.00', '$101.00']);
  assert.equal(preview.means[0].replace(/^\+/, ''), await mean());
  assert.match(preview.periods, /70%.*\(20\)/);
  assert.match(preview.periods, /30%.*\(7\)/);
  assert.ok(preview.overflow <= 1);
  assert.equal(context.pages().length, tabs);
  let dashboard = await panel.openDetail('#analysis-dashboard');
  await dashboard.locator('#sample').filter({ hasText: '評価' }).waitFor();
  await dashboard.locator('#save:enabled').waitFor();
  assert.equal(await dashboard.locator('#signalMode').inputValue(), 'similar');
  assert.ok(await dashboard.locator('#thresholdPct').isDisabled());
  await assertCount(dashboard, 31);
  assert.match(await dashboard.locator('#presets [role="status"]').textContent(), /SOL replay v1/);
  await panel.closeDetail(dashboard);
  await panel.click('#panel-order');
  assert.equal(await panel.read(root => root.getElementById('signal-mode').value), 'similar');
  await panel.manage();
  await panel.click('#save');
  await pauseUntil(() => panel.read(root => root.getElementById('manage-status').textContent.includes('保存しました')));
  await panel.manage();
  await panel.click('#order-analysis');
  dashboard = await panel.openDetail('#analysis-dashboard', '#save:enabled');
  const plan = await saved(dashboard, 'live');
  assert.equal(plan.signalMode, 'similar');
  assert.equal(plan.preset.conditions.signalMode, 'similar');
  assert.equal(plan.reference.time, plan.quote.candleTime);
  assert.equal(plan.reference.move, 1);
  assert.equal(plan.reference.volumeRatio, 1);
  assert.equal(plan.evaluated, 31);
  // All fills in this fixture have the same open price. Saved split means
  // must agree with the overall mean at each of the order's two USD sizes.
  assert.equal(plan.notional, 202);
  assert.equal(plan.results.split.earlier.count, 20);
  assert.equal(plan.results.split.later.count, 7);
  for (const part of Object.values(plan.results.split)) {
    assert.ok(Math.abs(part.mean - plan.mean) < 1e-12);
    assert.ok(Math.abs(part.comparisonMean - plan.comparisonMean) < 1e-12);
  }
  await dashboard.locator('#signalMode').selectOption('threshold');
  assert.equal(await activeRule(dashboard), null, 'changing the entry rule clears the inherited version');
  const presets = dashboard.locator('#presets');
  await presets.locator('summary').click();
  await presets.getByRole('button', { name: '選択した版を適用' }).click();
  const reapplied = await activeRule(dashboard);
  assert.equal(reapplied.id, plan.preset.id, 'time-based panel rule remains active after dashboard reapplication');
  await dashboard.locator('.panel-settings > summary').click();
  const reload = async () => {
    await dashboard.locator('#reload').click();
    await dashboard.locator('#save:enabled').waitFor();
  };
  await reload();
  assert.deepEqual(await activeRule(dashboard), reapplied, 'reloading market data keeps the applied version');
  await dashboard.locator('#save').click();
  await dashboard.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
  const stored = await dashboard.evaluate(async () =>
    (await (await import('./storage.js')).allPlans()).find(p => p.dataMode === 'live'));
  assert.deepEqual(stored.preset, reapplied);
  await dashboard.locator('details').filter({ has: dashboard.locator('#exitMode') }).locator('summary').click();
  await dashboard.locator('#exitMode').selectOption('bracket');
  await dashboard.locator('#targetPct').fill('7');
  await dashboard.locator('#exitMode').selectOption('time');
  await reload();
  assert.equal(await activeRule(dashboard), null, 'reloading cannot certify edited panel exit widths');

  await presets.locator('summary').click();
  // Both valid endpoints can fall outside the panel's range after conversion to a percentage.
  const ratios = [];
  for (const [amount, comparison, percent] of [['0.11', '1.1', '1000'], ['0.07', '0.00007', '0.1']]) {
    const name = 'Ratio ' + percent;
    await dashboard.locator('#notional').fill(amount);
    await dashboard.locator('#compareNotional').fill(comparison);
    await presets.getByLabel('ルール名').fill(name);
    await presets.getByRole('button', { name: '条件を新しい版として保存' }).click();
    await presets.getByRole('status').filter({ hasText: name + ' v1' }).waitFor();
    ratios.push({ rule: await activeRule(dashboard), percent });
  }
  await dashboard.locator('#mode').selectOption('demo');
  assert.equal(await activeRule(dashboard), null, 'a live rule cannot tag a replay plan');
  await dashboard.locator('#mode').selectOption('live');
  await dashboard.locator('#save:enabled').waitFor();
  await presets.locator('summary').click();
  await presets.getByRole('button', { name: '選択した版を適用' }).click();
  assert.ok(await activeRule(dashboard));
  await dashboard.locator('#venue').selectOption('pacifica');
  assert.equal(await activeRule(dashboard), null, 'a BULK rule cannot tag a Pacifica plan');
  await panel.closeDetail(dashboard);
  await panel.click('#panel-order');
  await panel.manage();
  await panel.read(root => { root.getElementById('order-rules').open = false; });
  for (const { rule, percent } of ratios) {
    await panel.read(root => { root.getElementById('order-rules').open = true; });
    await pauseUntil(() => panel.read((root, id) =>
      [...root.getElementById('rule-list').options].some(opt => opt.value === id), rule.id));
    await panel.select('rule-list', rule.id);
    await panel.click('#apply-rule');
    await ready();
    assert.equal(await panel.read(root => !!root.getElementById('ratio')),false);
    assert.equal((await panel.observation()).notional,202,'legacy ratio '+percent+' keeps the entered size');
    await panel.read(root => { root.getElementById('order-rules').open = false; });
  }
}

async function main() {
  const options = launchOptions(true);
  options.args.push('--host-resolver-rules=MAP * ~NOTFOUND');
  const context = await chromium.launchPersistentContext('', options);
  try {
    context.setDefaultTimeout(10000);
    const errors = [];
    context.on('page', page => page.on('pageerror', error => errors.push(error.message)));
    await context.route(/^https?:/, fixture);
    const { manifest } = await workerInfo(context, 'ja');
    await demo(context, 'chrome-extension://' + manifest.id + '/dashboard.html');
    await order(context);
    assert.deepEqual(errors, []);
    console.log('PASS similar-market replay, as-of selection, saved plan, presets and BULK panel handoff');
  } finally {
    await context.close();
  }
}
main().catch(error => { console.error(error); process.exitCode = 1; });
