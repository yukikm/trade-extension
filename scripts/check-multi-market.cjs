// Installed MV3 in a disposable profile. The default is offline. --live opens
// public tickets, edits a quantity, and saves a plan locally. No order clicks.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil, openDailyEditor, savedEntryOutcomes } = require('./extension-browser.cjs');
const urls = {
  bulk: symbol => 'https://app.bulk.trade/trade/' + symbol + '-USD',
  pacifica: symbol => 'https://app.pacifica.fi/trade/' + symbol,
  phoenix: symbol => 'https://www.phoenix.trade/' + symbol,
  jupiter: symbol => 'https://jup.ag/perps/long/SOL-' + symbol,
  gmtrade: symbol => 'https://gmtrade.xyz/trade/' + symbol + '-USD',
};
const prices = { BTC: 50000, ETH: 2000, '1000PEPE': 24 };

function ticket(venue, symbol) {
  const forms = {
    bulk: `<div><h1 id="market">${symbol}-USD</h1><div><h4>Perp</h4></div></div>
      <div id="orderForm"><div><div><input inputmode="decimal"></div>
        <div><div><button aria-haspopup="menu">USD</button></div></div></div></div>`,
    pacifica: `<section id="placeorder-section">
      <button aria-haspopup="menu" aria-label="Order Type: Market">Market</button>
      <div role="group" data-segmented-control="direction">
        <button aria-pressed="true" id="market">Buy ${symbol}</button><button aria-pressed="false">Sell ${symbol}</button>
      </div>
      <div><input placeholder="Amount"><div><span>${symbol}</span></div></div>
      <button role="switch" aria-label="Reduce Only" aria-checked="false">Reduce Only</button>
      <button role="switch" aria-label="TP/SL" aria-checked="false">TP/SL</button>
    </section>`,
    phoenix: `<div data-testid="market-selector-controls"><button role="combobox" id="market">${symbol} 40x</button></div>
      <div role="tabpanel" id="ticket-content-orderEntry" data-state="active">
        <div role="tablist"><button role="tab" aria-selected="true">Market</button><button role="tab" aria-selected="false">Limit</button></div>
        <div role="radiogroup"><button role="radio" aria-checked="true">Long/Buy</button><button role="radio" aria-checked="false">Short/Sell</button></div>
        <div data-disabled="false" data-state="default">
          <div><label for="order-size-input">Order Size</label><div data-input-frame-action="true"><button>${symbol}</button></div></div>
          <div data-input-frame-control="true"><input id="order-size-input" inputmode="decimal"></div>
        </div>
        <button role="checkbox" aria-checked="false" disabled>Reduce Only</button>
        <button role="checkbox" aria-checked="false">Take Profit / Stop Loss</button>
      </div>`,
    jupiter: `<aside id="perps-market-sidebar"><button aria-current="true" aria-label="Select ${symbol} market">${symbol}</button></aside>
      <section>
        <div role="radiogroup" aria-label="Trade side">
          <button role="radio" aria-label="Long" aria-checked="true">Long/Buy</button>
          <button role="radio" aria-label="Short" aria-checked="false">Short/Sell</button>
        </div>
        <button role="tab" aria-selected="true">Market</button>
        <input inputmode="decimal" aria-label="Collateral amount">
        <button role="switch" aria-label="Add TP/SL" aria-checked="false">Add TP/SL</button>
        <button><span id="market" aria-live="polite" aria-atomic="true">Long/Buy 0.05 ${symbol}</span></button>
      </section>`,
    gmtrade: `<div class="trade-header"><div class="market-selector"><div class="token-info">
        <span class="token-symbol" id="market">${symbol}/USD[USDC-USDC]</span></div></div></div>
      <div class="tradeBox-exchangeForm">
        <div class="tradeBox-exchangeForm-marketTypeCom"><div class="tabs"><button class="tab tabSelected">Long</button></div>
          <div class="trade-type-tabs"><button class="trade-type-tab-selected">Market</button></div></div>
        <div class="tradeBox-exchangeForm-sizeInputCom"><div class="box"><label>Size</label><div class="item">
          <div class="item-input"><input inputmode="decimal"><div class="item-select--sizeUnit"><span>USD</span></div></div>
        </div></div></div>
        <div class="tradeBox-exchangeForm-profitLossGtCom"><div class="profitLoss">
          <span class="profitLoss-label">Take Profit / Stop Loss</span>
          <div class="toggle-switch-wrapper"><div class="toggle-switch"><button class="toggle-switch-handle">Off</button></div></div>
        </div></div>
      </div>`,
  };
  return '<!doctype html><body style="margin:120px 0 0 45vw">' + forms[venue];
}

