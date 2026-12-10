// Chromium exercises the production page store across tabs and a terminated
// module service worker. This test needs only localhost and disposable storage.
const assert = require('node:assert/strict');
const http = require('node:http');
const { once } = require('node:events');
const { readFile } = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions, pauseUntil } = require('./extension-browser.cjs');

const workerSource = `
import { openHistoryScan } from './history-pages.js';
self.onmessage = event => {
  const { resume, scope } = event.data;
  const reply = message => event.ports[0].postMessage(message);
  const inspect = page => ({ next: page.next, count: 1, oldest: page.time, newest: page.time });
  event.waitUntil((async () => {
    const scan = await openHistoryScan(scope, { resume });
    const first = await scan.read('fills', null, async () => {
      if (resume) throw Error('Refetched the committed first page');
      return { id: 'first', next: 'second', time: 100 };
    }, inspect);
    if (!resume) await scan.read('fills', 'second', () => {
      reply('pending');
      return new Promise(() => {});
    }, inspect);
    else {
      const second = await scan.read('fills', 'second', async () => ({ id: 'second', next: null, time: 102 }), inspect);
      reply([first.id, second.id]);
    }
  })().catch(error => reply({ error: error.message })));
};`;

async function checkRestarts(page, devtools, origin) {
  const versions = new Map();
  devtools.on('ServiceWorker.workerVersionUpdated', event => {
    for (const version of event.versions) versions.set(version.versionId, version);
  });
  await devtools.send('ServiceWorker.enable');
  await page.evaluate(async () => {
    await navigator.serviceWorker.register('/test-worker.js', { type: 'module' });
    await navigator.serviceWorker.ready;
  });
  const scope = ['live', 'bulk', 'worker-account', '', 'account-api'];
  const send = resume => page.evaluate(async ({ scope, resume }) => {
    const ready = await navigator.serviceWorker.ready;
    return new Promise((resolve, reject) => {
      const port = new MessageChannel();
      const timer = setTimeout(() => reject(Error('Timed out waiting for history worker')), 10000);
      port.port1.onmessage = event => { clearTimeout(timer); port.port1.close(); resolve(event.data); };
      ready.active.postMessage({ scope, resume }, [port.port2]);
    });
  }, { scope, resume });
  assert.equal(await send(false), 'pending');
  const running = await pauseUntil(() => [...versions.values()].find(version => version.scriptURL === origin + '/test-worker.js' && version.runningStatus === 'running'));
  await devtools.send('ServiceWorker.stopWorker', { versionId: running.versionId });
  await pauseUntil(() => versions.get(running.versionId)?.runningStatus === 'stopped');
  const progress = () => page.evaluate(async scope => (await import('./history-pages.js')).scanProgress(scope), scope);
  const pending = await progress();
  assert.deepEqual([pending.pages, pending.count, pending.oldest, pending.newest], [1, 1, 100, 100]);
  assert.deepEqual(await send(true), ['first', 'second']);
  const resumed = await progress();
  assert.deepEqual([resumed.pages, resumed.count, resumed.oldest, resumed.newest], [2, 2, 100, 102]);
}

