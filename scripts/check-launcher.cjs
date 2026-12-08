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
        if (!/^\/[a-z-]+\.js$/.test(url.pathname)) return route.abort();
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
          body: url.hostname === 'app.pacifica.fi' && url.pathname === '/trade/SOL' ? pacificaFixture : fixture,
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
        ['mainnet-api1.bulk.trade', 'api.pacifica.fi', 'perp-api.phoenix.trade'].includes(url.hostname)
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
          Object.assign(globalThis.chrome, {
            runtime: {
              id,
              sendMessage: (message) => window.fixtureSend(message),
              onMessage: { addListener: (fn) => (window.receiveFromWorker = fn) },
            },
          });
        },
        { id }
      );
    }
    venue = await context.newPage();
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
      await panel.select('source', 'market');
      await output(2, 101);
      const reads = totalMarketReads;
      await quantity.fill('3');
      await output(3, 101);
      assert.equal(totalMarketReads, reads, 'changing quantity should reuse the public market price');
    }
    await panel.click('#save');
    await pauseUntil(() =>
      panel.read((root) => root.querySelector('#status').textContent.includes('保存しました'))
    );
    if (!installed) {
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
      ), 10000, 'Pacifica hold: ' + reason);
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