async function fixture(route) {
  const url = new URL(route.request().url());
  const symbol = Object.keys(prices).find(ticker => url.href.includes(ticker));
  if (!symbol) return route.abort();
  for (const [venue, build] of Object.entries(urls)) {
    if (url.href === build(symbol)) return route.fulfill({ contentType: 'text/html', body: ticket(venue, symbol) });
  }
  const price = prices[symbol], now = Date.now();
  const start = Math.floor(now / 300000) * 300 - 300;
  const data = {
    'mainnet-api1.bulk.trade': { symbol: symbol + '-USD', lastPrice: price, timestamp: now * 1e6 },
    'api.pacifica.fi': { success: true, data: [{ event_type: 'fulfill_maker', symbol, price: String(price), created_at: now }] },
    'perp-api.phoenix.trade': { data: [{ marketSymbol: symbol, price: String(price), timestamp: new Date(now).toISOString() }], hasMore: false },
    'perps-api.jup.ag': { s: 'ok', symbol: symbol + 'USD', t: [start], o: [price], h: [price], l: [price], c: [price] },
    'gmtrade-web-backend.gmtrade.xyz': { tokenSymbol: symbol, period: '5m', candles: [[start, price, price, price, price]] },
  };
  return data[url.hostname] ? route.fulfill({ json: data[url.hostname] }) : route.abort();
}

