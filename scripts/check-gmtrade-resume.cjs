// Run the GMTrade review on localhost with a synthetic finalized RPC.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

async function run() {
  const server = spawn(process.execPath, [require.resolve('./demo.js')], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const url = new URL('/dashboard.html?venue=gmtrade&symbol=SOL#journal', String(line).trim().split(' ').at(-1)).href;
    browser = await chromium.launch(launchOptions(false));
    const context = await browser.newContext({ locale: 'en-US' });
    const address = '1'.repeat(32), cursors = [];
    const signatures = [...'23456789A'].map(c => '1'.repeat(63) + c);
    let throttle = true;
    await context.route(/^https:/, route => {
      if (route.request().url() !== 'https://api.mainnet-beta.solana.com/') return route.abort();
      const { method, params } = route.request().postDataJSON();
      assert.equal(method, 'getSignaturesForAddress');
      assert.equal(params[0], address);
      const before = params[1].before;
      cursors.push(before ?? null);
      if (before && throttle) return route.fulfill({ status: 429 });
      const items = before ? signatures.slice(8) : signatures.slice(0, 8);
      return route.fulfill({ json: { result: items.map(signature => ({ signature, err: { synthetic: true } })) } });
    });
    async function openReview() {
      const page = await context.newPage();
      await page.goto(url);
      const source = page.locator('select').filter({ has: page.locator('option[value=position]') });
      await source.selectOption('position');
      await page.getByLabel('Position address', { exact: true }).fill(address);
      return page;
    }
    let page = await openReview();
    await page.getByRole('button', { name: 'Load history', exact: true }).click();
    await page.getByText(/Checked 8 transactions/).waitFor();
    await page.getByRole('button', { name: 'Load older history' }).click();
    await page.getByText(/HTTP 429/).waitFor();
    await page.close();

    throttle = false;
    page = await openReview();
    await page.getByText(/Last successful page 1 \(8 records\)/).waitFor();
    await page.getByRole('button', { name: 'Resume from saved page' }).click();
    await page.getByText(/Checked 9 transactions.*Failed and excluded 9/).waitFor();
    assert.deepEqual(cursors, [null, signatures[7], signatures[7]]);
    console.log('PASS GMTrade RPC resumes after HTTP 429 and reopening the account, without fetching page one again');
  } finally {
    server.kill();
    await browser?.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
