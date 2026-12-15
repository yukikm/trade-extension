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
    const screenshot = async name => {
      if (process.env.PANEL_SCREENSHOTS)
        await card.screenshot({path:require('node:path').join(process.env.PANEL_SCREENSHOTS, name + '-' + locale + '.png')});
    };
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
    const wait = async (notional, price, side) =>
      pauseUntil(async () => {
        const state = await panel.observation();
        return state.ready && state.notional === notional &&
          state.entryPrice === price && state.side === side && state;
      }, 5000, [venue, notional, price, side].join(' '));
    const cleared = () => panel.read(root => root.querySelector('#save').disabled &&
      root.querySelector('#order-pnl').hidden && root.querySelector('#order-actions').hidden &&
      root.querySelector('#n1').textContent === '—' && !root.querySelector('#order-history-preview').children.length);
    assert.ok(await cleared());
    const simplePlan = () => panel.read(root => {
      const form = root.getElementById('trade');
      return !root.querySelector('#ratio,#size-test,#ten-plan,#ten-targets,#order-settings,#account-tools,#hourly-test') &&
        ['save','order-analysis','order-rules','daily','position-change'].every(id =>
          root.getElementById('manage').contains(root.getElementById(id))) &&
        ![...form.querySelectorAll('details')].some(item => item.checkVisibility()) && !root.getElementById('manage').checkVisibility() &&
        [...form.querySelectorAll('input,select')].filter(field => field.checkVisibility()).map(field => field.id);
    });
    const fields = ['side','manual-size','manual-unit','entry','target','stop'];
    const inputTop = () => panel.read(root => root.getElementById('manual-size').getBoundingClientRect().top);
    const firstTop = await inputTop();
    assert.deepEqual(await simplePlan(),fields, 'no extra setup is offered before entering the size');
    assert.ok(await panel.read(root => !root.querySelector('#pick-size').checkVisibility() &&
      root.querySelector('#manual-mode').getAttribute('aria-pressed') === 'true' &&
      root.querySelector('#manual-unit').value === 'ETH'));
    if (venue === 'bulk') {
      await panel.manage();
      assert.ok(await panel.read(root => {
        const visible = id => root.getElementById(id).checkVisibility();
        return visible('start-plan') && visible('saved-plans') && !visible('plan-ready') &&
          !visible('daily') && !visible('order-history') &&
          ![...root.querySelectorAll('#manage input, #manage select')].some(field => field.checkVisibility());
      }), 'no empty plan actions, personal import or settings form on arrival');
      await screenshot('plans-empty');
      await toggle('position-change');
      await pauseUntil(() => panel.read(root => !!root.querySelector('#change-reference').value));
      assert.deepEqual(await panel.read(root => [...root.querySelectorAll('#manage input, #manage select')]
        .filter(field => field.checkVisibility()).map(field => field.id)), ['change-heldSide','change-held','change-basis']);
      await panel.select('change-heldSide','long');
      await fill('change-held','2');
      await fill('change-basis','1900');
      assert.ok(await panel.read(root => root.querySelector('#change-full [data-change-value=realized]').ariaLabel === '$197.80' &&
        !root.getElementById('change-order').checkVisibility() && !root.getElementById('change-fee').checkVisibility()));
      await screenshot('plans-close');
      await toggle('position-change');
      await panel.click('#start-plan');
      assert.equal(await panel.read(root => root.activeElement?.id),'manual-size');
    }
    await fill('manual-size', '0.25');
    const initial = await wait(500, 2000, 'long');
    assert.ok(Math.abs(firstTop - await inputTop()) < 2, 'the input stays in place as results appear');
    assert.ok(initial.takeProfit > 0 && initial.takeProfit < 10 && initial.stopLoss < -5,
      'default costs must reduce both exit amounts');
    assert.deepEqual(await simplePlan(), fields, 'show the same form after the first estimate');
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
      root.getElementById('replay-verdict').dataset.outcome === 'insufficient'), 'missing market data is distinct from zero wins');
    await panel.click('#manual-mode');
    await wait(100, 98.5, 'short');
    await ticket.fill('640');
    await wait(100, 98.5, 'short');
    assert.ok(await panel.read(root =>
      ['order-stop','order-target','n1'].every(id => root.getElementById(id).checkVisibility()) &&
      ['order-history','fee','daily-zone','save','order-analysis'].every(id => !root.getElementById(id).checkVisibility())));
    const previous = await panel.observation();
    await panel.manage();
    assert.ok(await panel.read(root => !root.getElementById('trade').checkVisibility() &&
      root.getElementById('position-change').checkVisibility() && root.getElementById('save').checkVisibility()));
    assert.ok(await panel.read(root => root.getElementById('plan-entry').innerText === '98.5' &&
      !root.getElementById('order-actual').checkVisibility() &&
      !root.getElementById('manage').innerText.match(/履歴を取り込む|Import trades|休止ルール|Order safeguards/)));
    await screenshot('plans-ready');
    await toggle('more-settings');
    await screenshot('plans-settings');
    await toggle('order-rules');
    await toggle('cost-test');
    await fill('fee','0.042');
    await pauseUntil(async () => (await panel.observation())?.ready);
    await panel.simulator();
    const costlier = await wait(100, 98.5, 'short');
    assert.ok(costlier.takeProfit < previous.takeProfit && costlier.stopLoss < previous.stopLoss);
    await panel.manage();
    await fill('fee','');
    assert.deepEqual(await wait(100, 98.5, 'short'), previous,
      'an unfinished optional fee uses default costs without blocking the main estimate');
    assert.ok(await panel.read(root => root.getElementById('store-rule').disabled &&
      root.getElementById('fee-summary').checkVisibility()), 'do not save an invalid fee as a preset');
    await panel.simulator();
    assert.deepEqual(await simplePlan(), fields);
    await panel.manage();
    await fill('fee','0.035');
    await pauseUntil(async () => (await panel.observation())?.ready);
    await panel.simulator();
    assert.deepEqual(await wait(100, 98.5, 'short'), previous);
    assert.deepEqual(await simplePlan(), fields, 'management is not part of a simulator reset');
    for (const width of [320,375,768,1280]) {
      await page.setViewportSize({width,height:820});
      assert.ok(await panel.read(root => {
        const card = root.querySelector('.card');
        return card.scrollWidth <= card.clientWidth + 1 && root.querySelector('#order-stop').checkVisibility();
      }), 'simulator should fit at ' + width);
    }
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    const plans = await panel.openDetail('#saved-plans');
    await plans.locator('.plan-item').filter({hasText: locale === 'ja' ? '手入力' : 'Manual size'}).first().waitFor();
    const saved = await plans.evaluate(async () => (await (await import('./storage.js')).allPlans())[0]);
    assert.deepEqual([saved.manualSize, saved.side, saved.inputUnit, saved.inputValue, saved.quote.price, saved.capture],
      [true, 'short', 'USD', 100, 98.5, undefined]);
    await panel.closeDetail(plans);
    await panel.simulator();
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