async function checkOrder(browser, venue, symbol, { chartPage, live = Boolean(chartPage) } = {}) {
  const page = chartPage ?? await browser.newPage();
  const panel = await panelDriver(page);
  try {
    if (!chartPage) await page.goto(urls[venue](symbol), { waitUntil: 'domcontentloaded', timeout: 35000 });
    const field = {
      bulk: page.locator('input[inputmode="decimal"]:visible').first(),
      pacifica: page.locator('#placeorder-section').getByPlaceholder('Amount', { exact: true }).locator('..')
        .filter({ hasText: new RegExp('^' + symbol + '$') }).getByPlaceholder('Amount'),
      phoenix: page.locator('#order-size-input'),
      jupiter: page.locator('input[aria-label="Collateral amount"]'),
      gmtrade: page.locator('.tradeBox-exchangeForm:visible .tradeBox-exchangeForm-sizeInputCom input'),
    }[venue];
    await field.waitFor();
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    if (live) {
      if (venue === 'bulk') {
        await page.locator('h1').filter({ hasText: symbol + '-USD' }).first().waitFor();
        await page.keyboard.press('Escape');
      }
      if (venue === 'pacifica') {
        await page.getByRole('button', { name: 'Buy ' + symbol, exact: true }).first().waitFor();
        await page.locator('#placeorder-section [role="switch"]').first().waitFor();
      }
      if (venue === 'phoenix') await page.locator('[data-testid="market-selector-controls"] [role=combobox]').filter({ hasText: symbol }).waitFor();
      if (venue === 'jupiter') await page.locator('#perps-market-sidebar [aria-current=true][aria-label="Select ' + symbol + ' market"]').waitFor();
      if (venue === 'gmtrade') {
        await page.locator('.market-selector .token-symbol').filter({ hasText: symbol + '/USD' }).waitFor();
        await page.locator('.tradeBox-exchangeForm:visible .tabSelected').filter({ hasText: /^Long$/ }).waitFor();
        await page.locator('.item-select--sizeUnit:visible').filter({ hasText: /^USD$/ }).waitFor();
      }
    }
    assert.ok(await panel.read(root =>
      !root.querySelector('#pick-chart,#inspect-market-candle') &&
      root.querySelector('#inspect-candle:enabled[aria-pressed="false"]')?.checkVisibility()),
    'the same candle picker stays available before and after inspecting a candle');
    const unit = ['bulk', 'gmtrade'].includes(venue) ? 'USD' : symbol;
    const quantity = unit === 'USD' ? '120' : venue === 'jupiter' ? '1' : '0.05';
    if (!live && venue === 'bulk') {
      await page.locator('#market').click();
      await pauseUntil(() => panel.read(root => !root.getElementById('insight').hidden));
      await field.click();
      await pauseUntil(() => panel.read(root => root.getElementById('insight').hidden), 3000,
        'return to Simulator via the native BULK size field');
    }
    if (live) {
      // Wait for the public feed and SPA hydration before the first selection.
      await pauseUntil(() => panel.read((root, symbol) =>
        root.getElementById('market-info').textContent.includes(' / ' + symbol), symbol),
      25000, 'public ' + symbol + ' quote');
      if (venue === 'bulk')
        assert.equal(await field.evaluate(input => input.parentElement.parentElement
          .querySelector('[aria-haspopup="menu"]')?.innerText.trim()), 'USD');
    }
    for (let i = 0; i < (live ? 3 : 1); i++) {
      await panel.setUnit(unit);
      if (venue === 'bulk') await panel.select('side', 'long');
      await panel.click('#pick-size');
      await field.click();
      await field.fill(quantity);
      if (!live) break;
      // A native field can be replaced as the ticket hydrates. Only
      // reselect that same field when the previous selection did not stick.
      await page.waitForTimeout(700);
      if ((await panel.observation())?.unit === unit) break;
    }
    let state = await pauseUntil(async () => {
      const value = await panel.observation();
      return value?.ready && value.unit === unit && value.quantity > 0 && value;
    }, live ? 25000 : 7000, venue + ' ' + symbol + ' estimate');
    if (chartPage) {
      // The Jupiter input is collateral. Its displayed position can have a
      // different unit and rounding, so compare it to the live quoted size.
      const original = state;
      const next = Number(quantity) * 2;
      if (venue !== 'jupiter') assert.equal(original.quantity, Number(quantity));
      await field.fill(String(next));
      state = await pauseUntil(async () => {
        const value = await panel.observation();
        if (!value?.ready || value.unit !== unit || value.quantity <= original.quantity) return;
        if (venue !== 'jupiter') return value.quantity === next && value;
        const quote = await page.locator('button > [aria-live="polite"][aria-atomic="true"]:visible')
          .filter({hasText:'Long/Buy '}).innerText();
        const match = /^Long\/Buy ([\d.,]+) ([A-Z0-9._-]+)$/.exec(quote.trim());
        return match?.[2] === symbol && Number(match[1].replaceAll(',', '')) === value.quantity && value;
      }, 20000, 'updated order estimate');
      assert.ok(state.notional > original.notional && state.takeProfit > original.takeProfit);
    }
    if (!live) {
      assert.equal(state.entryPrice, prices[symbol]);
      assert.equal(state.quantity, unit === 'USD' ? 120 : 0.05);
      const usdc = venue === 'phoenix' || venue === 'pacifica';
      const change = await panel.read((root, price, unit, usdc) => {
        const detail = root.getElementById('position-change');
        detail.open = true;
        const advanced = root.getElementById('change-advanced');
        advanced.open = true;
        const input = key => root.getElementById('change-' + key);
        const set = (key,value) => {
          input(key).value = value;
          input(key).dispatchEvent(new Event('input', {bubbles:true}));
        };
        const seeded = { reference:input('reference').value, side:input('orderSide').value, order:input('order').value };
        // An exchange USDC quote must not prefill the manual USD calculator.
        if (usdc) set('reference',String(price));
        set('heldSide','short');
        set('held','0.03');
        set('basis',String(price + 100));
        if (unit === 'USD') set('order','0.05');
        set('fee','0');
        set('slip','0');
        const result = key => advanced.querySelector('[data-change-value=' + key + ']')?.getAttribute('aria-label');
        const full = root.querySelector('#change-full [data-change-value=realized]')?.getAttribute('aria-label');
        detail.open = false;
        return { seeded, full, type:advanced.querySelector('[data-change-type]')?.dataset.changeType,
          realized:result('realized'), added:result('added') };
      },prices[symbol],unit,usdc);
      assert.deepEqual(change, {
        seeded:{ reference:usdc ? '' : String(prices[symbol]), side:'long', order:unit === 'USD' ? '' : '0.05' },
        full:'$3.00', type:'reverse', realized:'$3.00', added:'0.02 ' + symbol,
      });
      assert.equal(await field.inputValue(), quantity);
    }
    const expected = unit === 'USD' ? state.quantity : state.quantity * state.entryPrice;
    assert.ok(Math.abs(state.notional - expected) < 0.011);
    assert.equal(state.side, 'long');
    assert.ok(state.takeProfit > 0 && state.stopLoss < 0);
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    const plans = await panel.openDetail('#saved-plans');
    assert.equal(new URL(plans.url()).searchParams.get('symbol'), symbol);
    await plans.locator('.plan-item h3').filter({ hasText: ' · ' + symbol + ' ' }).first().waitFor();
    const plan = await plans.evaluate(async ({ venue, symbol }) =>
      (await (await import('./storage.js')).allPlans()).find(p => p.venue === venue && p.symbol === symbol), { venue, symbol });
    assert.equal(plan.inputUnit, unit);
    assert.equal(plan.inputValue, state.quantity);
    assert.equal(plan.quote.symbol, symbol);
    assert.equal(plan.capture, undefined);
    if (chartPage) {
      const saved = plans.locator('.plan-item').filter({hasText: ' · ' + symbol + ' '});
      const outcomes = await savedEntryOutcomes(saved);
      assert.deepEqual(outcomes, [state.takeProfit, state.stopLoss]);
      console.log('Ticket', venue === 'jupiter' ? 'collateral' : unit, quantity, '->', await field.inputValue(),
        'USD notional', state.notional, 'saved TP/SL', JSON.stringify(outcomes));
    }
    await panel.closeDetail(plans);
    if (!live) {
      const tabs = browser.pages().length;
      await panel.manage();
      await panel.click('#order-analysis');
      assert.ok(await panel.read(root => root.getElementById('analysis-dashboard')?.checkVisibility()));
      assert.equal(browser.pages().length, tabs, 'no new tab for the in-panel estimate');
      if (venue === 'bulk') {
        const analysis = await panel.openDetail('#analysis-dashboard');
        await analysis.waitForFunction(({ symbol, expected }) => document.getElementById('asset')?.value === symbol &&
          document.getElementById('notional')?.valueAsNumber === expected, { symbol, expected });
        await panel.closeDetail(analysis);
      }
      await panel.click('#panel-order');
      assert.equal(await field.inputValue(), quantity);
      assert.equal((await panel.observation()).notional, state.notional);
      if (venue === 'bulk') {
        const editor = await openDailyEditor(page, panel);
        assert.match(await editor.locator('#context').textContent(), new RegExp('BULK · ' + symbol + '\\s'));
        await panel.closeDetail(editor);
      }
      await page.locator('#market').evaluate((node, ticker) => { node.textContent = node.textContent.replace(ticker, 'SOL'); }, symbol);
      await pauseUntil(() => panel.read(root => root.getElementById('save').disabled &&
        root.getElementById('n1').textContent === '—'), 5000, 'stale ' + venue + ' ticket');
      assert.equal(await panel.read(root => root.querySelector('[data-change-value]') === null), true,
        'a stale ' + venue + ' binding must clear its closing estimates');
    }
    console.log('PASS', live ? 'public' : 'offline', venue, symbol, 'estimate and saved plan', state.quantity, unit);
  } catch (error) {
    const reason = await panel.read(root => ['size', 'status', 'market-info'].map(id => root.getElementById(id)?.textContent));
    throw Error(venue + ' ' + symbol + ' ' + reason + ' · ' + error.message);
  } finally { if (!chartPage) await page.close(); }
}

