// Offline DOM integration. Only browser message transport and network responses
// are substituted in the default run. --installed uses Chrome's own MV3 routing.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const chartPointer = require('./chart-pointer.cjs');

const installed = process.argv.includes('--installed');
const manifest = require('../extension/manifest.json');
const fixtureWorker = 'http://127.0.0.1:54876';
const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
const fixture = `<!doctype html><html lang="ja"><body style="margin-left:45vw">
<h1>Offline venue fixture</h1><form>
<label>Order size in SOL <input id="quantity" type="number" step="any" value="1"></label>
<label>Limit price <input id="limit" type="number" step="any" value="120"></label>
<button>Venue control</button></form></body></html>`;
// Pacifica can render a BTC ticket on the SOL route while the market is loading.
const pacificaFixture = `<!doctype html><body style="margin-left:45vw">
<section id="placeorder-section">
<button aria-haspopup="menu" aria-label="Order Type: Limit">Limit</button>
<div role="group" data-segmented-control="direction">
  <button aria-pressed="true">Buy BTC</button><button aria-pressed="false">Sell BTC</button>
</div>
<div><input placeholder="Price" value="120"><div><div><a>Mid</a><span>USD</span></div></div></div>
<div><input placeholder="Amount" value="200"><div><span>USD</span></div></div>
<div><button role="switch" aria-checked="false"></button><span>Reduce Only</span></div>
<div><button role="switch" aria-label="TP/SL" aria-checked="false"></button><span>TP/SL</span></div>
</section></body>`;
const phoenixFixture = `<!doctype html><body style="margin-left:45vw">
<div data-testid="market-selector-controls"><button role="combobox">SOL 25x</button></div>
<div role="tabpanel" id="ticket-content-orderEntry" data-state="active">
  <div role="tablist"><button role="tab" aria-selected="true">Market</button><button role="tab" aria-selected="false">Limit</button></div>
  <div role="radiogroup"><button role="radio" aria-checked="true">Long/Buy</button><button role="radio" aria-checked="false">Short/Sell</button></div>
  <div data-disabled="false" data-state="default">
    <div><label for="order-size-input">Order Size</label><div data-input-frame-action="true"><button>SOL</button></div></div>
    <div data-input-frame-control="true"><span><input id="order-size-input" inputmode="decimal" value="2"></span></div>
  </div>
  <button role="checkbox" aria-checked="false" disabled>Reduce Only</button>
  <button role="checkbox" aria-checked="false">Take Profit / Stop Loss</button>
</div></body>`;
const gmtradeFixture = `<!doctype html><meta charset="utf-8"><body style="margin:120px 0 0 45vw">
<div class="trade-header"><div class="market-selector"><div class="token-info">
  <span class="token-symbol">SOL/USD [ USDC-USDC ]</span>
</div></div></div>
<div class="tradeBox-exchangeForm">
  <div class="tradeBox-exchangeForm-marketTypeCom">
    <div class="tabs"><span class="tab tabSelected">ロング</span></div>
    <div class="trade-type-tabs"><span class="trade-type-tab-selected">マーケット</span></div>
  </div>
  <div class="tradeBox-exchangeForm-payInputCom"><label>証拠金<input id="margin" inputmode="decimal" value="10"></label></div>
  <div class="tradeBox-exchangeForm-sizeInputCom"><div class="box"><label>サイズ</label>
    <div class="item"><div class="item-input"><input id="size" inputmode="decimal" value="120">
      <div class="item-select--sizeUnit"><span>USD</span></div>
    </div></div>
  </div></div>
  <div class="tradeBox-exchangeForm-priceInputCom" hidden><div class="box">
    <div class="priceInputCom-header"><label>価格</label></div>
    <div class="item"><div class="item-input"><input id="price" inputmode="decimal" value="60"><span>USD</span></div></div>
  </div></div>
  <div class="tradeBox-exchangeForm-profitLossGtCom"><div class="profitLoss">
    <span class="profitLoss-label">利益確定 / 損切り</span>
    <div class="toggle-switch-wrapper"><div class="toggle-switch"><button class="toggle-switch-handle">Off</button></div></div>
  </div></div>
  <div class="tradeBox-exchangeForm-buttonDiv"><button type="submit" data-qa="confirm-trade-button">Long SOL</button></div>
</div></body>`;

