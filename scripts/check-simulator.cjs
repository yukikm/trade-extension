// Installed extension in a disposable offline profile. Use real keyboard events
// in the panel, and verify that the exchange form never receives an edit.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const { urls, fixture } = require('./check-multi-market.cjs');

async function simulate(browser, venue, locale) {
  const page = await browser.newPage();
  const symbol = 'ETH';
  try {
    await page.goto(urls[venue](symbol));
    const card = page.locator('aside[aria-label="Perp Atlas"]');
    await card.waitFor();
    const panel = await panelDriver(page);
    const toggle = async id => {
      assert.ok(await panel.read((root, id) => {
        const summary = root.querySelector('#' + id + ' > summary');
        summary.focus();
        return root.activeElement === summary;
      },id),id + ' must be keyboard accessible');
      await page.keyboard.press('Enter');
    };
    const fill = async (id, value) => {
      assert.ok(await panel.read((root,id) => {
        const input = root.getElementById(id);
        if (!input.checkVisibility() || input.disabled) return false;
        input.focus();
        input.select();
        return root.activeElement === input;
      }, id), id + ' must be editable');
      if (value) await page.keyboard.insertText(value);
      else await page.keyboard.press('Backspace');
    };
    const wait = async (notional, price, side, comparison = notional / 2) =>
      pauseUntil(async () => {
        const state = await panel.observation();
        return state.ready && state.notional === notional && state.compareNotional === comparison &&
          state.entryPrice === price && state.side === side && state;
      }, 5000, [venue, notional, price, side].join(' '));
    const cleared = () => panel.read(root => root.querySelector('#save').disabled &&
      root.querySelector('#order-pnl').hidden && root.querySelector('#order-actions').hidden &&
      root.querySelector('#n1').textContent === '—' && !root.querySelector('#order-history-preview').children.length);
    assert.ok(await cleared());
    assert.ok(await panel.read(root => !root.querySelector('#pick-size').checkVisibility() &&
      root.querySelector('#manual-mode').getAttribute('aria-pressed') === 'true' &&
      root.querySelector('#manual-unit').value === 'ETH'));
    await fill('manual-size', '0.25');
    const initial = await wait(500, 2000, 'long');
    assert.ok(initial.takeProfit > initial.compareTakeProfit && initial.stopLoss < initial.compareStopLoss);
    await panel.select('side','short');
    await panel.select('manual-unit','USD');
    await fill('manual-size','210');
    await fill('entry','105');
    await wait(210, 105, 'short');
    assert.match(await panel.read(root => root.querySelector('#basis').textContent), /102\.9.*106\.05/);
    await fill('target','4');
    await fill('stop','2');
    const changed = await wait(210, 105, 'short');
    assert.ok(changed.takeProfit > 8 && changed.stopLoss < -4);
    assert.match(await panel.read(root => root.querySelector('#basis').textContent), /100\.8.*107\.1/);
    await fill('entry','abc');
    assert.ok(await cleared());
    await panel.click('#use-market');
    await wait(210, 2000, 'short');
    await fill('manual-size','0');
    assert.ok(await cleared());
    await fill('manual-size','100');
    await fill('entry','98.5');
    await wait(100, 98.5, 'short');
    await panel.click('#link-mode');
    assert.ok(await cleared(), 'manual values cannot become a linked order');
    await panel.click('#manual-mode');
    await wait(100, 98.5, 'short');
    assert.ok(await page.locator('input').evaluateAll(inputs => inputs.every(i => !i.value)));
    if (venue !== 'bulk') return;
    // A previously linked ticket must stop driving estimates once manual mode resumes.
    await panel.click('#link-mode');
    assert.ok(await panel.read(root => root.getElementById('unit').value === '' &&
      root.getElementById('signal-mode').value === 'similar' && root.getElementById('exit-mode').value === 'bracket'));
    await panel.click('#pick-size');
    await panel.click('#pick-size');
    assert.ok(await panel.read(root => root.getElementById('size-line').hidden));
    await panel.select('side','long');
    await panel.click('#pick-size');
    const ticket = page.locator('#orderForm input');
    await ticket.click();
    await ticket.fill('345');
    await wait(345, 2000, 'long');
    assert.equal((await panel.observation()).unit, 'USD', 'only the clicked field determines the linked unit');
    assert.ok(await panel.read(root => root.getElementById('replay-refresh').checkVisibility() &&
      !root.getElementById('order-ai').checkVisibility() && !root.getElementById('replay-stats').checkVisibility() &&
      !root.getElementById('ten-plan').checkVisibility()), 'missing market data is distinct from zero wins');
    await panel.click('#manual-mode');
    await wait(100, 98.5, 'short');
    await ticket.fill('640');
    await wait(100, 98.5, 'short');
    assert.ok(await panel.read(root =>
      ['order-stop','order-target','n1'].every(id => root.getElementById(id).checkVisibility()) &&
      ['n2','t2','s2','order-history','fee','ratio','daily-zone'].every(id => !root.getElementById(id).checkVisibility())));
    await toggle('order-settings');
    await toggle('cost-test');
    const previous = await panel.observation();
    await fill('fee','');
    assert.ok(await cleared());
    assert.ok(await panel.read(root => root.querySelector('#fee:invalid')?.checkVisibility()));
    await fill('fee','0.042');
    const costlier = await wait(100, 98.5, 'short');
    assert.ok(costlier.takeProfit < previous.takeProfit && costlier.stopLoss < previous.stopLoss);
    await fill('fee','0.035');
    assert.equal((await wait(100, 98.5, 'short')).takeProfit,previous.takeProfit);
    await toggle('cost-test');
    await toggle('size-test');
    await panel.click('#ratio-200');
    await wait(100, 98.5, 'short', 200);
    assert.ok(await panel.read(root => root.getElementById('ratio-200').getAttribute('aria-pressed') === 'true' &&
      root.getElementById('manual-size').value === '100'));
    await panel.click('#ratio-50');
    await wait(100, 98.5, 'short', 50);
    await fill('ratio','');
    assert.ok(await cleared());
    assert.ok(await panel.read(root => root.getElementById('ratio').checkVisibility() &&
      root.activeElement === root.getElementById('ratio')), 'ratio remains editable on error');
    await fill('ratio','25');
    await wait(100, 98.5, 'short', 25);
    assert.match(await panel.read(root => root.querySelector('#comparison-title').textContent), /25%/);
    assert.ok(await panel.read(root => ['n2','t2','s2','plan-profit','plan-loss'].every(id => root.getElementById(id).checkVisibility()) &&
      root.getElementById('plan-profit').textContent === root.getElementById('order-target').textContent &&
      root.getElementById('plan-loss').textContent === root.getElementById('order-stop').textContent));
    await toggle('order-settings');
    for (const width of [320,375,768,1280]) {
      await page.setViewportSize({width,height:820});
      assert.ok(await panel.read(root => {
        const card = root.querySelector('.card');
        return card.scrollWidth <= card.clientWidth + 1 && root.querySelector('#order-stop').checkVisibility();
      }), 'simulator should fit at ' + width);
    }
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => !root.getElementById('saved-plans').hidden));
    const plans = await panel.openDetail('#saved-plans');
    await plans.locator('.plan-item').filter({hasText: locale === 'ja' ? '手入力' : 'Manual size'}).first().waitFor();
    const saved = await plans.evaluate(async () => (await (await import('./storage.js')).allPlans())[0]);
    assert.deepEqual([saved.manualSize, saved.side, saved.inputUnit, saved.inputValue, saved.quote.price, saved.capture],
      [true, 'short', 'USD', 100, 98.5, undefined]);
    await panel.closeDetail(plans);
    await fill('manual-size','');
    assert.ok(await cleared());
  } finally { await page.close(); }
}

(async () => {
  const browser = await launchInstalled('ja-JP', ['--host-resolver-rules=MAP * ~NOTFOUND'], {offline:true});
  const errors = [];
  try {
    browser.setDefaultTimeout(7000);
    browser.on('weberror', error => errors.push(error.error().message));
    await browser.route(/^https?:/, fixture);
    for (const locale of ['ja','en']) {
      await workerInfo(browser, locale);
      for (const venue of Object.keys(urls)) await simulate(browser, venue, locale);
      console.log('PASS', locale, 'manual simulator, 5 venues, market and fixed prices, sizing, exits, mode changes and plans');
    }
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
})().catch(error => {console.error(error);process.exitCode = 1;});
