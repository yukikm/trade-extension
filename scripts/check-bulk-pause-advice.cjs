// Real content panel and BULK size binder, with an offline ticket, wallet,
// dashboard port and guard evidence. Neither button submits an order.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, panelDriver } = require('./extension-browser.cjs');

(async () => {
  const options = launchOptions(false);
  options.args.push('--host-resolver-rules=MAP * ~NOTFOUND');
  const browser = await chromium.launch(options);
  try {
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const venue = 'https://app.bulk.trade/trade/SOL-USD';
    await page.route('**/*', route => route.request().url() === venue ? route.fulfill({
      contentType: 'text/html',
      body: '<main id="orderForm" style="margin:120px 0 0 50vw">' +
        '<label>Order size in SOL <input id="size" type="number" value="2"></label>' +
        '<button id="buy">Buy / Long</button><button id="sell">Sell / Short</button></main>',
    }) : route.abort());
    await page.goto(venue);
    await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await page.clock.setFixedTime(new Date('2026-01-01T12:00:00Z'));
    await page.evaluate(() => {
      const event = () => {
        const listeners = new Set();
        return { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn),
          emit: value => { for (const fn of listeners) fn(value); } };
      };
      const identityChannel = crypto.randomUUID();
      window.addEventListener('perp-atlas-bulk-wallet-' + identityChannel, e => e.preventDefault());
      const scope = { account: '1'.repeat(32), pdaIndex: 0, subaccount: 0, ruleRevision: 'rev', timeZone: 'UTC' };
      const origin = 'chrome-extension://fixture';
      window.sources = [];
      window.clicks = [];
      for (const id of ['buy', 'sell']) document.getElementById(id).onclick = () => clicks.push(id);
      const port = { name: 'perp-pause-source-v1', sender: { id: 'fixture', origin, url: origin + '/dashboard.html' },
        onMessage: event(), onDisconnect: event(), disconnect() { this.onDisconnect.emit(); },
        postMessage(message) { if (message.op === 'source') sources.push(message); } };
      window.connect = () => chrome.runtime.onConnect.emit(port);
      window.classify = () => port.onMessage.emit({ op: 'result', id: sources.at(-1).id,
        focus: 'review_rule', expiresAt: Date.now() + 5000 });
      chrome.storage = { onChanged: event(), local: { get: async key => ({ [key]: key === 'perp-atlas/assistance/v1/pause' }) } };
      chrome.runtime = { connect:window.fixtureGuardConnect, id: 'fixture', onConnect: event(), onMessage: event(), getURL: name => origin + '/' + name,
        getManifest: () => ({ content_security_policy: { extension_pages: "frame-ancestors 'none'" } }),
        sendMessage: async ({ type, observeAdvice }) => {
          if (type === 'read-venue') return { available: true, context: { venue: 'bulk', symbol: 'SOL' } };
          if (type === 'live-guard-invalidate') return { ok: true };
          if (type !== 'live-guard') return { ok: false };
          const now = Date.now();
          const evidence = window.uncalibrated ? {
            validUntil:0, observationValidUntil:now+5000, freshness:{reason:'unmeasured_policy'},
            ...(observeAdvice && {identityChannel}),
          } : {validUntil:now+5000, identityChannel, sourceFreshness:{
            verified:true, ledgerAt:now, positionAt:now, validUntil:now+2000,
          }};
          return { ...scope, ...evidence, symbol: 'SOL', ok: true, observedAt: now,
            position: '0', mode: 'net', rules: [window.activeRule ? { status: 'active', until: now + 30000, label: 'Rule' }
              : { status: 'inactive', label: 'Rule' }],
            daily: { ...scope, venue: 'bulk', basis: 'posted-cashflows', status: 'verified', currency: 'USD',
              net: window.activeRule ? '-12' : '-2', start: now - 10000, end: now + 60000, asOf: now, validUntil: now + 60000 } };
        } };
      window.PerpAtlasGuardSettings = { mount({ sync }) {
        window.activate = active => { window.activeRule = active; sync({ ...scope, dailyLimit: '10' }); };
        return {};
      } };
    });
    for (const file of ['order-decision', 'live-direction', 'live-binding', 'bulk-guard-form', 'history-market', 'pause-advice', 'live-guard-ui', 'panel-layout', 'content'])
      await page.addScriptTag({ path: path.join(extension, file + '.js') });
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor({ timeout: 5000 });
    const panel = await panelDriver(page);
    await panel.setUnit('SOL');
    await panel.click('#pick-size');
    await page.locator('#size').click();
    await page.evaluate(() => connect());
    await panel.read(root => { root.getElementById('pause-observe').closest('details').open = true; });
    const start = async (side, active = false, mode = 'observe') => {
      if (side) await panel.select('side', side);
      const before = await page.evaluate(() => sources.length);
      await page.evaluate(active => activate(active), active);
      await panel.click('#pause-' + mode);
      if (side) await page.waitForFunction(n => sources.length > n, before);
      assert.deepEqual(await page.evaluate(n => sources.slice(n).map(s => [s.venue, s.side]), before),
        side ? [['bulk', side]] : []);
      if (side) await page.evaluate(() => classify());
    };
    const log = () => panel.read(root => [...root.querySelectorAll('ol li')].map(item => item.textContent));
    await start(null);
    await start('long');
    await page.locator('#buy').click();
    assert.match((await log())[0], /bulk \/ SOL \/ long/);
    await start('short');
    await page.locator('#sell').click();
    assert.match((await log())[0], /bulk \/ SOL \/ short/);
    await start('long');
    await page.locator('#sell').click();
    assert.deepEqual(await log(), [], 'the opposite action cannot use the reviewed side');
    await start('short');
    // Even a silent selection change must be checked again at the click.
    await panel.read(root => { root.getElementById('side').value = 'long'; });
    await page.locator('#sell').click();
    assert.deepEqual(await log(), []);
    await start('short', true);
    await page.locator('#buy').click();
    assert.deepEqual(await log(), []);
    assert.deepEqual(await page.evaluate(() => clicks), ['buy', 'sell', 'sell', 'sell'],
      'only the existing rule stops the last buy regardless of the preview side');
    // A genuinely final route can apply an opt-in recommendation while its
    // source is certified. The same reviewed input only logs once calibration is removed.
    await start('long', false, 'enforce');
    await page.locator('#buy').click();
    assert.equal(await page.evaluate(() => clicks.length), 4);
    await page.evaluate(() => { window.uncalibrated = true; });
    await start('long', true, 'enforce');
    await page.locator('#buy').click();
    assert.deepEqual(await page.evaluate(() => clicks), ['buy', 'sell', 'sell', 'sell', 'buy']);
    assert.match((await log())[0], /bulk \/ SOL \/ long/);
    assert.deepEqual(errors, []);
    console.log('PASS BULK pause observations verify the selected side and actual ticket button independently');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