async function checkChartPointer(context) {
  const page = await context.newPage();
  try {
    for (const scale of [0.8, 1.3]) {
      await page.setContent(`<body style="margin:0">
        <iframe id="tradingview_fixture" style="position:relative;width:800px;height:250px;border:0;transform-origin:0 0;transform:scale(${scale})"
          srcdoc='<body style="margin:0"><div data-name="pane-widget-chart-gui-wrapper">
            <span data-name="legend-series-item"></span><canvas width="800" height="250"></canvas>
            <button style="position:absolute;left:540px;top:80px;width:40px;height:40px">Order</button>
          </div>'></iframe></body>`);
      const frame = await (await page.locator('iframe').elementHandle()).contentFrame();
      const x = 560 * scale, y = 100 * scale;
      const sample = async () => {
        await page.mouse.move(x - 12, y);
        return chartPointer(page, frame, x, y);
      };
      // Subtracting the outer iframe origin alone incorrectly hits CANVAS.
      assert.equal(await frame.evaluate(({x,y}) => document.elementFromPoint(x,y).tagName, {x,y}), 'CANVAS');
      const blocked = await sample();
      await assert.rejects(blocked.check(), /covered/);
      await blocked.dispose();
      await frame.locator('button').evaluate(node => { node.hidden = true; });
      for (const change of ['cover', 'move', 'replace', 'outer']) {
        const pointer = await sample();
        await pointer.check();
        await frame.evaluate(change => {
          if (change === 'cover') document.querySelector('button').hidden = false;
          if (change === 'move') frameElement.style.left = '2px';
          if (change === 'replace') {
            const canvas = document.querySelector('canvas');
            canvas.replaceWith(canvas.cloneNode());
          }
          if (change === 'outer') {
            const overlay = parent.document.createElement('div');
            overlay.style.cssText = 'position:fixed;inset:0';
            parent.document.body.append(overlay);
          }
        }, change);
        await assert.rejects(pointer.check(), /covered/, change);
        await pointer.dispose();
        await frame.evaluate(() => {
          document.querySelector('button').hidden = true;
          frameElement.style.left = '';
          parent.document.querySelector('body > div')?.remove();
        });
      }
    }
  } finally { await page.close(); }
}

