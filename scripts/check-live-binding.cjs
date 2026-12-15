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
          <label>Contract size SOL <input name="contracts" inputmode="decimal" value="20"></label>
          <label>Collateral <input name="collateral" inputmode="decimal" value="200"></label>
          <label>Password <input type="password" name="pass"></label>
          <label>Notional USD <input type="text" name="notional" value="1,500.40"></label>
          <label><input id="ambiguous" inputmode="decimal" value="150"><span>USD</span></label>
          <button type="submit">Venue order</button>
        </form>
      </main>`,
      })
    );
    await page.goto('https://app.bulk.trade/trade/SOL-USD');
    await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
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
      for (const field of document.querySelectorAll('[type=password],[name=collateral],#ambiguous')) {
        Object.defineProperty(field, 'value', {
          get: () => {
            throw new Error('Read unrelated field');
          },
        });
      }
    });
    const choose = async (unit, id = 'binding') =>
      page.evaluate(([id, unit]) => window[id].pick(unit), [id, unit]);
    const pickSize = () => page.evaluate(() => binding.pickSize());
    const value = (id = 'binding') => page.evaluate((id) => window[id].snapshot(), id);
    const waitValue = (expected, id = 'binding') =>
      page.waitForFunction(([id, v]) => window[id].snapshot().value === v, [id, expected]);
    const field = page.locator('input[name=size]');
    await pickSize();
    assert.equal((await value()).unit, null);
    for (const selector of ['[type=password]', '[name=contracts]', '[name=collateral]', '[name=price]', '#ambiguous']) {
      await page.locator(selector).click();
      const state = await value();
      assert.deepEqual([state.status, state.unit, state.value], ['picking', null, null]);
      assert.match(state.message, /単位.*注文数量欄/);
    }
    await field.evaluate(el => el.click());
    assert.equal((await value()).status, 'picking', 'untrusted clicks cannot identify a quantity');
    await page.keyboard.press('Escape');
    await field.click();
    assert.equal((await value()).status, 'idle', 'Escape removes the auto picker');
    await pickSize();
    await field.click();
    assert.equal((await value()).unit, 'SOL');
    await waitValue(1);
    await pickSize();
    await page.locator('[name=notional]').click();
    assert.equal((await value()).unit, 'USD');
    await waitValue(1500.4);
    await pickSize();
    await page.keyboard.press('Escape');
    assert.equal((await value()).unit, 'USD', 'Canceling a new pick keeps the old verified unit');
    await waitValue(1500.4);
    await page.evaluate(() => binding.reset());
    await choose('SOL');
    for (const selector of ['[type=password]', '[name=contracts]', '[name=collateral]', '[name=price]', '[name=notional]']) {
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
    await choose('USD');
    await page.locator('[name=notional]').click();
    assert.equal((await value()).status, 'picking', 'USD alone cannot identify the new market');
    await page.evaluate(() => document.querySelector('main').insertAdjacentHTML('afterbegin',
      '<div><h1>BTC-USD</h1><div><h4>Perp</h4></div></div>'));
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
      <main style="margin-top:100px"><div id="orderForm">
        <div><div><input inputmode="decimal" value="10"></div><div><div>
          <div aria-haspopup="menu"><div hidden><span id="bulk-alt-unit">SOL</span></div>
            <div><span id="bulk-unit">USD</span></div><div><svg></svg></div></div>
        </div></div></div>
        <label><input id="reduce" type="checkbox" name="orderOption"><span>削減のみ</span></label>
        <button type="button">買い / ロング</button><button type="button">売り / ショート</button>
      </div><div><label><input type="checkbox" checked>Reduce Only</label><button>Long / Buy</button></div></main>`);
    await page.addScriptTag({ path: path.join(__dirname, '../extension/live-direction.js') });
    await page.evaluate(() => { window.binding = PerpAtlasBinding.create(); });
    await page.addScriptTag({ path: path.join(__dirname, '../extension/bulk-guard-form.js') });
    const bulkSize = page.locator('input[inputmode=decimal]');
    assert.equal(await bulkSize.evaluate(input => PerpAtlasBinding.isOrderField(input)), true,
      'the anonymous native size selector should return the panel to Simulator');
    await choose('PRICE');
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'a USD quantity menu is not a limit price');
    await page.evaluate(() => {
      binding.destroy();
      window.binding = PerpAtlasBinding.create({ changedMarket: true });
    });
    await choose('USD');
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'a return to SOL must wait for the market heading');
    await pickSize();
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'auto detection also requires the new market heading');
    await page.evaluate(() => {
      binding.destroy();
      window.binding = PerpAtlasBinding.create();
    });
    await choose('SOL');
    await bulkSize.click();
    assert.equal((await value()).status, 'picking');
    await pickSize();
    await bulkSize.click();
    assert.equal((await value()).unit, 'USD', 'use only the visible choice in the native menu');
    await waitValue(10);
    await choose('USD');
    await bulkSize.click();
    await waitValue(10);
    assert.equal(await page.evaluate(() => binding.canRemember()), false);
    const changedHeader = await page.evaluate(() => {
      const header = document.createElement('h1');
      header.textContent = 'BTC-USD';
      document.querySelector('main').prepend(header);
      const state = binding.refresh();
      header.remove();
      return state;
    });
    assert.equal(changedHeader.status, 'lost', 'a conflicting market heading must invalidate SOL even without a Perp badge');
    await choose('USD');
    await bulkSize.click();
    await waitValue(10);
    const held = await page.evaluate(() => {
      document.querySelector('#reduce').checked = true;
      return binding.refresh(); // Same synchronous check the Save button performs.
    });
    assert.equal(held.status, 'closing');
    assert.equal(held.value, null);
    assert.deepEqual(held.positionOrder, {size:{kind:'usd', raw:'10'}, ticket:{operation:'reduceOnly'}});
    const checkbox = page.locator('#reduce');
    await checkbox.evaluate(el => { el.indeterminate = true; });
    assert.equal((await page.evaluate(() => binding.refresh())).positionOrder, null,
      'an indeterminate reduce-only checkbox cannot authorize a position preview');
    await checkbox.evaluate(el => { el.indeterminate = false; });
    await page.locator('#reduce').uncheck();
    await waitValue(10);
    await page.locator('#bulk-alt-unit').evaluate((el) => { el.parentElement.hidden = false; });
    assert.equal((await page.evaluate(() => binding.refresh())).status, 'lost');
    for (const unit of ['SOL', 'USD']) {
      await choose(unit);
      await bulkSize.click();
      assert.equal((await value()).status, 'picking', 'conflicting visible denominations');
    }
    await pickSize();
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'auto detection rejects conflicting denominations');
    await page.locator('#bulk-unit').evaluate((el) => { el.parentElement.hidden = true; });
    await bulkSize.click();
    assert.equal((await value()).unit, 'SOL');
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
    await pickSize();
    await bulkSize.click();
    assert.equal((await value()).status, 'picking', 'auto detection ignores hidden labels and attributes');
    await page.locator('label[for=amount_usd] span').evaluate((el) => { el.hidden = false; });
    await bulkSize.click();
    await waitValue(10);
    await page.evaluate(() => binding.destroy());
    async function reload(url = 'https://app.bulk.trade/trade/SOL-USD') {
      await page.goto(url);
      await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
      await page.addScriptTag({ path: path.join(__dirname, '../extension/live-binding.js') });
      await page.evaluate(() => {
        window.binding = PerpAtlasBinding.create();
        const input = document.querySelector('input[name=size]');
        input.id = 'privateClientIdentifier';
        input.setAttribute('aria-label', 'Order size privateExample');
      });
    }
    for (const ticker of ['1000PEPE', 'ABC-V2', 'XYZ.1', 'NEW_LISTING']) {
      await reload('https://app.bulk.trade/trade/' + ticker + '-USD');
      await page.evaluate(ticker => {
        const heading = document.createElement('h1');
        heading.textContent = ticker + '-USD';
        document.querySelector('main').prepend(heading);
        document.querySelector('#unit').textContent = ticker;
      }, ticker);
      await choose(ticker);
      await field.click();
      assert.equal((await value()).value, 1);
      await page.locator('#unit').evaluate(el => { el.textContent = 'ABC'; });
      assert.equal((await page.evaluate(() => binding.refresh())).status, 'lost');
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
    await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
    for (const file of ['live-direction.js', 'live-binding.js'])
      await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
    await page.evaluate(() => {
      window.binding = PerpAtlasBinding.create();
      window.priceBinding = PerpAtlasBinding.create();
    });
    await pickSize();
    await page.locator('#price').click();
    assert.equal((await value()).status, 'picking');
    await page.locator('#usd').click();
    assert.equal((await value()).unit, 'USD');
    await waitValue(200);
    await pickSize();
    await page.locator('#sol').click();
    assert.equal((await value()).unit, 'SOL');
    await waitValue(1.25);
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
      if (control === '#reduce') {
        const [size, price] = await refresh();
        assert.deepEqual(size.positionOrder, {size:{kind:'usd', raw:'200'}, ticket:{operation:'reduceOnly'}});
        assert.equal(size.side, 'short');
        assert.equal(price.rawValue, '150');
        await page.locator('#exits').evaluate(el => el.setAttribute('aria-checked', 'true'));
        const [mixed, mixedPrice] = await refresh();
        assert.equal(mixed.positionOrder, null);
        assert.equal(mixedPrice.rawValue, null);
        await page.locator('#exits').evaluate(el => el.setAttribute('aria-checked', 'false'));
      }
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
    await pickSize();
    await page.locator('#usd').click();
    assert.equal((await value()).status, 'picking');
    assert.match((await value()).message, /SOL市場/);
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
    await checkPhoenix(page);
    await checkJupiter(page);
    await checkGMTrade(page);
    assert.deepEqual(errors, []);
    console.log(
      'PASS  Five-venue size detection, explicit units, guarded selection, separate limit price, route changes and verified opt-in restoration.'
    );
  } finally {
    await browser.close();
  }
}