async function checkWindowStorage(browser) {
  const page = await browser.newPage();
  try {
    const { manifest } = await workerInfo(browser);
    await page.goto('chrome-extension://' + manifest.id + '/daily-editor.html');
    const stored = await page.evaluate(async venues => {
      const { createLiveService } = await import('./live-worker.js');
      const { demoMarket } = await import('./market.js');
      const bars = demoMarket();
      const service = createLiveService({
        clock: () => bars.until,
        fetcher: async () => { throw Error('no ticker'); },
        load: async (exchange, { symbol }) => ({
          ...bars, exchange, symbol, perp: bars.perp.slice(-864), spot: bars.spot.slice(-864),
        }),
      });
      for (const venue of venues) {
        for (const asset of ['SOL', 'BTC', 'ETH']) await service.refresh(venue, 'test:window', asset);
      }
      const keys = (await chrome.storage.session.getKeys()).filter(key => key.startsWith('perp-atlas/public-history/'));
      return { count: keys.length, bytes: await chrome.storage.session.getBytesInUse(keys) };
    }, Object.keys(urls));
    assert.equal(stored.count, 15);
    console.log('PASS all 15 full market windows fit in session storage', stored.bytes, 'bytes');
  } finally { await page.close(); }
}

module.exports = { checkOrder, urls, fixture };
if (require.main === module) (async () => {
  const live = process.argv.includes('--live');
  const markets = live ? (process.argv.includes('--eth') ? ['ETH'] : ['BTC','ETH']) : Object.keys(prices);
  const requested = process.argv.filter(arg => Object.hasOwn(urls,arg));
  const venues = live && requested.length ? requested : Object.keys(urls);
  for (const symbol of markets) {
    const locale = live || symbol === 'BTC' ? 'en-US' : 'ja-JP';
    const browser = await launchInstalled(locale,
      live ? [] : ['--host-resolver-rules=MAP * ~NOTFOUND'], {offline:!live});
    try {
      browser.setDefaultTimeout(live ? 25000 : 8000);
      await workerInfo(browser, locale);
      if (!live) await browser.route(/^https?:/, fixture);
      for (const venue of venues) await checkOrder(browser, venue, symbol, { live });
      if (!live && symbol === 'ETH') await checkWindowStorage(browser);
    } finally { await browser.close(); }
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