async function main() {
  const context = await chromium.launchPersistentContext('', launchOptions(installed));
  try {
    context.setDefaultTimeout(12000);
    const launched = [],
      unexpected = [];
    const installedId = installed ? (await workerInfo(context, 'ja')).manifest.id : null;
    let totalMarketReads = 0;
    await context.route('**/*', async (route) => {
      const url = new URL(route.request().url());
      if (url.protocol === 'chrome-extension:' && url.hostname === installedId) return route.continue();
      if (url.origin === fixtureWorker) {
        if (url.pathname === '/')
          return route.fulfill({ contentType: 'text/html', body: '<title>Worker transport fixture</title>' });
        if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
        return route.fulfill({
          contentType: 'application/javascript',
          body: await fs.readFile(path.join(extension, url.pathname.slice(1))),
        });
      }
      if (
        url.hostname === 'app.bulk.trade' ||
        ['jup.ag', 'app.pacifica.fi', 'gmtrade.xyz', 'www.phoenix.trade'].includes(url.hostname)
      )
        return route.fulfill({
          contentType: 'text/html',
          body: ({
            'https://app.pacifica.fi/trade/SOL': pacificaFixture,
            'https://www.phoenix.trade/SOL': phoenixFixture,
            'https://gmtrade.xyz/trade/SOL-USD': gmtradeFixture,
          })[url.origin + url.pathname] || fixture,
          ...(installed && url.search !== '?embed-fixture'
            ? {
                headers: {
                  'content-security-policy':
                    "default-src 'none'; style-src 'unsafe-inline'; require-trusted-types-for 'script'",
                },
              }
            : {}),
        });
      if (url.hostname === 'mainnet-api1.bulk.trade' && url.pathname === '/api/v1/ticker/SOL-USD') {
        totalMarketReads++;
        return route.fulfill({
          headers: { 'access-control-allow-origin': '*' },
          json: { symbol: 'SOL-USD', lastPrice: '101', timestamp: Date.now() * 1_000_000 },
        });
      }
      if (
        url.hostname === 'api.geckoterminal.com' ||
        ['mainnet-api1.bulk.trade', 'api.pacifica.fi', 'perp-api.phoenix.trade'].includes(url.hostname) ||
        (url.hostname === 'perps-api.jup.ag' && url.pathname.startsWith('/v1/pyth/')) ||
        (url.hostname === 'gmtrade-web-backend.gmtrade.xyz' &&
          ['/cache/prices/tickers','/v2/cache/prices/candles'].includes(url.pathname))
      ) {
        totalMarketReads++;
        return route.fulfill({
          status: 503,
          headers: { 'access-control-allow-origin': '*' },
          body: 'offline historical response',
        });
      }
      unexpected.push(url.hostname);
      return route.abort();
    });
    let bg, venue;
    if (!installed) {
      bg = await context.newPage();
      await bg.goto(fixtureWorker + '/');
      await bg.exposeFunction('fixtureUrl', () => venue?.url() || 'about:blank');
      await bg.evaluate(
        async ({ id }) => {
          const stub = {
            action: { onClicked: { addListener: (fn) => (window.action = fn) } },
            runtime: {
              id,
              getURL: file => new URL(file, 'chrome-extension://' + id + '/').href,
              onMessage: { addListener: (fn) => (window.receive = fn) },
            },
            tabs: {
              create: () => { throw Error('a DEX action must not create a tab'); },
              get: async () => ({ url: await window.fixtureUrl() }),
              onUpdated: { addListener: fn => { window.tabUpdated = fn; } },
            },
          };
          Object.assign(globalThis.chrome, stub);
          await import('/background.js');
        },
        { id }
      );
      await context.exposeBinding('fixtureSend', async ({ frame, page }, message) => {
        const reply = await bg.evaluate(
          ({ message, sender }) =>
            new Promise((resolve) => {
              if (!window.receive(message, sender, resolve)) resolve(null);
              if (message.type === 'live-market' && window.cancelNextPrice > 0) {
                window.cancelNextPrice--;
                window.tabUpdated(sender.tab.id, { status:'loading' });
              }
            }),
          {
            message,
            sender: {
              id,
              url: frame.url(),
              tab: { id: 1 },
              documentId: 'tab-fixture',
              frameId: frame === page.mainFrame() ? 0 : 1,
            },
          }
        );
        // An uninstalled fixture has no chrome-extension: frame. Inspect the
        // actual worker route before the installed run tests rendering it.
        if (reply?.opened && reply.url) {
          launched.push(new URL(reply.url));
          return { opened: true };
        }
        return reply;
      });
      await context.addInitScript(
        ({ id }) => {
          const listeners = new Set();
          Object.assign(globalThis.chrome, {
            runtime: {
              id,
              sendMessage: (message) => window.fixtureSend(message),
              onMessage: {
                addListener: fn => listeners.add(fn),
                removeListener: fn => listeners.delete(fn),
              },
            },
          });
        },
        { id }
      );
    }
    venue = await context.newPage();
    const errors = [];
    venue.on('pageerror', error => errors.push(error.message));
    const host = venue.locator('aside[aria-label="Perp Atlas"]');
    const panel = await panelDriver(venue);
    async function navigate(url) {
      await venue.goto(url);
      await venue.evaluate(() => {
        window.submits = 0;
        document.addEventListener('submit', (event) => {
          event.preventDefault();
          window.submits++;
        });
      });
      if (!installed)
        for (const script of manifest.content_scripts[0].js)
          await venue.addScriptTag({ path: path.join(extension, script) });
    }
    await navigate('https://app.bulk.trade/trade/SOL-USD?wallet=private');
    await host.waitFor();

    await panel.setUnit('SOL');
    await panel.select('side', 'long');
    await panel.click('#pick-size');
    const quantity = venue.locator('#quantity');
    await quantity.click();
    // Native limit price and native size remain functional when both history sources fail.
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await venue.locator('#limit').click();
    async function output(size, entry) {
      return pauseUntil(
        async () => {
          const observed = await panel.observation();
          return observed?.ready &&
            observed.quantity === size &&
            observed.entryPrice === entry &&
            observed.notional === size * entry
            ? observed
            : null;
        },
        10000,
        'bound venue size and matching, fee-adjusted cashflows'
      );
    }
    const first = await output(1, 120);
    await quantity.fill('2');
    const second = await output(2, 120);
    assert.equal(second.notional, 240);
    assert.ok(Math.abs(second.takeProfit - first.takeProfit * 2) < 0.021);
    assert.ok(Math.abs(second.stopLoss - first.stopLoss * 2) < 0.021);
    await venue.locator('#limit').fill('130');
    await output(2, 130);
    if (!installed) {
      await venue.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        window.fieldEstimates = [];
        chrome.runtime.sendMessage = async message => {
          if (message.type === 'live-analysis' && message.section === 'analysis') return {ok:false, error:'注文試算の有効期限切れ'};
          const reply = await send(message);
          if (message.type === 'live-estimate' && message.draft.entrySource === 'limit-field' && reply?.ok) {
            fieldEstimates.push(reply.estimate.id);
            if (fieldEstimates.length === 1) reply.estimate.validUntil = Date.now() + 200;
          }
          return reply;
        };
      });
      await quantity.fill('1.5');
      await venue.waitForFunction(() => new Set(window.fieldEstimates).size >= 2);
      await output(1.5, 130);
      const beforeAnalysis = launched.length;
      await panel.manage();
      await panel.click('#order-analysis');
      assert.equal(launched.length, beforeAnalysis);
      await panel.click('#analysis-dashboard');
      await pauseUntil(() => panel.read(root => root.getElementById('insight').innerText.includes('注文試算の有効期限切れ')));
      assert.equal(launched.length, beforeAnalysis, 'an expired order must not open a default-size chart');
      await panel.click('#panel-order');
      await quantity.fill('2');
      await panel.select('source', 'market');
      await output(2, 101);
      const reads = totalMarketReads;
      await quantity.fill('3');
      await output(3, 101);
      assert.equal(totalMarketReads, reads, 'changing quantity should reuse the public market price');
      // The worker may report a canceled read after the panel has reopened.
      await venue.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        window.priceReads = 0;
        chrome.runtime.sendMessage = message => {
          if (message.type !== 'live-market') return send(message);
          const read = ++window.priceReads;
          if (read === 1)
            return new Promise(resolve => {
              window.finishOldRead = () => resolve({ ok:false, error:'signal is aborted without reason' });
            });
          return send(message).then(reply => {
            if (reply?.canceled) window.lastCanceledPrice = read;
            return reply;
          });
        };
      });
      await panel.click('#refresh');
      await panel.click('#toggle');
      await panel.click('#toggle');
      assert.equal(await venue.evaluate(() => window.priceReads), 2, 'reopening requests a fresh quote');
      await output(3, 101);
      await venue.evaluate(() => window.finishOldRead());
      assert.ok(await panel.read(root => !root.getElementById('refresh').disabled &&
        !root.getElementById('market-info').textContent.includes('aborted')));
      await output(3, 101);
      await bg.evaluate(() => { window.cancelNextPrice = 2; });
      await panel.click('#refresh');
      await pauseUntil(() => panel.read(root => !root.getElementById('refresh').disabled));
      assert.equal(await venue.evaluate(() => window.priceReads), 5, 'recover from repeated startup cancellations');
      await output(3, 101);
      await bg.evaluate(() => { window.cancelNextPrice = 3; });
      await panel.click('#refresh');
      await pauseUntil(() => panel.read(root => !root.getElementById('refresh').disabled));
      assert.equal(await venue.evaluate(() => window.priceReads), 8, 'retries stop after three attempts');
      await bg.evaluate(() => { window.cancelNextPrice = 2; });
      await panel.click('#refresh');
      // Wait for the second cancellation to reach the panel, leaving only
      // the backoff timer pending. A late retry must not count as a reopen.
      await venue.waitForFunction(() => window.lastCanceledPrice === 10);
      await panel.click('#toggle');
      assert.ok(await panel.read(root => root.getElementById('body').hidden &&
        !root.getElementById('refresh').disabled &&
        root.getElementById('market-info').textContent.includes('価格の更新を中断しました。')),
      'folding during retry must immediately reset refresh state');
      await panel.click('#toggle');
      assert.equal(await venue.evaluate(() => window.priceReads), 11, 'reopening starts the next read immediately');
      await output(3, 101);
      await venue.waitForTimeout(1100);
      assert.equal(await venue.evaluate(() => window.priceReads), 11, 'folding cancels the pending retry');
      await output(3, 101);
    }
    async function savedPlans() {
      const plans = await panel.openDetail('#saved-plans');
      const saved = await plans.evaluate(async () => (await import('./storage.js')).allPlans());
      await panel.closeDetail(plans);
      return saved;
    }
    if (installed) {
      await panel.manage();
      await panel.read(root => {
        root.getElementById('order-rules').open = true;
        root.getElementById('rule-name').value = 'SOL test';
      });
      await panel.click('#store-rule');
      await pauseUntil(() => panel.read(root => root.getElementById('rule-list').selectedOptions[0]?.textContent === 'SOL test · v1'));
      await panel.click('#apply-rule');
      await panel.simulator();
      await panel.select('side','short');
      await quantity.fill('4');
      await output(4,130);
      const tabs = context.pages().length;
      await panel.manage();
      await panel.click('#order-analysis');
      assert.ok(await panel.read(root => root.getElementById('analysis-dashboard')?.checkVisibility()));
      assert.equal(context.pages().length, tabs, 'backtesting stays in the panel');
      const dashboard = await panel.openDetail('#analysis-dashboard');
      const handoff = new URL(dashboard.url());
      assert.match(handoff.searchParams.get('order'), /^[a-f0-9-]{36}$/);
      assert.deepEqual([...handoff.searchParams.keys()].sort(), ['order','symbol','venue']);
      await dashboard.waitForFunction(() => document.getElementById('notional').valueAsNumber === 520 &&
        document.getElementById('compareNotional').valueAsNumber === 260 &&
        document.querySelector('#presets [role="status"]').textContent.includes('SOL test v1'));
      assert.equal(await dashboard.evaluate(async ()=>(await import('./presets.js')).activePreset(document.getElementById('presets')).id),
        JSON.stringify(['bulk','live','SOL test',1]));
      await panel.closeDetail(dashboard);
      // Exercise standalone reload and expiry separately from the in-page flow.
      const standalone = await context.newPage();
      handoff.pathname = '/dashboard.html';
      await standalone.goto(handoff.href);
      await standalone.reload();
      await standalone.waitForFunction(() => document.getElementById('notional').valueAsNumber === 520 &&
        document.getElementById('compareNotional').valueAsNumber === 260);
      const expired = new URL(handoff);
      expired.searchParams.set('order', require('node:crypto').randomUUID());
      await standalone.goto(expired.href);
      await standalone.getByRole('link', {name:'注文条件を使わずに開く'}).click();
      assert.equal(new URL(standalone.url()).searchParams.has('order'), false);
      await standalone.close();
      await venue.bringToFront();
      await panel.click('#panel-order');
      // No comparable results. Import belongs to the dedicated review view.
      assert.ok(await panel.read(root => root.getElementById('order-actual').hidden));
      await panel.manage();
      await panel.click('#order-analysis');
      assert.ok(await panel.read(root => !root.querySelector('#similar-dashboard') &&
        !root.getElementById('insight').innerText.includes('履歴を取り込む')));
      await panel.click('#panel-review');
      assert.equal(context.pages().length, tabs, 'no browser tab for trade history');
      const journal = await panel.openDetail('#dashboard');
      assert.equal(new URL(journal.url()).hash, '#journal');
      await journal.waitForFunction(() => document.getElementById('status').textContent.includes('取得できませんでした'));
      assert.equal(await journal.getByRole('button', {name:'全履歴を表示'}).count(), 0,
        'direct review opens full history without a comparison filter');
      await journal.getByText('この取引所の履歴はまだありません', {exact:false}).first().waitFor();
      await panel.closeDetail(journal);
      await panel.click('#panel-order');
      await output(4,130);
      await panel.manage();
      await panel.click('#save');
      await pauseUntil(() => panel.read(root=>root.getElementById('manage-status').textContent.includes('保存しました')));
      const [saved] = await savedPlans();
      assert.equal(saved.preset.id, JSON.stringify(['bulk','live','SOL test',1]));
      assert.equal(saved.preset.name, 'SOL test');
      assert.equal(saved.preset.version, 1);
      assert.equal(saved.preset.conditions.compareRatio, 0.5);
      assert.equal(saved.preset.conditions.targetPct, saved.targetPct);
      assert.equal(saved.preset.conditions.holdMinutes, saved.holdMinutes);
      assert.equal(saved.side,'short');
      assert.equal(saved.inputValue,4);
      await panel.read(root=>{
        const fee = root.getElementById('fee');
        fee.value = '0.042';
        fee.dispatchEvent(new Event('input',{bubbles:true}));
      });
      await panel.simulator();
      await panel.select('side','long');
      await quantity.fill('2');
      await output(2,130);
    }
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() =>
      panel.read((root) => root.querySelector('#manage-status').textContent.includes('保存しました'))
    );
    if (installed) {
      const saved = await savedPlans();
      const edited = saved.find(p=>p.feeBps === 4.2);
      assert.equal(edited?.preset,null);
      assert.equal(saved.length,2);
    } else {
      const saved = await bg.evaluate(async () => (await import('/storage.js')).allPlans());
      assert.equal(saved.length, 1);
      assert.equal(saved[0].mode, 'live');
      assert.equal(saved[0].venue, 'bulk');
      assert.equal(saved[0].notional, 303);
    }
    await quantity.fill('');
    await pauseUntil(() =>
      panel.read(
        (root) => root.querySelector('#n1').textContent === '—' && root.querySelector('#save').disabled
      )
    );
    assert.equal(await venue.evaluate(() => window.submits), 0);
    await venue.getByRole('button', { name: 'Venue control' }).click();
    assert.equal(await venue.evaluate(() => window.submits), 1);

    async function review(expected) {
      if (await panel.read((root) => root.querySelector('#body').hidden)) await panel.click('#toggle');
      const count = launched.length;
      if (await panel.read(root => !root.getElementById('trade').hidden)) {
        const tabs = context.pages().length;
        await panel.click('#panel-review');
        assert.ok(await panel.read(root => root.getElementById('dashboard')?.checkVisibility()));
        assert.equal(context.pages().length, tabs);
        assert.equal(launched.length, count);
      }
      let url;
      if (installed) {
        const dashboard = await panel.openDetail('#dashboard');
        url = new URL(dashboard.url());
        await panel.closeDetail(dashboard);
      } else {
        await panel.click('#dashboard');
        url = await pauseUntil(() => (launched.length > count ? launched.at(-1) : null));
      }
      assert.equal(url.protocol, 'chrome-extension:');
      assert.equal(url.hash, '#journal');
      assert.equal(url.search, expected);
      assert.ok(!url.href.includes('private'));
    }
    await review('?venue=bulk&symbol=SOL');
    await navigate('https://app.pacifica.fi/trade/SOL');
    await host.waitFor();
    await panel.setUnit('USD');
    await panel.click('#pick-size');
    await venue.getByPlaceholder('Amount').click();
    async function held(reason) {
      await pauseUntil(() => panel.read((root, reason) =>
        root.getElementById('save').disabled &&
        root.getElementById('n1').textContent === '—' &&
        root.getElementById('side').disabled && !root.getElementById('side').value &&
        root.getElementById('status').textContent.includes(reason), reason
      ), 10000, 'order panel hold: ' + reason);
    }
    assert.equal(await panel.read((root) => root.getElementById('size').textContent), '数量欄をクリック');
    assert.equal((await panel.observation()).ready, false);
    await venue.getByRole('group').evaluate((group) => {
      const [buy, sell] = group.querySelectorAll('button');
      buy.textContent = 'Buy SOL';
      sell.textContent = 'Sell SOL';
    });
    await venue.getByPlaceholder('Amount').click();
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await venue.getByPlaceholder('Price').click();
    const ready = () => pauseUntil(async () => {
      const plan = await panel.observation();
      return plan?.ready && plan.unit === 'USD' && plan.notional === 200 && plan.entryPrice === 120 && plan;
    });
    assert.equal((await ready()).side, 'long');
    const exits = venue.getByRole('switch', { name: 'TP/SL' });
    await exits.evaluate((el) => el.setAttribute('aria-checked', 'true'));
    await held('TP/SL');
    await exits.evaluate((el) => el.setAttribute('aria-checked', 'false'));
    assert.equal((await ready()).notional, 200);
    await venue.getByRole('group').evaluate((group) => {
      const [buy, sell] = group.querySelectorAll('button');
      buy.textContent = 'Buy BTC';
      sell.textContent = 'Sell BTC';
    });
    await held('市場');
    await navigate('https://www.phoenix.trade/SOL');
    await host.waitFor();
    await panel.click('#link-mode');
    assert.equal(await panel.read((root) => root.getElementById('unit').value), 'SOL');
    await panel.select('source', 'manual');
    await panel.read((root) => {
      const price = root.getElementById('manual');
      price.value = '60';
      price.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await panel.click('#pick-size');
    await venue.locator('#order-size-input').click();
    assert.equal((await output(2, 60)).side, 'long');
    assert.match(await panel.read((root) => root.getElementById('basis').textContent), /1 USDC＝1 USD/);
    const phoenixSize = venue.locator('#order-size-input');
    await phoenixSize.evaluate((input) => input.setAttribute('aria-invalid', 'true'));
    await held('入力エラー');
    await phoenixSize.evaluate((input) => input.removeAttribute('aria-invalid'));
    await output(2, 60);
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read((root) => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    await venue.locator('#order-size-input').fill('1');
    await output(1, 60);
    // On Phoenix the market header can change while the previous route is still visible.
    await venue.getByRole('combobox').evaluate((node) => { node.textContent = 'BTC 40x'; });
    await held('SOL');
    await venue.evaluate(() => history.pushState({}, '', '/?symbol=SOL'));
    await pauseUntil(() => panel.read((root) => root.getElementById('trade').hidden));
    // A bare Phoenix route follows the active selector, not a query parameter
    // or a link hard-coded to the old default market.
    assert.equal(await panel.read(root => root.getElementById('unsupported').hidden), true);
    assert.ok(await panel.read(root => root.querySelector('#auto-history h3')?.textContent.includes('全銘柄')));
    assert.equal(await panel.read(root => root.getElementById('body').hidden), false);
    await panel.click('#toggle');
    assert.equal(await panel.read(root => root.getElementById('body').hidden), true);
    // Repeated pageshow must reuse the controller even when no market is selected.
    await venue.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pageshow')));
    await review('?venue=phoenix&symbol=BTC');
    assert.equal(await host.count(), 1, 'one panel after pageshow on Phoenix /');
    await navigate('https://gmtrade.xyz/trade/SOL-USD');
    await host.waitFor();
    assert.equal(await venue.locator('.tabSelected').innerText(), 'ロング');
    await panel.setUnit('USD');
    await panel.select('source', 'manual');
    await panel.read(root => {
      const price = root.getElementById('manual');
      price.value = '60';
      price.dispatchEvent(new Event('input', { bubbles: true }));
    });
    await panel.click('#pick-size');
    await venue.locator('#margin').click();
    assert.equal((await panel.observation()).ready, false);
    await venue.locator('#size').click();
    const market = await pauseUntil(async () => {
      const value = await panel.observation();
      return value.ready && value.unit === 'USD' && value.quantity === 120 && value;
    }, 5000, 'GMTrade Japanese size');
    assert.equal(market.side, 'long');
    assert.equal(market.notional, 120);
    // The connected Japanese form can replace the whole input container
    // during startup. An identical label alone must not restore a stale size.
    await venue.locator('.tradeBox-exchangeForm-sizeInputCom').evaluate(box => {
      const replacement = box.cloneNode(true);
      replacement.querySelector('input').value = '240';
      box.replaceWith(replacement);
    });
    await held('注文欄が置き換わりました');
    await panel.click('#pick-size');
    await venue.locator('#size').click();
    await pauseUntil(async () => {
      const value = await panel.observation();
      return value.ready && value.side === 'long' && value.notional === 240;
    }, 5000, 'GMTrade reselected size');
    if (!installed) {
      // Do not extend automatic final-action detection to an unverified localized ticket.
      assert.equal(await venue.evaluate(() => PerpAtlasGMTrade.isEntryAction(
        document.querySelector('#size'), document.querySelector('[data-qa="confirm-trade-button"]'))), false);
    }
    await venue.evaluate(() => {
      document.querySelector('.tabSelected').textContent = '空売り';
      document.querySelector('.trade-type-tab-selected').textContent = '指値';
      document.querySelector('.tradeBox-exchangeForm-priceInputCom').hidden = false;
      document.querySelector('.item-select--sizeUnit span').textContent = 'SOL';
    });
    await venue.locator('#size').fill('2');
    await panel.setUnit('SOL');
    await panel.click('#pick-size');
    await venue.locator('#size').click();
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await venue.locator('#price').click();
    assert.equal((await output(2, 60)).side, 'short');
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    const toggle = () => venue.evaluate(() => {
      for (const el of document.querySelectorAll('.toggle-switch,.toggle-switch-handle')) el.classList.toggle('checked');
    });
    await toggle();
    await held('TP/SL');
    await toggle();
    await output(2, 60);
    await venue.locator('.trade-type-tab-selected').evaluate(node => node.textContent = 'Limit');
    await held('GMTrade');
    await venue.locator('.trade-type-tab-selected').evaluate(node => node.textContent = '指値');
    await output(2, 60);
    // During a language switch the price may still be Japanese on an
    // English limit ticket. A bound size alone must never arm the button.
    await venue.evaluate(() => {
      document.querySelector('.tabSelected').textContent = 'Short';
      document.querySelector('.trade-type-tab-selected').textContent = 'Limit';
      document.querySelector('.tradeBox-exchangeForm-sizeInputCom label').textContent = 'Size';
      document.querySelector('.profitLoss-label').textContent = 'Take Profit / Stop Loss';
      document.querySelector('[data-qa="confirm-trade-button"]').textContent = 'Create Limit Order';
    });
    const ticketState = () => venue.evaluate(() => {
      const size = document.querySelector('#size'), price = document.querySelector('#price');
      const button = document.querySelector('[data-qa="confirm-trade-button"]');
      return [PerpAtlasGMTrade.order(size).status, PerpAtlasGMTrade.order(price).status,
        PerpAtlasGMTrade.isEntryAction(size, button)];
    });
    if (!installed) assert.deepEqual(await ticketState(), ['held', 'held', false]);
    await held('GMTrade');
    await venue.locator('.priceInputCom-header label').evaluate(node => node.textContent = 'Price');
    if (!installed) assert.deepEqual(await ticketState(), ['bound', 'bound', true]);
    await output(2, 60);
    await venue.locator('.tradeBox-exchangeForm-sizeInputCom label').evaluate(node => node.textContent = 'サイズ');
    if (!installed) assert.deepEqual(await ticketState(), ['held', 'held', false]);
    await held('GMTrade');
    await venue.locator('.tradeBox-exchangeForm-sizeInputCom label').evaluate(node => node.textContent = 'Size');
    await output(2, 60);
    await venue.locator('.tabSelected').evaluate(node => node.textContent = 'スワップ');
    await held('GMTrade');
    assert.equal(await venue.evaluate(() => window.submits), 0);
    await navigate('https://jup.ag/swap');
    assert.equal(await host.count(), 0);
    await venue.evaluate(() => history.pushState({}, '', '/perps/short/SOL?ref=private'));
    await host.waitFor();
    await review('?venue=jupiter&symbol=SOL&side=short');
    await venue.evaluate(() => history.pushState({}, '', '/swap/USDC'));
    await host.waitFor({ state: 'detached' });
    for (const [url, expected] of [
      ['https://app.pacifica.fi/trade/BTC', '?venue=pacifica&symbol=BTC'],
      ['https://gmtrade.xyz/', '?venue=gmtrade'],
      ['https://www.phoenix.trade/', '?venue=phoenix'],
    ]) {
      await navigate(url);
      await host.waitFor();
      await review(expected);
    }
    if (installed) {
      // A DEX permitting embeds can try to mount the public bootstrap itself.
      // Its frame must remain empty even as a genuine journal opens alongside.
      await navigate('https://app.bulk.trade/trade/SOL-USD?embed-fixture');
      await host.waitFor();
      const fake = 'chrome-extension://' + installedId + '/panel.html#' + require('node:crypto').randomUUID();
      await venue.evaluate(src => {
        const iframe = document.createElement('iframe');
        iframe.src = src;
        document.body.append(iframe);
      }, fake);
      const unauthorized = await pauseUntil(() => venue.frame({url:fake}), 5000, 'untrusted bootstrap');
      await unauthorized.waitForLoadState();
      await review('?venue=bulk&symbol=SOL');
      assert.equal(unauthorized.url(), fake);
      assert.equal(await unauthorized.locator('input, select, button, main').count(), 0);
      assert.equal(await unauthorized.evaluate(() => document.documentElement.dataset.view), undefined);
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    if (!installed) await checkChartPointer(context);
    console.log(
      installed
        ? 'PASS installed MV3 (offline venue fixture)'
        : 'PASS offline DOM + actual extension handlers (fixture transport & market data)'
    );
    console.log(
      'Native quantity/limit changes, after-cost P&L, persistence, empty resets, SPA routes, 5 venue launchers.'
    );
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
