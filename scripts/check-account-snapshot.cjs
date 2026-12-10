// Installed MV3 path with a synthetic Pacifica account and public-API responses.
const assert = require('node:assert/strict');
const { launchInstalled, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');
const venue = 'https://app.pacifica.fi/trade/SOL', account = '11111111111111111111111111111111';
async function checkPage() {
  const { chromium } = require('playwright');
  const { launchOptions } = require('./extension-browser.cjs');
  const { createSnapshotService } = await import('../extension/account-snapshot.js');
  const browser = await chromium.launch(launchOptions(false, true, 'en-US'));
  try {
    const page = await browser.newPage(), updated = Date.now() - 5000;
    let reads = 0;
    const service = createSnapshotService({ fetcher: async url => {
      assert.equal(new URL(url).searchParams.get('account'), account);
      reads++;
      const data = new URL(url).pathname.endsWith('/positions') ? [{ symbol: 'SOL',
        amount: '2', entry_price: '80', side: 'bid', isolated: false, created_at: updated, updated_at: updated }] : [];
      return Response.json({ success: true, data, last_order_id: 100 });
    } });
    await page.exposeFunction('send', async (type, args) => {
      if (type === 'live-account-stop') { service.cancel(1); return { ok: true }; }
      assert.equal(type, 'live-account-snapshot');
      const snapshot = await service.read({ tabId: 1, documentId: 'test', venue: 'pacifica',
        account: args.account, symbol: 'SOL' }, () => page.evaluate(id => PerpAtlasGuard.pacificaAccount() === id, account));
      return { ok: true, snapshot };
    });
    await page.setContent('<div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu" aria-expanded="false" title="' +
      account + '">Account</button></div>');
    await page.evaluate(() => { window.chrome = { runtime: { onMessage: { addListener() {}, removeListener() {} } } }; });
    for (const file of ['i18n-core', 'order-decision', 'position-change', 'live-guard-ui', 'account-snapshot-ui'])
      await page.addScriptTag({ path: require('node:path').join(__dirname, '../extension/' + file + '.js') });
    await page.evaluate(() => {
      const change = PerpAtlasPositionChange.create({ symbol: 'SOL', overlay: true });
      document.body.append(change.root);
      change.root.open = true;
      PerpAtlasAccountSnapshot.mount({ change, venue: 'pacifica', symbol: 'SOL', active: () => true, send });
    });
    await page.locator('#change-held').fill('7');
    assert.equal(reads, 0);
    await page.getByRole('button', { name: 'このタブで自動取得' }).click();
    await page.waitForFunction(() => document.querySelector('#change-held').disabled &&
      document.querySelector('#change-held').value === '2');
    assert.equal(await page.locator('#change-basis').inputValue(), '80');
    assert.ok(reads >= 6);
    await page.locator('button[aria-label="Switch account"]').evaluate(b => b.title = 'So11111111111111111111111111111111111111112');
    await page.waitForFunction(() => !document.querySelector('#change-held').disabled && document.querySelector('#change-held').value === '7');
    console.log('PASS browser UI + account adapter, consent, USDC basis and restoration after account switch');
  } finally { await browser.close(); }
}

(async () => {
  if (process.argv.includes('--page')) return checkPage();
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    let reads = 0;
    const updated = Date.now() - 5000;
    await browser.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.href === venue) return route.fulfill({ contentType: 'text/html', body:
        '<body><div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu" aria-expanded="false" title="' +
        account + '">Account</button></div><section id="placeorder-section"></section>' });
      if (url.host === 'api.pacifica.fi' && url.searchParams.get('account') === account) {
        reads++;
        const data = url.pathname.endsWith('/positions') ?
          [{ symbol: 'SOL', amount: '2', entry_price: '80', side: 'bid', isolated: false, created_at: updated - 5, updated_at: updated }] : [];
        return route.fulfill({ json: { success: true, data, last_order_id: 100 } });
      }
      return route.fulfill({ status: 503, body: 'offline' });
    });
    await workerInfo(browser);
    const page = await browser.newPage();
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.read(root => {
      root.querySelector('#position-change').open = true;
      const manual = root.querySelector('#change-held');
      manual.value = '7';
      manual.dispatchEvent(new Event('input'));
    });
    assert.equal(reads, 0);
    await panel.click('Track in this tab');
    await pauseUntil(() => panel.read(root => root.querySelector('#change-held').disabled &&
      root.querySelector('#change-held').value === '2'), 10000, 'verified position on the ticket');
    assert.equal(await panel.read(root => root.querySelector('#change-basis').value), '80');
    assert.ok(reads >= 6);
    await page.locator('button[aria-label="Switch account"]').evaluate(b => b.title = 'So11111111111111111111111111111111111111112');
    await pauseUntil(() => panel.read(root => !root.querySelector('#change-held').disabled &&
      root.querySelector('#change-held').value === '7'), 2500, 'manual size restored after account switch');
    console.log('PASS installed snapshot consent, worker lookup, USDC holding and account switch');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
