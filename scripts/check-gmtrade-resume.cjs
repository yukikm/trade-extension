// Run the GMTrade review on localhost with a synthetic finalized RPC.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

const { tx, encode } = require('./gmtrade-rpc-fixture.cjs');

async function checkOwnerDeletion(context, url) {
  const canonical = encode(Buffer.alloc(32, 4)), uncommitted = encode(Buffer.alloc(32, 5));
  const other = encode(Buffer.alloc(32, 6)), unknown = encode(Buffer.alloc(32, 7));
  const owners = [3, 3, 9, 3], positions = [canonical, uncommitted, other, unknown];
  const records = new Map(positions.map((position, i) => {
    const ids = { ownerByte: owners[i], positionByte: i + 4 };
    return [position, [tx(2 * i + 2, 1, 0, 102, 0n, ids), tx(2 * i + 1, 0, 1, 100, 0n, ids)]];
  }));
  const transactions = new Map([...records.values()].flat().map(row => [row.transaction.signatures[0], row]));
  const failed = Array.from({ length: 8 }, (_, i) => ({ signature: encode(Buffer.alloc(64, 100 + i)), err: {} }));
  await context.route('https://api.mainnet-beta.solana.com/', route => {
    const { method, params } = route.request().postDataJSON();
    let result;
    if (method === 'getSignaturesForAddress') {
      result = params[0] === unknown && !params[1].before ? failed :
        records.get(params[0]).map(row => ({ signature: row.transaction.signatures[0], err: null, slot: row.slot }));
    } else {
      assert.equal(method, 'getTransaction');
      result = transactions.get(params[0]);
      assert.ok(result);
    }
    return route.fulfill({ json: { jsonrpc: '2.0', id: 1, result } });
  });
  async function lookup(position, resume = false) {
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('.gmtrade-history > summary').click();
    await page.locator('select').filter({ has: page.locator('option[value=position]') }).selectOption('position');
    await page.getByLabel('Position address', { exact: true }).fill(position);
    await page.getByRole('button', { name: resume ? 'Resume from saved page' : 'Load history', exact: true }).click();
    return page;
  }
  const save = page => page.locator('[data-native-import="gmtrade"]');
  // Only P is in the verified journal when its owner deletes the account.
  const ledger = await lookup(canonical);
  await save(ledger).click();
  await ledger.getByText(/Imported 1 closed position/).waitFor();
  for (const address of [uncommitted, other]) {
    const staged = await lookup(address);
    await save(staged).waitFor();
    await staged.close();
  }
  const metadata = await lookup(unknown);
  await metadata.getByText(/Checked 8 transactions/).waitFor();
  await metadata.close();
  const state = page => page.evaluate(async positions => {
    const db = await (await import('./storage.js')).database();
    return Promise.all(positions.map(address => {
      const scope = ['live', 'gmtrade', address, '', 'rpc-position'];
      return new Promise((resolve, reject) => {
        const tx = db.transaction(['scans', 'streams', 'pages']);
        const scan = tx.objectStore('scans').get(scope);
        const range = IDBKeyRange.bound([scope], [scope, []]);
        const streams = tx.objectStore('streams').count(range), pages = tx.objectStore('pages').count(range);
        tx.oncomplete = () => resolve([Boolean(scan.result), streams.result, pages.result]);
        tx.onabort = () => reject(tx.error);
      });
    }));
  }, [uncommitted, other, unknown]);
  assert.deepEqual(await state(ledger), Array(3).fill([true, 1, 1]));
  ledger.once('dialog', dialog => dialog.accept());
  await ledger.getByRole('button', { name: 'Delete this account’s history' }).click();
  await ledger.getByText('Deleted the imported account history.').waitFor();
  assert.deepEqual(await state(ledger), [[false, 0, 0], [true, 1, 1], [true, 1, 1]]);
  const resumed = await lookup(unknown, true);
  await resumed.getByText(/Another import advanced first/).waitFor();
  assert.deepEqual(await state(ledger), [[false, 0, 0], [true, 1, 1], [false, 0, 0]]);
  assert.equal(await ledger.evaluate(async () => (await (await import('./journal-db.js')).readJournal()).nativePositions.length), 0);
  await resumed.close();
  await ledger.close();
}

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
      return route.fulfill({ json: { jsonrpc: '2.0', id: 1, result: items.map(signature => ({ signature, err: { synthetic: true } })) } });
    });
    async function openReview() {
      const page = await context.newPage();
      await page.goto(url);
      await page.locator('.gmtrade-history > summary').click();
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
    await page.close();
    await checkOwnerDeletion(context, url);
    console.log('PASS GMTrade RPC resumes after HTTP 429. Deleting the account purges its uncommitted position, preserves the other owner, and rejects late-discovered deleted-owner events.');
  } finally {
    server.kill();
    await browser?.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
