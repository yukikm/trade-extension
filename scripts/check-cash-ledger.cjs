// Real dashboard file input, IndexedDB projection and receipt tables, all local.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { spawn } = require('node:child_process');
const { chromium } = require('playwright');
const { launchOptions, pauseUntil } = require('./extension-browser.cjs');

(async () => {
  const server = spawn(process.execPath, [require.resolve('./demo.js')], {
    env: { ...process.env, PORT: '0' }, stdio: ['ignore','pipe','inherit'],
  });
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const url = new URL('/dashboard.html?venue=bulk&symbol=SOL#journal', String(line).trim().split(' ').at(-1));
    browser = await chromium.launch(launchOptions(false, true, 'en-US'));
    const page = await browser.newPage({ locale: 'en-US' });
    await page.route(/^https:/, route => route.abort());
    await page.goto(url.href);
    const scope = { venue: 'bulk', account: 'cash-fixture', symbol: 'SOL' };
    const d = Date.UTC(2026, 11, 1), next = d + 86400000;
    const fill = (id, time, side, quantity, price) => ({ ...scope, id, time, side, quantity, price, fee: '0', type: 'fill' });
    const events = [fill('open', d, 'buy', '2', '100'), fill('trim', d + 10, 'sell', '1', '97'),
      { ...scope, id: 'fund', time: next + 100, type: 'funding', amount: '2', cash: { currency: 'USDC', decimals: 6,
        conversion: { kind: 'fixed', rate: '1', source: 'Synthetic USDC parity' } } },
      fill('close', next + 200, 'sell', '1', '110')];
    const upload = async events => page.getByLabel('Normalized history JSON').setInputFiles({
      name: 'cash.json', mimeType:'application/json', buffer: Buffer.from(JSON.stringify({ version:1, startsFlat:true, events })),
    });
    const read = () => page.evaluate(async s => {
      const { readDerivedRows } = await import('./derived-history.js');
      return (await readDerivedRows(s))?.scopes ?? [];
    }, { venue:scope.venue, account:scope.account });
    await upload(events);
    await pauseUntil(async () => (await read())[0]?.positions.closed[0]?.netExact === '5');
    let scopes = await read();
    assert.deepEqual(scopes[0].days.map(d => d.amount), ['-3','8']);
    await page.getByText('History revisions and daily P&L', { exact:true }).click();
    await page.getByText('Realized cash across account markets').waitFor();
    await page.getByRole('row').filter({ hasText:'2026-12-02' }).filter({ has:page.getByRole('cell',{name:'8',exact:true}) }).waitFor();
    await page.getByText(/Fixed-rate assumption.*Synthetic USDC parity/).waitFor();
    await page.reload();
    const first = (await read())[0].postings.length;
    await upload(events);
    await pauseUntil(async () => (await read())[0]?.postings.length === first);
    await upload([...events, { ...scope, type:'borrow', id:'missing-FX', time:next + 110, amount:'0.05',
      cash:{ currency:'SOL', decimals:9 } }]);
    await pauseUntil(async () => (await read())[0]?.postings.some(r => r.sourceId === 'missing-FX'));
    scopes = await read();
    assert.equal(scopes[0].positions.closed[0].netExact, null);
    assert.deepEqual(scopes[0].days.map(d => d.amount), ['-3',null]);
    await page.getByText('History revisions and daily P&L',{ exact:true }).click();
    await page.getByText(/Borrowing · -0.05 SOL/).waitFor();
    const previous = await page.evaluate(async () => {
      const db = await (await import('./storage.js')).database();
      const names = ['journalMeta','journalRows','journalVersions'];
      const tx = db.transaction(names);
      return Object.fromEntries(await Promise.all(names.map(async name => {
        const store = tx.objectStore(name);
        const read = req => new Promise((resolve,reject) => {
          req.onsuccess = () => resolve(req.result); req.onerror = () => reject(req.error);
        });
        const [keys, values] = await Promise.all([read(store.getAllKeys()), read(store.getAll())]);
        return [name, keys.map((key,i) => [key,values[i]])];
      })));
    });
    const legacy = await browser.newContext({ locale:'en-US' }), migrated = await legacy.newPage();
    await migrated.route('**/seed-v4', route => route.fulfill({ contentType:'text/html', body:'<title>Migration fixture</title>' }));
    await migrated.goto(new URL('/seed-v4',url).href);
    await migrated.evaluate(previous => new Promise((resolve,reject) => {
      const req = indexedDB.open('perp-atlas',4);
      req.onupgradeneeded = () => {
        const db = req.result;
        db.createObjectStore('plans', { keyPath:'id' });
        for (const name of ['journalRows','journalMeta','journalDerived','scans','streams','pages']) db.createObjectStore(name);
        const versions = db.createObjectStore('journalVersions');
        versions.createIndex('account', ['mode','venue','account']);
        versions.createIndex('accountVersion', ['mode','venue','account','version']);
      };
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result, tx = db.transaction([...Object.keys(previous),'journalDerived'], 'readwrite');
        for (const [name, rows] of Object.entries(previous)) for (const [key,value] of rows) tx.objectStore(name).put(value,key);
        // v4 had a matching publication revision but no posting records.
        tx.oncomplete = () => { db.close(); resolve(); }; tx.onabort = () => reject(tx.error);
      };
    }), previous);
    await migrated.route(/^https:/, route => route.abort());
    await migrated.goto(url.href);
    await migrated.getByText('Import from file', { exact:true }).waitFor();
    assert.equal(await migrated.getByLabel('Normalized history JSON').isVisible(), false);
    await pauseUntil(() => migrated.evaluate(async scope => {
      const { readDerivedRows } = await import('./derived-history.js');
      const result = await readDerivedRows(scope);
      return result?.scopes[0]?.postings.some(r => r.sourceId === 'missing-FX');
    }, { venue:scope.venue, account:scope.account }));
    const other = await legacy.newPage();
    await other.route('**/seed-v4', route => route.fulfill({ contentType:'text/html', body:'<title>Concurrent import</title>' }));
    await other.goto(new URL('/seed-v4',url).href);
    const baseline = await migrated.evaluate(async () => (await import('./journal-db.js')).readJournal());
    async function race(tab, funding) {
      return tab.evaluate(async ({ baseline, funding }) => {
        const { saveJournal } = await import('./journal-db.js');
        const next = { ...baseline, revision:crypto.randomUUID(), events:baseline.events
          .filter(e => e.id !== 'missing-FX').map(e => e.id === 'fund' ? { ...e, amount:funding } : e) };
        try { await saveJournal(next,{ expected:baseline.revision }); return { ok:true, revision:next.revision, funding }; }
        catch { return { ok:false }; }
      }, { baseline, funding });
    }
    const updates = await Promise.all([race(migrated,'3'),race(other,'4')]);
    assert.equal(updates.filter(r => r.ok).length, 1);
    const winner = updates.find(r => r.ok);
    const projection = await migrated.evaluate(async s => (await import('./derived-history.js')).readDerivedRows(s),
      { venue:scope.venue, account:scope.account, revision:winner.revision });
    assert.equal(projection.scopes[0].days.at(-1).amount, String(10-Number(winner.funding)));
    assert.equal(projection.scopes[0].postings.find(r => r.sourceId === 'fund').originalAmount, '-' + winner.funding);
    await legacy.close();
    const fx = { currency: 'ETH', decimals: 18 };
    await upload([fill('fx-open', d, 'buy', '1', '100'), { ...fill('fx-close', next, 'sell', '1', '102'), fee: '1', cash: fx }]);
    await pauseUntil(async () => (await read())[0]?.positions.closed[0]?.feesExact === null);
    await page.getByRole('row').filter({ hasText: 'SOL' }).getByRole('button', { expanded: false }).first().click();
    await page.getByText(/Price P&L.*Fees —/).waitFor();
    await page.getByText(/^Trading fee · -1 ETH · Unknown · fee · USD conversion unavailable · Unverified$/).waitFor();
    // The receipt as a whole can have 18 USD decimal places even when
    // neither side of a long-to-short reversal fits in that precision.
    async function importReversal(rate) {
      const cash = { currency: 'USDC', decimals: 6 };
      if (rate != null) cash.conversion = { kind: 'fixed', rate, source: 'Reversal conversion fixture' };
      const reverse = { ...fill('reverse-fee', d + 10, 'sell', '2', '100'), fee: '0.2', cash };
      await upload([fill('before-reversal', d, 'buy', '1', '100'), reverse,
        fill('after-reversal', d + 20, 'buy', '1', '100')]);
      return pauseUntil(async () => {
        const [group] = await read();
        const fees = group?.postings.filter(r => r.sourceId === reverse.id && r.kind === 'tradeFee');
        if (!fees?.length || fees[0].conversion.rate !== rate) return;
        assert.equal(group.positions.closed.length, 2);
        return { fees, positions: group.positions.closed, day: group.days[0] };
      }, 10000, 'reversal fee imported at rate ' + rate);
    }
    const precise = await importReversal('1.000000000000000005');
    assert.deepEqual(precise.fees.map(r => [r.originalAmount, r.usdAmount, r.positionId, r.part]),
      [['-0.2', '-0.200000000000000001', null, null]]);
    assert.deepEqual([precise.day.amount, precise.day.complete], ['-0.200000000000000001', true]);
    assert.ok(precise.positions.every(p => p.netExact === null && p.cashHold === 'allocation-precision'));
    await page.getByText('History revisions and daily P&L', { exact: true }).click();
    const receipt = page.getByRole('row').filter({ hasText: 'reverse-fee / fee' })
      .filter({ hasText: 'Account only' });
    await receipt.getByRole('cell', { name: '-0.200000000000000001', exact: true }).waitFor();

    const unknown = await importReversal(null);
    assert.ok(unknown.fees.every(r => r.usdAmount === null && r.currency === 'USDC'));
    assert.deepEqual(unknown.fees.map(r => [r.part, r.originalAmount]).sort(), [['close', '-0.1'], ['open', '-0.1']]);
    assert.deepEqual([unknown.day.amount, unknown.day.complete], [null, false]);
    assert.ok(unknown.positions.every(p => p.netExact === null && p.cashHold === 'unconverted'));

    const parity = await importReversal('1');
    const parts = parity.fees.map(r => [r.part, r.originalAmount, r.usdAmount]).sort();
    assert.deepEqual(parts, [['close', '-0.1', '-0.1'], ['open', '-0.1', '-0.1']]);
    assert.deepEqual(parity.fees.map(r => r.positionId).sort(), parity.positions.map(p => p.id).sort());
    assert.deepEqual([parity.day.amount, parity.day.complete], ['-0.2', true]);
    assert.ok(parity.positions.every(p => p.netExact === '-0.1'));
    console.log('PASS dashboard import, dated account receipts −3/+8, lifecycle +5, FX evidence, reimport unresolved original token display, v4 migration and reversal fee allocation');
  } finally { server.kill(); await browser?.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