async function checkQuotaAndRace(page, peer, devtools, origin) {
  const scope = ['live', 'pacifica', 'race-account', '', 'account-api'];
  const initialize = (tab, resume) => tab.evaluate(async ({ scope, resume }) => {
    const { openHistoryScan } = await import('./history-pages.js');
    window.fixtureScan = await openHistoryScan(scope, { resume });
    window.inspectPage = page => ({ next: page.next, count: 1, oldest: page.time, newest: page.time });
  }, { scope, resume });
  // The browser rejects an actual IDB commit exceeding its origin quota.
  await devtools.send('Storage.overrideQuotaForOrigin', { origin, quotaSize: 1024 * 1024 });
  await initialize(page, false);
  await initialize(peer, true);
  try {
    const errorName = await page.evaluate(async () => {
      const payload = new Uint8Array(16 * 1024 * 1024);
      for (let i = 0; i < payload.length; i += 65536) crypto.getRandomValues(payload.subarray(i, i + 65536));
      try { await window.fixtureScan.read('fees', null, async () => ({ payload, time: 42, next: 'next' }), window.inspectPage); }
      catch (error) { return error.name; }
      return 'Unexpected success';
    });
    assert.equal(errorName, 'QuotaExceededError', JSON.stringify(await devtools.send('Storage.getUsageAndQuota', { origin })));
  } finally {
    await devtools.send('Storage.overrideQuotaForOrigin', { origin });
  }
  const progress = () => page.evaluate(async scope => (await import('./history-pages.js')).scanProgress(scope), scope);
  assert.equal((await progress()).pages, 0, 'A quota failure must not advance the cursor');
  await page.evaluate(() => {
    window.waiting = false;
    window.delayed = window.fixtureScan.read('fees', null, () => new Promise(resolve => {
      window.releasePage = () => resolve({ id: 'loser', next: 'wrong', time: 99 });
      window.waiting = true;
    }), window.inspectPage).then(() => 'published', error => error.message);
  });
  await page.waitForFunction(() => window.waiting);
  await peer.evaluate(() => window.fixtureScan.read('fees', null, async () => ({ id: 'winner', next: 'next', time: 42 }), window.inspectPage));
  const outcome = await page.evaluate(async () => { window.releasePage(); return window.delayed; });
  assert.match(outcome, /advanced first/);
  const saved = await progress();
  assert.deepEqual([saved.pages, saved.count, saved.oldest, saved.newest], [1, 1, 42, 42]);
  await initialize(page, true);
  const winner = await page.evaluate(() => window.fixtureScan.read('fees', null, () => { throw Error('Missed committed page'); }, window.inspectPage));
  assert.deepEqual(winner, { id: 'winner', next: 'next', time: 42 });
  await page.evaluate(() => window.fixtureScan.read('fees', 'next', async () => ({ id: 'end', next: null, time: 43 }), window.inspectPage));
  assert.equal((await progress()).pages, 2);

  // The older tab already checked its generation before the other tab starts.
  // The journal transaction itself must still reject the superseded result.
  await page.evaluate(() => window.fixtureScan.assertCurrent());
  await initialize(peer, false);
  const stale = await page.evaluate(async () => {
    const { saveJournal, readJournal } = await import('./journal-db.js');
    try {
      await saveJournal({ events: [], revision: 'obsolete' }, { scan: window.fixtureScan });
      return 'published';
    } catch {
      return await readJournal();
    }
  });
  assert.equal(stale, null);
  await peer.evaluate(async () => {
    const { saveJournal } = await import('./journal-db.js');
    await saveJournal({ events: [], revision: 'winner' }, { scan: window.fixtureScan });
  });
  const activeRevision = await page.evaluate(async () => (await (await import('./journal-db.js')).readJournal()).revision);
  assert.equal(activeRevision, 'winner');
}

async function run() {
  const server = http.createServer(async (req, res) => {
    if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<!doctype html><html lang="en"></html>');
    if (req.url === '/test-worker.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(workerSource);
    if (['/history-pages.js', '/i18n.js', '/i18n-core.js', '/storage.js', '/journal-db.js'].includes(req.url)) {
      const body = await readFile(path.join(__dirname, '../extension', req.url.slice(1)));
      return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(body);
    }
    res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  let context;
  try {
    context = await chromium.launchPersistentContext('', launchOptions(false, true, 'en-US'));
    const page = await context.newPage(), peer = await context.newPage();
    await Promise.all([page.goto(origin), peer.goto(origin)]);
    const devtools = await context.newCDPSession(page);
    await checkQuotaAndRace(page, peer, devtools, origin);
    await checkRestarts(page, devtools, origin);
    console.log('PASS service worker termination mid-page and restart, actual IndexedDB quota rollback and conflicting same-cursor tab writes');
  } finally {
    await context?.close();
    server.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
