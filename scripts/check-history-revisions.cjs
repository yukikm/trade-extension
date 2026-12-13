// Exercise the normal file-import UI and IndexedDB with synthetic records on localhost.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { launchOptions, pauseUntil } = require('./extension-browser.cjs');

async function run() {
  const server = spawn(process.execPath, [require.resolve('./demo.js')], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const url = new URL('/dashboard.html?venue=bulk&symbol=SOL#journal', String(line).trim().split(' ').at(-1)).href;
    browser = await chromium.launch(launchOptions(false));
    const page = await browser.newPage({ locale: 'en-US' });
    await page.route(/^https:/, route => route.abort());
    await page.goto(url);
    const file = page.getByLabel('Normalized history JSON');
    await page.getByText('Import from file', { exact:true }).click();
    await file.waitFor();
    const scope = { venue: 'bulk', account: 'revision-fixture', symbol: 'SOL' };
    const day = Date.UTC(2026, 11, 1), nextDay = day + 86400000;
    const fill = (id, idScope, side, quantity, price, time) => ({
      ...scope, id, idScope, type: 'fill', side, quantity, price, time, fee: '0',
    });
    const initial = [
      fill('open', 'first', 'buy', '2', '100', day),
      fill('partial', 'first', 'sell', '1', '110', day + 1000),
      fill('close', 'first', 'sell', '1', '120', nextDay),
      fill('open', 'second', 'buy', '1', '50', nextDay + 1000),
      fill('close', 'second', 'sell', '1', '49', nextDay + 2000),
    ];
    const plan = { id: 'frozen', venue: 'bulk', account: scope.account, time: day, review: { referenceNet: '30' } };
    await page.evaluate(async p => (await import('./storage.js')).addPlan(p), plan);
    async function upload(events, cancelledEvents, expectedVersion, error) {
      await file.setInputFiles({ name: 'revised.json', mimeType: 'application/json',
        buffer: Buffer.from(JSON.stringify({ version: 1, startsFlat: true, events, cancelledEvents })) });
      if (error) return page.getByText(error).waitFor();
      await pauseUntil(() => page.evaluate(async expected =>
        (await (await import('./journal-db.js')).readJournal()).ledgerVersion === expected, expectedVersion),
        10000, 'committed ledger version ' + expectedVersion);
    }
    async function read() {
      return page.evaluate(async s => {
        const { readJournal } = await import('./journal-db.js');
        const { readDerivedRows } = await import('./derived-history.js');
        const { journalRevisions } = await import('./journal-versions.js');
        const file = await readJournal(), derived = await readDerivedRows({ ...s, revision: file.revision });
        return { file, derived, versions: await journalRevisions(s),
          original: await journalRevisions({ ...s, atVersion: 1, current: true }),
          plan: await (await import('./storage.js')).getPlan('frozen') };
      }, scope);
    }
    await upload([initial[0], { ...initial[0], id: 'new-second', side: 'sell' }], undefined, 0, /Cannot verify simultaneous records/);
    await upload(initial, undefined, 1);
    const first = await read();
    assert.equal(first.derived.scopes[0].positions.closed.length, 2);
    assert.equal(first.versions.length, 5);
    const partial = { ...initial[1], price: '105' };
    const fee = { ...scope, type: 'funding', id: 'late-fee', amount: '2', time: day + 500 };
    await upload([initial[0], partial, ...initial.slice(2), fee], undefined, 2);
    let result = await read();
    const orderedV2 = await page.evaluate(async s => (await (await import('./journal-versions.js'))
      .journalRevisions({ ...s, atVersion: 2, current: true })).map(row => row.value.id), scope);
    assert.deepEqual(orderedV2, result.file.events.map(e => e.id));
    const pnl = value => value.derived.scopes[0].positions.closed.map(p => p.netExact).sort();
    assert.deepEqual(pnl(first), ['-1', '30']);
    assert.deepEqual(pnl(result), ['-1', '23']);
    assert.deepEqual(result.derived.scopes[0].days.map(d => d.amount), ['3', '19']);
    const correction = result.versions.find(row => row.action === 'correct');
    assert.equal(correction.value.price, '105');
    assert.equal(correction.previousVersion, 1);
    assert.equal(correction.occurredAt, day + 1000);
    assert.ok(Number.isSafeInteger(correction.observedAt));
    assert.equal(result.original.find(r => r.value.id === 'partial').value.price, '110');
    await page.getByText('History revisions and daily P&L', { exact: true }).click();
    await page.getByText(/v2 · Corrected · fill \/ partial/).waitFor();

    await upload([], [{ ...partial, idScope: 'not-the-same-lifecycle' }], 2, /Could not match 1 withdrawal/);
    assert.equal((await read()).file.ledgerVersion, 2);
    await upload([], [fee], 3);
    result = await read();
    assert.deepEqual(pnl(result), ['-1', '25']);
    assert.equal(result.versions.find(row => row.action === 'cancel').previousVersion, 2);
    assert.deepEqual(result.plan, plan);
    const beforeReplay = result.file.revision;
    await upload([], [fee], 3, /These withdrawals were already applied/);
    assert.equal((await read()).file.revision, beforeReplay);
    const tied = { ...fee, time: partial.time };
    await upload([initial[0], partial, ...initial.slice(2), tied], undefined, 3, /Cannot verify simultaneous records/);
    assert.equal((await read()).file.ledgerVersion, 3);
    await upload([initial[0], { ...partial, sourceOrder: 1 }, ...initial.slice(2), { ...tied, sourceOrder: 2 }], undefined, 4);
    assert.equal((await read()).versions.find(row => row.action === 'reinstate').previousVersion, 3);
    await page.reload();
    await page.getByText('Import from file', { exact:true }).click();
    await file.waitFor();
    result = await read();
    assert.deepEqual(pnl(result), ['-1', '23']);
    assert.deepEqual(result.plan, plan);
    await upload([], [...initial, fee], 5);
    result = await read();
    assert.equal(result.file.events.length, 0);
    assert.equal(result.original.length, 5);
    await page.getByText('History revisions and daily P&L', { exact: true }).click();
    await page.getByText(/v5 · Withdrawn/).first().waitFor();
    page.once('dialog', dialog => dialog.accept());
    await page.getByRole('button', { name: 'Delete this account’s history' }).click();
    await pauseUntil(() => page.evaluate(async s => !(await (await import('./journal-versions.js')).journalRevisions(s)).length, scope),
      10000, 'deleted revision archive');
    assert.deepEqual((await read()).plan, plan);
    // Account B's older records move A in the whole file, while A's own
    // execution order and version stay stable across repeated erasure of B.
    const accountB = 'revision-fixture-B';
    const a = [initial[0], { ...initial[2], quantity: '2' }];
    const b = a.map((e, i) => ({ ...e, account: accountB, time: day - (i ? 500 : 1000) }));
    await upload([...a, ...b], undefined, 6);
    assert.equal((await read()).file.events.length, 4);
    async function eraseB() {
      const picker = page.locator('select').filter({ has: page.locator('option').filter({ hasText: accountB }) });
      await picker.selectOption({ label: 'JSON · ' + accountB });
      page.once('dialog', dialog => dialog.accept());
      await page.getByRole('button', { name: 'Delete this account’s history' }).click();
      await pauseUntil(async () => !(await read()).file.events.some(e => e.account === accountB), 10000, 'account B erasure');
    }
    // Reproduce pre-fix global indexes and a survivor whose ledgerVersion the
    // old deletion path lost. Its original, nonzero history is still in IDB.
    await page.evaluate(async account => {
      const db = await (await import('./storage.js')).database();
      await new Promise((resolve, reject) => {
        const tx = db.transaction(['journalRows', 'journalVersions'], 'readwrite');
        for (const name of ['journalRows', 'journalVersions']) {
          const req = tx.objectStore(name).openCursor();
          req.onsuccess = () => {
            const cursor = req.result;
            if (!cursor) return;
            const key = name === 'journalRows' ? cursor.key : cursor.key[0];
            if (key[2] === account) {
              const row = cursor.value;
              delete row.scopeOrdinal;
              if (name === 'journalRows') delete row.ledgerVersion;
              cursor.update(row);
            }
            cursor.continue();
          };
        }
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    }, scope.account);
    await eraseB();
    await upload(b, undefined, 7);
    await eraseB();
    const surviving = await read();
    assert.deepEqual(surviving.versions.map(r => [r.version, r.action]), [[6, 'add'], [6, 'add']]);
    await upload([...a, fee], undefined, 8);
    const revised = await read();
    const aOrder = async version => page.evaluate(async ([target, atVersion]) =>
      (await (await import('./journal-versions.js')).journalRevisions({ ...target, atVersion, current: true }))
        .map(r => r.value.id), [scope, version]);
    assert.deepEqual(await aOrder(6), a.map(e => e.id));
    assert.deepEqual(await aOrder(8), revised.file.events.filter(e => e.account === scope.account).map(e => e.id));
    assert.equal(revised.versions.find(r => r.action === 'reorder').previousVersion, 6);

    // A fully exhausted response can omit a whole, balanced lifecycle. Keep
    // the old ledger and its checkpoint and persist the dispute across reload.
    const owner = '11111111111111111111111111111111';
    const enabled = [1, 2, 3, 4];
    await page.route('https://api.pacifica.fi/**', route => {
      const path = new URL(route.request().url()).pathname;
      const data = path.endsWith('/info') ? [{ symbol: 'SOL', instrument_type: 'perpetual' }] :
        path.endsWith('/trades/history') ? enabled.map(id => ({ account: owner, symbol: 'SOL',
          history_id: id, side: id % 2 ? 'open_long' : 'close_long', amount: '1', price: '10',
          fee: '0', created_at: day + id })) : [];
      return route.fulfill({ json: { success: true, data, has_more: false } });
    });
    await page.goto(url.replace('venue=bulk', 'venue=pacifica'));
    const input = page.getByLabel('Public Solana address');
    await input.evaluate(i => { i.closest('details').open = true; });
    await input.fill(owner);
    const request = page.getByRole('button', { name: 'Load history', exact: true });
    await request.click();
    await page.getByText('Records imported · 4').waitFor();
    const verified = await read();
    for (const count of [2, 4]) {
      enabled.splice(0, 2);
      await request.click();
      await page.getByText('Full reconciliation could not confirm ' + count + ' previously saved records.', { exact: false }).waitFor();
      assert.deepEqual((await read()).file.events, verified.file.events);
      assert.equal((await read()).file.revision, verified.file.revision);
      await page.reload();
      await input.evaluate(i => { i.closest('details').open = true; });
      await input.fill(owner);
      await page.getByText('Unconfirmed saved records: ' + count, { exact: false }).waitFor();
    }
    enabled.push(1, 2, 3, 4);
    await request.click();
    await page.getByText('Records imported · 4').waitFor();
    await page.getByText('Last recorded mismatch: 4', { exact: false }).waitFor();
    console.log('PASS revisions, scoped order across repeated erasure, withdrawals, late funding, API mismatch and recovery');
  } finally {
    server.kill();
    await browser?.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
