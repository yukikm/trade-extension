// Offline DOM integration. Only browser message transport and network responses
// are substituted in the default run. --installed uses Chrome's own MV3 routing.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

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

async function main() {
  const context = await chromium.launchPersistentContext('', launchOptions(installed));
  try {
    context.setDefaultTimeout(12000);
    const launched = [],
      unexpected = [];
    let installedId;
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
          })[url.origin + url.pathname] || fixture,
          ...(installed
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
      await bg.exposeFunction('fixtureOpen', (url) => launched.push(new URL(url)));
      await bg.exposeFunction('fixtureUrl', () => venue?.url() || 'about:blank');
      await bg.evaluate(
        async ({ id }) => {
          const stub = {
            action: { onClicked: { addListener: (fn) => (window.action = fn) } },
            runtime: {
              id,
              getURL: () => 'chrome-extension://' + id + '/',
              onMessage: { addListener: (fn) => (window.receive = fn) },
            },
            tabs: {
              create: ({ url }) => window.fixtureOpen(url),
              get: async () => ({ url: await window.fixtureUrl() }),
            },
          };
          Object.assign(globalThis.chrome, stub);
          await import('/background.js');
        },
        { id }
      );
      await context.exposeBinding('fixtureSend', async ({ frame, page }, message) => {
        return bg.evaluate(
          ({ message, sender }) =>
            new Promise((resolve) => {
              if (!window.receive(message, sender, resolve)) resolve(null);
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
    if (installed) installedId = (await workerInfo(context)).manifest.id;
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
    assert.equal(second.compareNotional, 120);
    assert.ok(Math.abs(second.takeProfit - first.takeProfit * 2) < 0.021);
    assert.ok(Math.abs(second.stopLoss - first.stopLoss * 2) < 0.021);
    await venue.locator('#limit').fill('130');
    await output(2, 130);
    if (!installed) {
      await venue.evaluate(() => {
        const send = chrome.runtime.sendMessage.bind(chrome.runtime);
        window.fieldEstimates = [];
        chrome.runtime.sendMessage = async message => {
          if (message.type === 'live-chart') return {bar:{time:Date.now()}};
          if (message.type === 'live-analysis' && message.bar) return {ok:false, error:'注文試算の有効期限切れ'};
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
      const beforeChart = launched.length;
      await panel.click('#pick-chart');
      await pauseUntil(() => panel.read(root => root.getElementById('chart-status').textContent === '注文試算の有効期限切れ'));
      assert.equal(launched.length, beforeChart, 'an expired order must not open a default-size chart');
      await quantity.fill('2');
      await panel.select('source', 'market');
      await output(2, 101);
      const reads = totalMarketReads;
      await quantity.fill('3');
      await output(3, 101);
      assert.equal(totalMarketReads, reads, 'changing quantity should reuse the public market price');
    }
    let handoffDashboard;
    if (installed) {
      await panel.read(root => {
        root.getElementById('order-rules').open = true;
        root.getElementById('rule-name').value = 'SOL test';
      });
      await panel.click('#store-rule');
      await pauseUntil(() => panel.read(root => root.getElementById('rule-list').selectedOptions[0]?.textContent === 'SOL test · v1'));
      await panel.click('#apply-rule');
      await panel.select('side','short');
      await quantity.fill('4');
      await output(4,130);
      const opening = context.waitForEvent('page');
      await panel.click('#order-analysis');
      const dashboard = await opening;
      await dashboard.waitForURL('chrome-extension://**/dashboard.html*');
      const handoff = new URL(dashboard.url());
      assert.match(handoff.searchParams.get('order'), /^[a-f0-9-]{36}$/);
      assert.deepEqual([...handoff.searchParams.keys()].sort(), ['order','symbol','venue']);
      await dashboard.waitForFunction(() => document.getElementById('notional').valueAsNumber === 520 &&
        document.getElementById('compareNotional').valueAsNumber === 260 &&
        document.querySelector('#presets [role="status"]').textContent.includes('SOL test v1'));
      assert.equal(await dashboard.evaluate(async ()=>(await import('./presets.js')).activePreset(document.getElementById('presets')).id),
        JSON.stringify(['bulk','live','SOL test',1]));
      await dashboard.reload();
      await dashboard.waitForFunction(() => document.getElementById('notional').valueAsNumber === 520 &&
        document.getElementById('compareNotional').valueAsNumber === 260);
      const missing = await context.newPage();
      const expired = new URL(handoff);
      expired.searchParams.set('order', require('node:crypto').randomUUID());
      await missing.goto(expired.href);
      await missing.getByRole('link', {name:'注文条件を使わずに開く'}).click();
      assert.equal(new URL(missing.url()).searchParams.has('order'), false);
      await missing.close();
      await venue.bringToFront();
      const openingJournal = context.waitForEvent('page');
      await panel.click('#order-history');
      const journal = await openingJournal;
      await journal.waitForURL('chrome-extension://**/dashboard.html*#journal');
      await journal.waitForFunction(() => document.getElementById('status').textContent.includes('取得できませんでした'));
      await journal.getByRole('button', {name:'全履歴を表示'}).click();
      await journal.getByText('この取引所の履歴はまだありません', {exact:false}).first().waitFor();
      await journal.close();
      handoffDashboard = dashboard;
      await venue.bringToFront();
      await panel.click('#save');
      await pauseUntil(() => panel.read(root=>root.getElementById('status').textContent.includes('保存しました')));
      const [saved] = await dashboard.evaluate(async ()=>(await import('./storage.js')).allPlans());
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
        fee.value = '4.2';
        fee.dispatchEvent(new Event('input',{bubbles:true}));
      });
      await panel.select('side','long');
      await quantity.fill('2');
      await output(2,130);
    }
    await panel.click('#save');
    await pauseUntil(() =>
      panel.read((root) => root.querySelector('#status').textContent.includes('保存しました'))
    );
    if (installed) {
      const saved = await handoffDashboard.evaluate(async ()=>(await import('./storage.js')).allPlans());
      const edited = saved.find(p=>p.feeBps === 4.2);
      assert.equal(edited?.preset,null);
      assert.equal(saved.length,2);
      await handoffDashboard.close();
      await venue.bringToFront();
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
      const opened = installed ? context.waitForEvent('page') : null;
      const count = launched.length;
      await panel.click('#dashboard');
      let url;
      if (opened) {
        const dashboard = await opened;
        await dashboard.waitForURL('chrome-extension://**/dashboard.html*');
        url = new URL(dashboard.url());
        await dashboard.close();
      } else {
        url = await pauseUntil(() => (launched.length > count ? launched.at(-1) : null));
      }
      assert.equal(url.protocol, 'chrome-extension:');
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
    assert.equal((await ready()).compareNotional, 100);
    await venue.getByRole('group').evaluate((group) => {
      const [buy, sell] = group.querySelectorAll('button');
      buy.textContent = 'Buy BTC';
      sell.textContent = 'Sell BTC';
    });
    await held('市場');
    await navigate('https://www.phoenix.trade/SOL');
    await host.waitFor();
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
    await panel.click('#save');
    await pauseUntil(() => panel.read((root) => !root.getElementById('saved-plans').hidden));
    await venue.locator('#order-size-input').fill('1');
    await output(1, 60);
    // On Phoenix the market header can change while the previous route is still visible.
    await venue.getByRole('combobox').evaluate((node) => { node.textContent = 'BTC 40x'; });
    await held('SOL');
    await venue.evaluate(() => history.pushState({}, '', '/?symbol=SOL'));
    await pauseUntil(() => panel.read((root) => root.getElementById('trade').hidden));
    assert.equal(await panel.read((root) => root.querySelector('#unsupported a').href), 'https://www.phoenix.trade/SOL');
    await review('?venue=phoenix');
    await Promise.all([
      venue.waitForURL('https://www.phoenix.trade/SOL'),
      panel.click('SOLの注文画面で連携する'),
    ]);
    if (installed) await pauseUntil(() => panel.read((root) => !root.getElementById('trade').hidden));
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
    assert.deepEqual(unexpected, []);
    assert.deepEqual(errors, []);
    console.log(
      installed
        ? 'PASS installed MV3 (offline venue fixture)'
        : 'PASS offline DOM + actual extension handlers (fixture transport & market data)'
    );
    console.log(
      'Native quantity/limit changes, two-size P&L, persistence, empty resets, SPA routes, 5 venue launchers.'
    );
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
