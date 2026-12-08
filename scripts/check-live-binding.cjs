// Exercise the isolated content script against DOM inputs with trusted Chromium clicks.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    const errors = [];
    const persisted = {};
    await page.exposeFunction('localArea', (op, payload) => {
      if (op === 'set') {
        Object.assign(persisted, payload);
        return;
      }
      if (op === 'remove') {
        delete persisted[payload];
        return;
      }
      if (op === 'get') return Object.hasOwn(persisted, payload) ? { [payload]: persisted[payload] } : {};
    });
    await page.addInitScript(() => {
      globalThis.chrome.storage = {
        local: {
          get: (key) => localArea('get', key),
          set: (record) => localArea('set', record),
          remove: (key) => localArea('remove', key),
        },
      };
    });
    page.on('pageerror', (error) => errors.push(error.message));
    await page.route('https://app.bulk.trade/**', (route) =>
      route.fulfill({
        contentType: 'text/html',
        body: `
      <main style="margin:130px 20px">
        <form>
          <label>Size <input name="size" inputmode="decimal" value="1.0"><span id="unit">SOL</span></label>
          <label>Limit price <input name="price" type="number" value="150"></label>
          <label>Collateral <input name="collateral" inputmode="decimal" value="200"></label>
          <label>Password <input type="password" name="pass"></label>
          <label>Notional USD <input type="text" name="notional" value="1,500.40"></label>
          <button type="submit">Venue order</button>
        </form>
      </main>`,
      })
    );
    await page.goto('https://app.bulk.trade/trade/SOL-USD');
    await page.addScriptTag({ path: path.join(__dirname, '../extension/live-binding.js') });
    await page.evaluate(() => {
      window.PerpAtlasDirection = { read: () => window.side || null };
      window.binding = PerpAtlasBinding.create();
      window.priceBinding = PerpAtlasBinding.create();
      window.submits = 0;
      document.querySelector('form').addEventListener('submit', (e) => {
        e.preventDefault();
        window.submits++;
      });
      for (const field of document.querySelectorAll('[type=password],[name=collateral]')) {
        Object.defineProperty(field, 'value', {
          get: () => {
            throw new Error('Read unrelated field');
          },
        });
      }
    });
    const choose = async (unit, id = 'binding') =>
      page.evaluate(([id, unit]) => window[id].pick(unit), [id, unit]);
    const value = (id = 'binding') => page.evaluate((id) => window[id].snapshot(), id);
    const waitValue = (expected, id = 'binding') =>
      page.waitForFunction(([id, v]) => window[id].snapshot().value === v, [id, expected]);
    const field = page.locator('input[name=size]');
    await choose('SOL');
    for (const selector of ['[type=password]', '[name=collateral]', '[name=price]', '[name=notional]']) {
      await page.locator(selector).click();
      assert.equal((await value()).status, 'picking');
    }
    await field.evaluate((el) => el.click());
    assert.equal((await value()).status, 'picking');
    await field.click();
    await waitValue(1);
    await field.fill('2.5');
    await waitValue(2.5);
    await page.evaluate(() => {
      window.side = 'short';
    });
    await page.waitForFunction(() => binding.snapshot().side === 'short');
    await field.evaluate((el) => {
      el.value = '3.5';
    });
    await waitValue(3.5);
    await choose('PRICE', 'priceBinding');
    await field.click();
    assert.equal((await value('priceBinding')).status, 'picking');
    await page.locator('[name=price]').click();
    await waitValue(150, 'priceBinding');
    await field.evaluate((el) => {
      const newField = el.cloneNode();
      newField.value = '4';
      el.replaceWith(newField);
    });
    await waitValue(4);
    await field.fill('');
    await waitValue(null);
    await field.fill('10x');
    await waitValue(null);
    await page.locator('#unit').evaluate((el) => (el.textContent = 'USD'));
    await page.waitForFunction(() => binding.snapshot().status === 'lost');
    await choose('USD');
    await page.locator('[name=notional]').click();
    await waitValue(1500.4);
    await choose('PRICE', 'priceBinding');
    await page.keyboard.press('Escape');
    await waitValue(150, 'priceBinding');
    await page.evaluate(() => history.pushState({}, '', '/trade/BTC-USD'));
    await page.waitForFunction(
      () => binding.snapshot().status === 'lost' && priceBinding.snapshot().status === 'lost'
    );
    for (const change of ['hidden', 'disabled', 'replaced']) {
      await choose('USD');
      const notional = page.locator('[name=notional]');
      await notional.click();
      await waitValue(1500.4);
      const state = await notional.evaluate((el, change) => {
        if (change === 'replaced') el.parentElement.replaceWith(el.parentElement.cloneNode(true));
        else el[change] = true;
        return binding.refresh();
      }, change);
      assert.equal(state.status, 'lost');
      assert.equal(state.value, null);
      if (change !== 'replaced')
        await notional.evaluate((el, change) => {
          el[change] = false;
        }, change);
    }
    assert.equal(await page.evaluate(() => window.submits), 0);
    await page.getByRole('button', { name: 'Venue order' }).click();
    assert.equal(await page.evaluate(() => window.submits), 1);
    await page.evaluate(() => {
      binding.destroy();
      priceBinding.destroy();
    });
    await page.evaluate(() => history.replaceState({}, '', '/trade/SOL-USD'));
    await page.setContent(`
      <main style="margin-top:100px"><div>
        <div><div><input inputmode="decimal" value="10"></div><div><div>
          <div aria-haspopup="menu"><div hidden><span id="bulk-alt-unit">SOL</span></div>
            <div><span id="bulk-unit">USD</span></div><div><svg></svg></div></div>
        </div></div></div>
        <label><input id="reduce" type="checkbox" name="orderOption"><span>削減のみ</span></label>
        <button type="button">買い / ロング</button><button type="button">売り / ショート</button>
      </div><div><label><input type="checkbox" checked>Reduce Only</label><button>Long / Buy</button></div></main>`);
    await page.addScriptTag({ path: path.join(__dirname, '../extension/live-direction.js') });
    await page.evaluate(() => { window.binding = PerpAtlasBinding.create(); });
    const bulkSize = page.locator('input[inputmode=decimal]');
    await choose('SOL');
    await bulkSize.click();
    assert.equal((await value()).status, 'picking');
    await choose('USD');
    await bulkSize.click();
    await waitValue(10);
    assert.equal(await page.evaluate(() => binding.canRemember()), false);
    const held = await page.evaluate(() => {
      document.querySelector('#reduce').checked = true;
      return binding.refresh(); // Same synchronous check the Save button performs.
    });
    assert.equal(held.status, 'closing');
    assert.equal(held.value, null);
    await page.locator('#reduce').uncheck();
    await waitValue(10);
    await page.locator('#bulk-alt-unit').evaluate((el) => { el.parentElement.hidden = false; });
    assert.equal((await page.evaluate(() => binding.refresh())).status, 'lost');
    for (const unit of ['SOL', 'USD']) {
      await choose(unit);
      await bulkSize.click();
      assert.equal((await value()).status, 'picking', 'conflicting visible denominations');
    }
    await page.locator('#bulk-unit').evaluate((el) => { el.parentElement.hidden = true; });
    await choose('SOL');
    await bulkSize.click();
    await waitValue(10);
    await bulkSize.evaluate((el) => {
      el.insertAdjacentHTML('afterend', '<span id="conflicting-badge">USD</span>');
    });
    assert.equal((await page.evaluate(() => binding.refresh())).status, 'lost');
    await choose('USD');
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'nearby badge conflicts with the unit selector');
    await page.evaluate(() => {
      document.querySelector('#conflicting-badge').remove();
      document.querySelector('[aria-haspopup="menu"]').remove();
      const input = document.querySelector('input[inputmode=decimal]');
      input.id = 'amount_usd';
      input.name = 'size_usd';
      input.setAttribute('aria-label', 'Notional USD');
      const label = document.createElement('label');
      label.htmlFor = input.id;
      label.innerHTML = 'Order size <span hidden>USD</span>';
      input.before(label);
    });
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'internal attributes and hidden label text cannot establish a unit');
    await page.locator('label[for=amount_usd] span').evaluate((el) => { el.hidden = false; });
    await bulkSize.click();
    await waitValue(10);
    await page.evaluate(() => binding.destroy());
    async function reload(url = 'https://app.bulk.trade/trade/SOL-USD') {
      await page.goto(url);
      await page.addScriptTag({ path: path.join(__dirname, '../extension/live-binding.js') });
      await page.evaluate(() => {
        window.binding = PerpAtlasBinding.create();
        const input = document.querySelector('input[name=size]');
        input.id = 'privateClientIdentifier';
        input.setAttribute('aria-label', 'Order size privateExample');
      });
    }
    const restore = () => page.evaluate(() => binding.restore('size'));
    await reload();
    await choose('SOL');
    await field.click();
    await field.fill('123456.7');
    assert.equal(await page.evaluate(() => binding.remember()), true);
    const [storageKey] = Object.keys(persisted);
    assert.match(storageKey, /^perp-atlas:binding:v1:bulk:sol-usd:size$/);
    const record = persisted[storageKey];
    assert.deepEqual(Object.keys(record).sort(), ['field', 'meaning', 'unit', 'version']);
    assert.match(record.field, /^[0-9a-f]{64}$/);
    assert.match(record.meaning, /^[0-9a-f]{64}$/);
    assert.doesNotMatch(JSON.stringify(persisted), /private|123456\.7/);
    await reload();
    assert.deepEqual(await restore(), { saved: true, restored: true });
    assert.equal((await value()).value, 1);
    await reload('https://app.bulk.trade/trade/SOL-USD?wallet=myPrivateAddress');
    assert.deepEqual(await restore(), { saved: false, restored: false });
    await reload('https://app.bulk.trade/trade/BTC-USD');
    assert.deepEqual(await restore(), { saved: false, restored: false });
    for (const kind of ['duplicate', 'unit', 'label', 'hidden', 'password', 'unlabelled']) {
      await reload();
      await field.evaluate((el, kind) => {
        if (kind === 'duplicate') el.parentNode.after(el.cloneNode());
        if (kind === 'unit') document.querySelector('#unit').textContent = 'USD';
        if (kind === 'label') el.setAttribute('aria-label', 'New order size');
        if (kind === 'hidden') el.hidden = true;
        if (kind === 'password') el.type = 'password';
        if (kind === 'unlabelled') {
          el.removeAttribute('aria-label');
          el.parentElement.replaceWith(el);
        }
      }, kind);
      assert.deepEqual(await restore(), { saved: true, restored: false }, kind);
      assert.equal((await value()).value, null);
    }
    await reload();
    const stale = await page.evaluate(async () => {
      const pending = binding.restore('size');
      binding.pick('PRICE');
      return await pending;
    });
    assert.deepEqual(stale, { saved: true, restored: false });
    await page.evaluate(() => binding.forget('size'));
    assert.deepEqual(persisted, {});
    await reload();
    assert.deepEqual(await restore(), { saved: false, restored: false });
    await page.route('https://app.pacifica.fi/**', (route) => route.fulfill({
      contentType: 'text/html',
      body: `<main style="margin-top:140px"><div id="placeorder-section">
        <div role="group" data-segmented-control="direction">
          <button type="button" aria-pressed="false">Buy SOL</button>
          <button type="button" aria-pressed="true">Sell SOL</button>
        </div>
        <button aria-haspopup="menu" aria-label="Order Type: Limit">Limit</button>
        <div><input id="price" placeholder="Price" value="150"><span></span><div><div><a>Mid</a><span>USD</span></div></div></div>
        <div><div><input id="sol" placeholder="Amount" value="1.25"><div><span>SOL</span></div></div>
          <div><input id="usd" placeholder="Amount" value="200"><div><span>USD</span></div></div></div>
        <div><input id="tp" placeholder="TP Price" value="160"><div><span>USD</span></div></div>
        <div><input id="pct" value="100"><div><span>%</span></div></div>
        <div><button id="reduce" role="switch" aria-checked="false"></button><input type="checkbox" aria-hidden="true"><span>Reduce Only</span></div>
        <button id="exits" role="switch" aria-label="TP/SL" aria-checked="false"></button>
      </div></main>`,
    }));
    await page.goto('https://app.pacifica.fi/trade/SOL');
    for (const file of ['live-direction.js', 'live-binding.js'])
      await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
    await page.evaluate(() => {
      window.binding = PerpAtlasBinding.create();
      window.priceBinding = PerpAtlasBinding.create();
    });
    await choose('SOL');
    for (const selector of ['#usd', '#pct', '#tp']) {
      await page.locator(selector).click();
      assert.equal((await value()).status, 'picking');
    }
    await page.locator('#sol').click();
    await waitValue(1.25);
    assert.equal((await value()).side, 'short');
    await choose('PRICE', 'priceBinding');
    await page.locator('#tp').click();
    assert.equal((await value('priceBinding')).status, 'picking');
    await page.locator('#price').click();
    await waitValue(150, 'priceBinding');
    await choose('USD');
    await page.locator('#usd').click();
    await waitValue(200);
    const refresh = () => page.evaluate(() => [binding.refresh(), priceBinding.refresh()]);
    for (const [control, status] of [['#reduce', 'closing'], ['#exits', 'held']]) {
      await page.locator(control).evaluate((el) => el.setAttribute('aria-checked', 'true'));
      assert.deepEqual((await refresh()).map((s) => [s.status, s.value]), [[status, null], [status, null]]);
      await page.locator(control).evaluate((el) => el.setAttribute('aria-checked', 'false'));
      assert.deepEqual((await refresh()).map((s) => s.value), [200, 150]);
    }
    const setMarket = (symbol) => page.locator('[data-segmented-control="direction"] button')
      .evaluateAll((buttons, symbol) => {
        buttons[0].textContent = 'Buy ' + symbol;
        buttons[1].textContent = 'Sell ' + symbol;
      }, symbol);
    await setMarket('BTC');
    assert.deepEqual((await refresh()).map((s) => [s.status, s.value]), [['lost', null], ['lost', null]]);
    await choose('USD');
    await page.locator('#usd').click();
    assert.equal((await value()).status, 'picking');
    await setMarket('SOL');
    assert.equal((await value()).status, 'picking');
    await page.locator('#usd').click();
    await waitValue(200);
    await page.locator('#usd + div').evaluate((el) => el.remove());
    assert.equal((await refresh())[0].status, 'lost');
    await choose('USD');
    await page.locator('#usd').click();
    assert.equal((await value()).status, 'picking');
    assert.deepEqual(errors, []);
    console.log(
      'PASS  User-chosen order fields, programmatic sizing, separate limit price, unit and route changes, guarded selection, verified opt-in restoration and venue form.'
    );
  } finally {
    await browser.close();
  }
}
main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