async function checkGMTrade(page) {
  const [url, ticket] = require('./guard-tickets.cjs').gmtrade;
  await page.route('https://gmtrade.xyz/**', route => route.fulfill({
    contentType: 'text/html', body: '<main style="margin-top:120px">' + ticket + '</main>',
  }));
  await page.goto(url);
  for (const file of ['history-market.js', 'gmtrade-live-form.js', 'live-binding.js'])
    await page.addScriptTag({ path: path.join(__dirname, '../extension', file) });
  await page.evaluate(() => { window.binding = PerpAtlasBinding.create(); });
  const size = page.locator('.tradeBox-exchangeForm-sizeInputCom input');
  const unit = page.locator('.item-select--sizeUnit span');
  for (const denomination of ['SOL', 'USD']) {
    await unit.evaluate((el, token) => { el.textContent = token; }, denomination);
    if (denomination === 'USD') assert.equal(await page.evaluate(() => binding.refresh().status), 'lost');
    await page.evaluate(() => binding.pickSize());
    await size.click();
    const state = await page.evaluate(() => binding.refresh());
    assert.deepEqual([state.unit, state.value, state.side], [denomination, 1.5, 'long']);
  }
}

async function checkJupiter(page) {
  await page.route('https://jup.ag/**', (route) => route.fulfill({
    contentType: 'text/html', body: `
      <aside id="perps-market-sidebar"><button aria-current="true" aria-label="Select SOL market">SOL</button></aside>
      <section>
        <div role="radiogroup" aria-label="Trade side">
          <button role="radio" aria-label="Long" aria-checked="true">Long/Buy</button>
          <button role="radio" aria-label="Short" aria-checked="false">Short/Sell</button>
        </div>
        <div role="tablist"><button role="tab" aria-selected="true">Market</button>
          <button role="tab" aria-selected="false">Limit</button></div>
        <input inputmode="decimal" aria-label="Collateral amount" value="1">
        <button role="switch" aria-label="Add TP/SL" aria-checked="false">Add TP/SL</button>
        <button type="button" id="entry"><span aria-live="polite" aria-atomic="true">Long/Buy 9.93 SOL</span></button>
        <button type="button" id="exit">Close position</button>
      </section>`,
  }));
  await page.goto('https://jup.ag/perps/long/SOL');
  await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
  for (const file of ['jupiter-binding.js', 'live-binding.js'])
    await page.addScriptTag({ path: path.join(__dirname, '../extension', file) });
  await page.evaluate(() => { window.binder = PerpAtlasBinding.create(); binder.pick('SOL'); });
  assert.match(await page.evaluate(() => binder.snapshot().message), /Amount（担保）/);
  const collateral = page.getByRole('textbox', { name: 'Collateral amount' });
  await collateral.click();
  assert.equal(await page.evaluate(() => binder.refresh().value), 9.93);
  await page.evaluate(() => binder.pickSize());
  assert.match(await page.evaluate(() => binder.snapshot().message), /Amount（担保）/);
  await collateral.click();
  const before = await page.evaluate(() => binder.refresh());
  assert.deepEqual([before.unit, before.value], ['SOL', 9.93]);
  assert.deepEqual(before.positionOrder, {size:{kind:'displayed', raw:'9.93'}, ticket:{operation:'open', leg:'long'}});
  assert.equal(before.rawValue, null);
  const isAction = (id) => collateral.evaluate((input, id) =>
    PerpAtlasJupiter.isEntryAction(input, document.getElementById(id)), id);
  assert.equal(await isAction('entry'), true);
  assert.equal(await isAction('exit'), false);
  const exits = page.getByRole('switch', { name: 'Add TP/SL' });
  await exits.evaluate(button => button.setAttribute('aria-checked','true'));
  assert.equal(await isAction('entry'), false);
  assert.equal(await collateral.evaluate(input =>
    PerpAtlasJupiter.isTicketAction(input, document.getElementById('entry'))), true);
  await exits.evaluate(button => button.setAttribute('aria-checked','false'));
  await collateral.fill('1,000.25');
  assert.notEqual((await page.evaluate(() => binder.refresh())).fingerprint, before.fingerprint,
    'collateral edits invalidate a rounded summary even if the displayed size is unchanged');
  assert.equal(await page.evaluate(() => binder.refresh().value), 9.93);
  await collateral.fill('1,00.25');
  assert.equal(await page.evaluate(() => binder.refresh().value), null);
  await collateral.fill('1');
  const short = page.getByRole('radio', { name: 'Short', exact: true });
  await short.evaluate(button => button.removeAttribute('aria-checked'));
  assert.equal(await page.evaluate(() => binder.refresh().status), 'held');
  assert.equal(await isAction('entry'), false);
  await short.evaluate(button => button.setAttribute('aria-checked', 'false'));
  await page.locator('#entry span').evaluate((e) => { e.textContent = 'Loading...'; });
  assert.equal(await page.evaluate(() => binder.refresh().value), null);
  assert.equal(await isAction('entry'), false);
  await page.locator('#entry span').evaluate((e) => { e.textContent = 'Short/Sell 5 SOL'; });
  assert.equal(await page.evaluate(() => binder.refresh().value), null);
  await page.locator('#entry span').evaluate((e) => { e.textContent = 'Long/Buy 9.93 SOL'; });
  await page.getByRole('tab', { name: 'Market' }).evaluate((b) => b.setAttribute('aria-selected', 'false'));
  await page.getByRole('tab', { name: 'Limit' }).evaluate((b) => b.setAttribute('aria-selected', 'true'));
  assert.equal(await page.evaluate(() => binder.refresh().status), 'held');
  assert.equal(await isAction('entry'), false);
  await page.evaluate(() => {
    const price = document.createElement('input');
    price.ariaLabel = 'Limit price';
    price.inputMode = 'decimal';
    price.value = '$60.12';
    document.querySelector('section').prepend(price);
    window.limitBinder = PerpAtlasBinding.create();
    limitBinder.pick('PRICE');
  });
  await page.getByRole('textbox', { name: 'Limit price' }).click();
  assert.equal(await page.evaluate(() => limitBinder.refresh().value), 60.12);
  assert.equal(await page.evaluate(() => binder.refresh().value), 9.93);
  await page.getByRole('textbox', { name: 'Limit price' }).fill('$1,510.23');
  assert.equal(await page.evaluate(() => limitBinder.refresh().value), 1510.23);
  const ambiguous = await page.evaluate(() => {
    const second = document.querySelector('section').cloneNode(true);
    second.querySelector('[aria-label="Limit price"]').value = '$1,010';
    document.body.append(second);
    const values = [binder.refresh().value, limitBinder.refresh().value];
    second.remove();
    return values;
  });
  assert.deepEqual(ambiguous, [null, null], 'visible duplicate tickets cannot supply different inputs');
  assert.equal(await page.evaluate(() => limitBinder.refresh().value), 1510.23);
  await page.getByRole('textbox', { name: 'Limit price' }).evaluate((el) => el.setAttribute('aria-invalid','true'));
  assert.equal(await page.evaluate(() => binder.refresh().status), 'held');
  assert.equal(await isAction('entry'), false);
  await page.getByRole('textbox', { name: 'Limit price' }).evaluate((el) => el.remove());
  await page.getByRole('tab', { name: 'Limit' }).evaluate((b) => b.setAttribute('aria-selected', 'false'));
  await page.getByRole('tab', { name: 'Market' }).evaluate((b) => b.setAttribute('aria-selected', 'true'));
  await page.locator('#perps-market-sidebar button').evaluate((b) => b.setAttribute('aria-label', 'Select BTC market'));
  assert.equal(await page.evaluate(() => binder.refresh().status), 'lost');
  assert.equal(await isAction('entry'), false);
  await page.locator('#perps-market-sidebar button').evaluate((b) => b.setAttribute('aria-label', 'Select SOL market'));
  assert.equal(await page.evaluate(() => binder.refresh().status), 'lost', 'a market mismatch requires a new pick');
}

