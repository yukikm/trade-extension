// Real MV3 routing and storage, fresh browser profile, no live exchange traffic.
const assert = require('node:assert/strict');
const { launchInstalled, openDailyEditor, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const fixture = `<!doctype html><html lang="ja"><meta charset="utf-8">
  <body style="margin-left:50vw"><form>
    <fieldset><legend>売買方向</legend>
      <label><input type="radio" name="side" checked>買い / ロング</label>
      <label><input type="radio" name="side" id="short">売り / ショート</label>
    </fieldset>
    <label>数量 <input id="quantity" type="number" value="1"><span>SOL</span></label>
    <label><input type="checkbox" id="reduce">削減のみ</label>
  </form></body></html>`;

async function checkEnglish(panel) {
  const display = await panel.read(root => ({
    text: root.textContent,
    labels: Array.from(root.querySelectorAll('[aria-label]'), node => node.getAttribute('aria-label')),
    lang: root.host.lang,
  }));
  assert.equal(display.lang, 'en');
  assert.ok(display.labels.includes('Pre-trade analysis'));
  assert.ok(display.labels.includes('Close analysis panel'));
  assert.ok(display.labels.includes('Trade review'));
  assert.doesNotMatch([display.text, ...display.labels].join(' '), /[ぁ-んァ-ヶ一-龥]/);
  for (const label of ['View backtest', 'Daily P&L after downside',
    'Order safeguards', 'Save plan', 'Review', 'Saved plans']) assert.ok(display.text.includes(label), label);
}

async function editorCheck(page, panel) {
  const editor = await openDailyEditor(page, panel);
  assert.equal(await editor.locator('html').getAttribute('lang'), 'en');
  const amount = editor.getByLabel('Realized P&L (USD)');
  await amount.fill('1000000001');
  await editor.getByRole('button', { name: 'Apply to estimate' }).click();
  await editor.getByRole('alert').filter({ hasText: 'billion' }).waitFor();
  assert.doesNotMatch(await editor.locator('body').innerText(), /[ぁ-んァ-ヶ一-龥]/);
  await amount.fill('-127.45');
  await Promise.all([panel.waitForClose(editor), editor.locator('#baseline').press('Enter')]);
  await page.bringToFront();
  await pauseUntil(() => panel.read(root =>
    root.querySelector('#daily-status .private-amount')?.getAttribute('aria-label') === '-$127.45'));
  assert.equal(await page.evaluate(() => window.find('127.45', false, false, true)), false);
}

(async () => {
  const context = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    context.setDefaultTimeout(8000);
    const errors = [];
    context.on('weberror', event => errors.push(event.error().message));
    const startup = new Set(context.pages());
    await context.route(/^https?:/, route => {
      const request = route.request(), url = new URL(request.url());
      // macOS Chromium may treat the AppleLanguages argument as a startup URL.
      if (process.platform === 'darwin' && url.hostname === '(en-us)' && request.isNavigationRequest() &&
          startup.has(request.frame().page())) return route.abort();
      if (request.url() === venue) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: fixture });
      if (request.method() !== 'GET' || !['mainnet-api1.bulk.trade', 'api.geckoterminal.com'].includes(url.hostname))
        errors.push(request.method() + ' ' + url.hostname);
      return route.fulfill({ status: 503, body: 'Offline fixture' });
    });
    const { worker } = await workerInfo(context);
    const info = await worker.evaluate(async () => ({
      locale: chrome.i18n.getUILanguage(), saved: await chrome.storage.local.get('perp-atlas/language'),
      title: await chrome.action.getTitle({}), description: chrome.runtime.getManifest().description,
    }));
    assert.match(info.locale, /^en\b/);
    assert.deepEqual(info.saved, {});
    assert.match(info.title, /Open Perp Atlas/);
    assert.match(info.description, /Estimate P&L/);

    const page = await context.newPage();
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await pauseUntil(() => panel.read(root => root.getElementById('market-info').textContent.includes('Use a limit price')));
    await checkEnglish(panel);
    assert.ok(await panel.read(root => {
      const visible = id => root.getElementById(id).checkVisibility();
      return root.getElementById('order-intro').innerText.includes('never places orders') &&
        visible('link-mode') && !visible('pick-size') && visible('target') && visible('stop') &&
        !visible('order-pnl') && !visible('n1') && !visible('save');
    }), 'start with manual estimates, visible exits and no empty P&L table');
    await panel.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(() => panel.read(root => root.getElementById('status').innerText.includes('Market price unavailable.')));
    assert.equal((await panel.observation()).ready, false);
    await panel.read(root => root.getElementById('entry').focus());
    await page.keyboard.type('105');
    await pauseUntil(async () => {
      const state = await panel.observation();
      return state.ready && state.entryPrice === 105 && state.notional === 210 && state.compareNotional === 105;
    });
    assert.equal(await page.locator('#quantity').inputValue(), '1');
    await panel.setUnit('SOL');
    assert.ok(await panel.read(root => root.getElementById('pick-size').checkVisibility() &&
      root.getElementById('manual-mode').checkVisibility()), 'offer field selection and a way back to manual entry');
    assert.match(await panel.read(root => root.getElementById('status').innerText), /click the size field/);
    await panel.click('Select order size field');
    const size = page.locator('#quantity');
    await size.click();
    await panel.select('source', 'manual');
    await panel.read(root => {
      const price = root.getElementById('manual');
      price.value = '120';
      price.dispatchEvent(new Event('input'));
    });
    await pauseUntil(async () => {
      const state = await panel.observation();
      return state.ready && state.notional === 120 && state.side === 'long';
    });
    const outcomes = () => panel.read(root => {
      const get = id => root.getElementById(id);
      return { visible:get('order-pnl').checkVisibility(), target:get('order-target').textContent,
        stop:get('order-stop').textContent, expanded:get('h1').checkVisibility() };
    });
    assert.deepEqual(await outcomes(), { visible:true, target:'+$2.27', stop:'-$1.33', expanded:false });
    assert.ok(await panel.read(root => {
      const visible = id => root.getElementById(id).checkVisibility();
      return ['n1','t1','s1'].every(visible) &&
        ['ratio','n2','t2','s2','fee','signal-mode','daily','position-change'].every(id => !visible(id));
    }), 'show the entered plan first and keep optional comparisons and account tools closed');
    const comparison = await panel.observation();
    assert.deepEqual([comparison.compareNotional, comparison.compareTakeProfit, comparison.compareStopLoss],
      [60, 1.13, -0.67], 'half-size outcomes use the same target, stop and costs');
    async function toggle(id, key) {
      assert.ok(await panel.read((root, id) => {
        const summary = root.querySelector('#' + id + ' > summary');
        summary.focus();
        return root.activeElement === summary;
      }, id), id + ' keyboard focus');
      await page.keyboard.press(key);
    }
    await toggle('order-settings', 'Enter');
    assert.equal((await outcomes()).expanded, false);
    await toggle('size-test', 'Enter');
    assert.ok((await outcomes()).expanded);
    assert.ok(await panel.read(root => {
      const get = id => root.getElementById(id);
      const current = ['plan-notional','plan-profit','plan-loss'];
      return ['ratio', ...current, 'n2','t2','s2'].every(id => get(id).checkVisibility()) &&
        ['n1','t1','s1'].every((id, i) => get(id).textContent === get(current[i]).textContent);
    }), 'the size comparison shows the same current plan alongside the alternative');
    await toggle('size-test', 'Space');
    assert.equal((await outcomes()).expanded, false);
    await toggle('cost-test', 'Enter');
    assert.ok(await panel.read(root => ['fee','slip','carry'].every(id =>
      root.getElementById(id).checkVisibility())), 'fee settings can be reached without opening the size comparison');
    await toggle('cost-test', 'Space');
    await toggle('order-settings', 'Space');
    assert.deepEqual(await panel.observation(),comparison,'reviewing size scenarios keeps the original plan');
    assert.ok(await panel.read(root =>
      getComputedStyle(root.getElementById('n1')).color === getComputedStyle(root.querySelector('.card')).color),
    'neutral amounts should inherit the panel foreground');
    await size.fill('2');
    await page.locator('#short').check();
    await pauseUntil(async () => {
      const state = await panel.observation();
      return state.ready && state.notional === 240 && state.compareNotional === 120 && state.side === 'short';
    });
    // The local position calculator follows the actual base-size digits,
    // even if a size change would be invisible in a binary floating point value.
    const positionType = () => panel.read(root => root.querySelector('[data-change-type]')?.dataset.changeType);
    await panel.read(root => {
      for (const [key,value] of Object.entries({ heldSide:'long', held:'2', basis:'99' })) {
        const input = root.getElementById('change-' + key);
        input.value = value;
        input.dispatchEvent(new Event('input'));
      }
    });
    assert.equal(await positionType(), 'close');
    await size.fill('2.000000000000000001');
    await pauseUntil(async () => await positionType() === 'reverse');
    await size.fill('2');
    await pauseUntil(async () => await positionType() === 'close');
    await page.locator('#reduce').check();
    await pauseUntil(() => panel.read(root => root.getElementById('save').disabled &&
      root.getElementById('status').textContent.includes('reduce-only')));
    assert.deepEqual(await outcomes(), { visible:false, target:'—', stop:'—', expanded:false },
      'reduce-only cannot leave a new position estimate on screen');
    assert.equal(await panel.read(root => root.getElementById('change-order').value), '');
    assert.equal(await panel.read(root => root.querySelector('[data-change-value]') === null), true);
    await page.locator('#reduce').uncheck();
    await pauseUntil(async () => (await panel.observation()).ready);
    await panel.read(root => {
      const summary = [...root.querySelectorAll('summary')].find(node => node.textContent === 'Order safeguards');
      summary.parentElement.open = true;
    });
    await panel.click('Enable in this tab');
    await pauseUntil(() => panel.read(root => root.textContent.includes('Check the public address')));
    await editorCheck(page, panel);
    await panel.click('Save plan');
    await pauseUntil(() => panel.read(root => root.getElementById('status').textContent.includes('Plan saved on this device')));
    await checkEnglish(panel);
    const plans = await panel.openDetail('#saved-plans');
    await plans.locator('.plan-item').filter({ hasText: '127.45' }).waitFor();
    const [saved] = await plans.evaluate(async () => (await import('./storage.js')).allPlans());
    assert.deepEqual([saved.side, saved.inputValue, saved.notional, saved.quote.priceKind, saved.dailyProjection.baseline],
      ['short', 2, 240, 'manual', -127.45]);

    // The preference wins over the browser language on a fresh tab. The
    // existing English panel keeps its inputs, and the venue stays Japanese.
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'ja' }));
    const other = await context.newPage();
    await other.goto(venue);
    await other.locator('aside[aria-label="Perp Atlas"][lang="ja"]').waitFor();
    const jp = await panelDriver(other);
    assert.equal(await jp.read(root => root.getElementById('pick-size').textContent), '注文数量欄を選択');
    assert.match(await jp.read(root => root.getElementById('order-intro').innerText), /損益.*発注はしません/);
    assert.equal(await jp.read(root => root.querySelector('#position-change summary').textContent), '保有中の取引を決済したら？');
    assert.equal(await jp.read(root => root.querySelector('.card').getAttribute('aria-label')), '注文前分析');
    // The worker briefly caches failed reads. Its previous English failure
    // must not be combined with the Japanese recovery instructions here.
    const failure = await pauseUntil(() => jp.read(root => {
      const text = root.getElementById('market-info').textContent;
      return text.includes('503') && text;
    }), 8000, 'Japanese market failure after switching language');
    assert.match(failure, /市場APIが HTTP 503.*指値欄または想定入口価格/);
    assert.equal(await page.locator('html').getAttribute('lang'), 'ja');
    assert.equal(await size.inputValue(), '2');
    assert.equal(await panel.read(root => root.getElementById('save').textContent), 'Saved');
    assert.deepEqual(errors, []);
    console.log('PASS English MV3 panel, Japanese venue controls, manual estimate, daily editor, saved plan and language override');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
