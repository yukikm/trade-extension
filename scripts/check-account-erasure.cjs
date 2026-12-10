// Exercise the real deletion form, IndexedDB and worker restart in a disposable
// Chromium profile; the hosted fixture substitutes only Chrome's storage areas.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions, pauseUntil } = require('./extension-browser.cjs');
const { replaceJournal, readJournal } = require('./history-fixture.cjs');

const a = '11111111111111111111111111111112', b = '11111111111111111111111111111113';
const scope = { venue: 'bulk', account: a };
const stage = ['live', 'bulk', a, '', 'account-api'];
const worker = "import { accountGeneration } from './storage.js'; self.onmessage = e => e.waitUntil(accountGeneration(e.data).then(g => e.ports[0].postMessage(g)));";

async function main() {
  const server = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!/^[a-z0-9-]+\.(html|css|js)$/.test(name)) return res.writeHead(404).end();
    try {
      const data = name === 'fixture.html' ? '<!doctype html><title>Test</title>' : name === 'restart-worker.js' ? worker : await readFile(path.join(__dirname, '../extension', name));
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[path.extname(name)];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control':'no-store' }).end(data);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await chromium.launch(launchOptions(false));
  try {
    const context = await browser.newContext({ locale: 'en-US' });
    await context.route(/https:\/\//, route => route.abort());
    await context.addInitScript(() => {
      const area = (name) => {
        const read = () => JSON.parse(localStorage.getItem('test-' + name) || '{}');
        const write = data => localStorage.setItem('test-' + name, JSON.stringify(data));
        return { async get(key) { const data = read(); return key == null ? data :
          Object.fromEntries([key].flat().filter(k => Object.hasOwn(data, k)).map(k => [k, data[k]])); },
          async getKeys() { return Object.keys(read()); },
          async set(items) { write({...read(), ...items}); },
          async remove(keys) { if (window.failClean && name === 'session') { window.failClean = false; throw Error('simulated storage interruption'); }
            const data = read(); for (const k of [keys].flat()) delete data[k]; write(data); } };
      };
      window.chrome ??= {};
      chrome.storage = { local:area('local'), session:area('session'), onChanged:{ addListener() {}, removeListener() {} } };
    });
    const peer = await context.newPage();
    await peer.goto(origin + '/fixture.html');
    const fill = (account, id) => ({ venue:'bulk', account, id, type:'fill', symbol:'SOL', time:1740000000000,
      side:'buy', quantity:'1', price:'100', fee:'0' });
    const current = [fill(a, 'fill-A'), fill(b, 'fill-B')];
    const withdrawn = { ...fill(a, 'cancelled-A'), time:1739900000000 };
    await replaceJournal(peer, { version:1, startsFlat:true, events:[withdrawn, ...current] });
    await replaceJournal(peer, { version:1, startsFlat:true, events:current });
    await peer.evaluate(async ({a,b,stage}) => {
      const { addPlan } = await import('./storage.js');
      const { renderAccount } = await import('./account.js');
      const { listenForAccountErasure } = await import('./account-erasure.js');
      listenForAccountErasure();
      for (const [id, account] of [['lookup-a', a], ['lookup-b', b]]) {
        const box = document.createElement('section');
        box.id = id;
        document.body.append(box);
        renderAccount(box, { venue:'bulk' });
        box.querySelector('input').value = account;
      }
      const { openHistoryScan } = await import('./history-pages.js');
      for (const [id, account, mode] of [['a',a,'live'],['b',b,'live'],['demo',a,'demo']])
        await addPlan({id,account,venue:'bulk',mode,time:1740000000000,symbol:'SOL'});
      await addPlan({id:'ref-A',referenceAccount:a,venue:'bulk',mode:'live',symbol:'SOL',time:1740000000000});
      const guard = account => 'perp-atlas/guard-settings/' + JSON.stringify(['bulk', account, 0, 0]);
      for (const account of [a,b]) {
        const record = { venue:'bulk',config:{account,pdaIndex:0,subaccount:0} };
        const intervention = 'perp-atlas/interventions/bulk/' + account;
        await chrome.storage.local.set({[guard(account)]:record,[intervention]:{venue:'bulk',account,records:[{at:1740000000000}]}});
        await chrome.storage.session.set({[intervention]:'token-'+account});
      }
      const scan = await openHistoryScan(stage);
      window.delayedPage = scan.read('fills', null, () => new Promise(resolve => { window.deliver = resolve; }),
        row => ({next:null,count:1,oldest:row.time,newest:row.time})).then(() => true, () => false);
      await navigator.serviceWorker.register('/restart-worker.js', {type:'module'});
      await navigator.serviceWorker.ready;
    }, {a,b,stage});
    await peer.waitForFunction(() => !!window.deliver);
    const devtools = await context.newCDPSession(peer), versions = new Map();
    devtools.on('ServiceWorker.workerVersionUpdated', event => {
      for (const v of event.versions) versions.set(v.versionId, v);
    });
    await devtools.send('ServiceWorker.enable');
    const inWorker = () => peer.evaluate(async scope => {
      const reg = await navigator.serviceWorker.ready, channel = new MessageChannel();
      return new Promise(resolve => {
        channel.port1.onmessage = e => { channel.port1.close(); resolve(e.data); };
        reg.active.postMessage(scope, [channel.port2]);
      });
    }, scope);
    assert.equal(await inWorker(), null);
    const page = await context.newPage();
    await page.goto(origin + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const ui = page.locator('#account-erasure');
    await ui.locator('summary').click();
    await ui.locator('input').first().fill(a);
    const preview = ui.getByRole('button', { name:'Review data to delete' }), remove = ui.getByRole('button', { name:'Delete this account’s data' });
    await preview.click();
    for (const label of ['History rows · 1','History versions · 3','Plans or plan aggregates · 2','Guard settings · 1','Pause records · 1'])
      await ui.getByText(label, {exact:true}).waitFor();
    await ui.getByRole('button', {name:'Cancel'}).click();
    assert.equal((await readJournal(peer)).events.length, 2);
    await preview.click();
    await page.evaluate(() => { window.failClean = true; });
    await remove.click();
    await ui.getByText(/Deletion did not complete/).waitFor();
    assert.equal(await peer.evaluate(async scope => {
      try { await (await import('./account-erasure.js')).readAccountFence(scope); return false; } catch { return true; }
    },scope), true);
    await preview.click();
    await ui.getByText(/Deletion is incomplete/).waitFor();
    await remove.click();
    await ui.getByText('Account data deleted.', {exact:true}).waitFor();
    assert.equal(await peer.locator('#lookup-a input').first().inputValue(), '');
    assert.equal(await peer.locator('#lookup-b input').first().inputValue(), b);
    const survivors = await peer.evaluate(async ({a,b,scope,stage}) => {
      const { addPlan, allPlans, accountGeneration } = await import('./storage.js');
      const { openHistoryScan } = await import('./history-pages.js');
      const generation = await accountGeneration(scope);
      await openHistoryScan(stage);
      const generations = { [JSON.stringify(['bulk',a])]:generation };
      await addPlan({id:'new-A',venue:'bulk',mode:'live',account:a},generations);
      window.deliver({id:'old-A',time:1740000000000});
      const oldStored = await window.delayedPage;
      let stalePlan = true;
      try { await addPlan({id:'late-A',venue:'bulk',mode:'live',account:a}); }
      catch { stalePlan = false; }
      const storage = await chrome.storage.local.get(null), session = await chrome.storage.session.get(null);
      const { journalRevisions } = await import('./journal-versions.js');
      const { readDerivedRows } = await import('./derived-history.js');
      const { loadStoredHistory } = await import('./review-history.js');
      const groups = Object.values((await loadStoredHistory()).ledgerGroups);
      const versionsA = await journalRevisions(scope);
      const versionsB = await journalRevisions({ ...scope, account:b });
      const derivedA = await readDerivedRows(scope);
      return { versionsA:versionsA.length, versionsB:versionsB.length, derivedA:derivedA.scopes.length,
        groupAccounts:groups.map(g => g.account), generation, ids:(await allPlans()).map(p => p.id).sort(), oldStored, stalePlan,
        aSettings:Object.keys(storage).filter(k => k.includes(a)).length, bSettings:Object.keys(storage).filter(k => k.includes(b)).length,
        tokens:Object.keys(session) };
    }, {a,b,scope,stage});
    assert.deepEqual([survivors.versionsA,survivors.versionsB,survivors.derivedA,survivors.groupAccounts],[0,1,0,[b]]);
    assert.deepEqual(survivors.ids,['b','demo','new-A']);
    assert.deepEqual([survivors.oldStored,survivors.stalePlan,survivors.aSettings,survivors.bSettings],[false,false,0,2]);
    assert.deepEqual(survivors.tokens,['perp-atlas/interventions/bulk/' + b]);
    assert.deepEqual((await readJournal(peer)).events.map(e=>e.account),[b]);
    const v = await pauseUntil(() => [...versions.values()].find(v => v.scriptURL.endsWith('/restart-worker.js') && v.runningStatus === 'running'));
    await devtools.send('ServiceWorker.stopWorker',{versionId:v.versionId});
    await pauseUntil(() => versions.get(v.versionId)?.runningStatus === 'stopped');
    assert.equal(await inWorker(),survivors.generation);
    console.log('PASS preview, cancellation, interrupted cleanup and retry, concurrent page, re-registration, worker restart, unaffected account and demo');
  } finally { await browser.close(); server.close(); }
}
main().catch(e => {console.error(e); process.exitCode=1;});