async function checkPhoenix(page) {
  const ticket = `<section role="tabpanel" id="desktop-content-orderEntry" data-state="active">
    <div role="tablist"><button role="tab" aria-selected="false">Market</button>
      <button role="tab" aria-selected="true">Limit</button><button role="tab" aria-selected="false">Advanced</button></div>
    <div role="radiogroup"><button role="radio" aria-checked="false">Long/Buy</button>
      <button role="radio" aria-checked="true">Short/Sell</button></div>
    <div data-disabled="false" data-state="default">
      <div><label for="order-size-input"><span>Order Size</span></label>
        <div data-input-frame-action="true"><button id="unit">SOL</button></div></div>
      <div data-input-frame-control="true"><span><input id="order-size-input" inputmode="decimal" value="1.5"></span></div>
    </div>
    <div data-disabled="false" data-state="default"><label for="price">Limit Price</label>
      <div data-input-frame-control="true"><span><span id="prefix" aria-hidden="true">$</span>
        <span><span aria-hidden="true">60</span><input id="price" inputmode="decimal" value="60"></span></span></div></div>
    <label>TP Price <input id="tp" inputmode="decimal"></label>
    <button role="checkbox" disabled aria-checked="false">Reduce Only</button>
    <button role="checkbox" aria-checked="false">Take Profit / Stop Loss</button>
  </section>`;
  await page.route('https://www.phoenix.trade/**', (route) => route.fulfill({
    contentType: 'text/html',
    body: `<main style="margin-top:120px"><div data-testid="market-selector-controls"><button role="combobox">SOL 25x</button></div>
      ${ticket}<section role="tabpanel" id="mobile-content-orderEntry" data-state="active" hidden></section>
      <input id="other" inputmode="decimal"></main>`,
  }));
  await page.goto('https://www.phoenix.trade/SOL');
  await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
  for (const file of ['live-direction.js', 'live-binding.js'])
    await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
  await page.evaluate(() => {
    window.binding = PerpAtlasBinding.create();
    window.priceBinding = PerpAtlasBinding.create();
  });
  const size = page.locator('#order-size-input');
  const price = page.locator('#price');
  const refresh = () => page.evaluate(() => [binding.refresh(), priceBinding.refresh()]);
  await page.evaluate(() => binding.pick('SOL'));
  for (const wrong of [price, page.locator('#tp'), page.locator('#other')]) {
    await wrong.click();
    assert.equal((await refresh())[0].status, 'picking');
  }
  await size.click();
  await page.evaluate(() => priceBinding.pick('PRICE'));
  await page.locator('#tp').click();
  assert.equal((await refresh())[1].status, 'picking');
  await price.click();
  assert.deepEqual((await refresh()).map((s) => [s.status, s.value, s.side]),
    [['bound', 1.5, 'short'], ['bound', 60, null]]);
  assert.deepEqual((await refresh())[0].positionOrder, {size:{kind:'base', raw:'1.5'}, ticket:{operation:'net'}});
  await size.fill('1.50000000000000001');
  const exact = (await refresh())[0];
  assert.equal(exact.value, 1.5);
  assert.equal(exact.positionOrder.size.raw, '1.50000000000000001');
  await size.fill('1.5');
  await price.fill('62.5');
  assert.equal((await refresh())[1].value, 62.5);
  const setFlag = (locator, attr, value) => locator.evaluate((node, [attr, value]) => node.setAttribute(attr, value), [attr, value]);
  const priceFrame = page.locator('[data-disabled][data-state]').filter({ has: price });
  await setFlag(priceFrame, 'data-state', 'error');
  assert.deepEqual((await refresh()).map((s) => [s.status, s.value]), [['bound', 1.5], ['held', null]]);
  await setFlag(priceFrame, 'data-state', 'default');
  await setFlag(size, 'aria-invalid', 'true');
  assert.deepEqual((await refresh()).map((s) => [s.status, s.value]), [['held', null], ['bound', 62.5]]);
  await setFlag(size, 'aria-invalid', 'false');
  assert.equal((await refresh())[0].value, 1.5);
  await setFlag(priceFrame, 'aria-disabled', 'true');
  assert.equal((await refresh())[1].status, 'lost');
  await setFlag(priceFrame, 'aria-disabled', 'false');
  await page.evaluate(() => priceBinding.pick('PRICE'));
  await price.click();
  assert.equal((await refresh())[1].value, 62.5);
  for (const [name, status] of [['Reduce Only', 'closing'], ['Take Profit / Stop Loss', 'held']]) {
    const checkbox = page.getByRole('checkbox', { name });
    await setFlag(checkbox, 'aria-checked', 'true');
    assert.deepEqual((await refresh()).map((s) => [s.status, s.value]), [[status, null], [status, null]]);
    await setFlag(checkbox, 'aria-checked', 'mixed');
    assert.deepEqual((await refresh()).map((s) => s.status), ['held', 'held']);
    await setFlag(checkbox, 'aria-checked', 'false');
  }
  const long = page.getByRole('radio', { name: 'Long/Buy' });
  const short = page.getByRole('radio', { name: 'Short/Sell' });
  await setFlag(long, 'aria-checked', 'true');
  assert.deepEqual((await refresh()).map((s) => s.status), ['held', 'held']);
  await setFlag(short, 'aria-checked', 'false');
  assert.equal((await refresh())[0].side, 'long');
  await setFlag(page.getByRole('tab', { name: 'Limit' }), 'aria-selected', 'false');
  await setFlag(page.getByRole('tab', { name: 'Advanced' }), 'aria-selected', 'true');
  assert.deepEqual((await refresh()).map((s) => s.status), ['held', 'held']);
  await setFlag(page.getByRole('tab', { name: 'Advanced' }), 'aria-selected', 'false');
  await setFlag(page.getByRole('tab', { name: 'Market' }), 'aria-selected', 'true');
  assert.deepEqual((await refresh()).map((s) => s.status), ['bound', 'held']);
  await page.locator('#mobile-content-orderEntry').evaluate((el) => { el.hidden = false; });
  assert.deepEqual((await refresh()).map((s) => s.status), ['held', 'held']);
  await page.locator('#mobile-content-orderEntry').evaluate((el) => { el.hidden = true; });
  await page.locator('#unit').evaluate((el) => { el.textContent = 'USDC'; });
  assert.equal((await refresh())[0].status, 'lost');
  await page.evaluate(() => binding.pickSize());
  await size.click();
  assert.equal((await refresh())[0].status, 'picking', 'Phoenix never accepts a USDC-sized ticket');
  for (const unit of ['SOL', 'USD']) {
    await page.evaluate((unit) => binding.pick(unit), unit);
    await size.click();
    assert.equal((await refresh())[0].status, 'picking');
  }
  await page.locator('#unit').evaluate((el) => { el.textContent = 'SOL'; });
  await page.evaluate(() => binding.pickSize());
  await size.click();
  assert.equal((await refresh())[0].unit, 'SOL');
  await page.evaluate(() => binding.pick('SOL'));
  await size.click();
  await page.locator('#prefix').evaluate((el) => { el.hidden = true; });
  assert.equal((await refresh())[1].status, 'lost');
  await page.getByRole('combobox').evaluate((el) => { el.textContent = 'BTC 50x'; });
  assert.equal((await refresh())[0].status, 'lost');
  await page.evaluate(() => binding.pick('SOL'));
  await size.click();
  assert.equal((await refresh())[0].status, 'picking');
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
