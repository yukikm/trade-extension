// Real IndexedDB upgrades for profiles from main and the two distinct v7 drafts.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

const receipt = { id:'receipt', venue:'bulk', execution:{basis:'order-receipts'}, account:'receipt-wallet' };
const migrated = { id:'receipt', venue:'bulk', execution:{basis:'order-receipts'}, receiptAccount:'receipt-wallet' };
const unaffected = [
  { ...receipt, id:'capture', capture:{purpose:'open'} },
  { ...receipt, id:'native-order', dataMode:'live-order' },
  { ...receipt, id:'separate-owners', receiptAccount:'different-wallet' },
  { id:'manual', account:'trading-wallet' },
];

function seed({version, plans}) {
  return new Promise((resolve,reject) => {
    const req = indexedDB.open('perp-atlas',version);
    req.onupgradeneeded = () => {
      const db = req.result;
      const records = db.createObjectStore('plans',{keyPath:'id'});
      for (const plan of plans) records.add(plan);
      const source = db.createObjectStore('journalRows');
      source.add({venue:'gmtrade',account:'receipt-wallet',id:'original'},'original');
      const meta = db.createObjectStore('journalMeta');
      meta.put(41,'revision');
      // The old application has already recomputed and recorded its own projection.
      meta.put(41,'derivedRevision');
      for (const name of ['scans','streams','pages','journalDerived']) db.createObjectStore(name);
      const history = db.createObjectStore('journalVersions');
      history.createIndex('account',['mode','venue','account']);
      history.createIndex('accountVersion',['mode','venue','account','version']);
    };
    req.onsuccess = () => { req.result.close(); resolve(); };
    req.onerror = () => reject(req.error);
  });
}

async function inspect() {
  const {database,allPlans} = await import('/storage.js');
  const db = await database();
  const tx = db.transaction(['journalMeta','journalRows']);
  const read = req => new Promise((resolve,reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  const meta = tx.objectStore('journalMeta');
  const [revision,projection,original,plans] = await Promise.all([
    read(meta.get('revision')), read(meta.get('derivedRevision')),
    read(tx.objectStore('journalRows').get('original')), allPlans(),
  ]);
  return {version:db.version, revision, projection, original, plans};
}

async function check(browser, version, previousReceipt) {
  const page = await browser.newPage();
  try {
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin !== 'http://localhost' || !/^\/(?:[\w-]+\.js)?$/.test(url.pathname)) return route.abort();
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<!doctype html><html></html>'});
      return route.fulfill({path:path.join(extension,url.pathname.slice(1)),contentType:'application/javascript'});
    });
    await page.goto('http://localhost/');
    await page.evaluate(seed,{version,plans:[previousReceipt,...unaffected]});
    const upgraded = await page.evaluate(inspect);
    assert.equal(upgraded.version,8);
    assert.equal(upgraded.revision,41);
    assert.equal(upgraded.projection,undefined);
    assert.deepEqual(upgraded.original,{venue:'gmtrade',account:'receipt-wallet',id:'original'});
    assert.deepEqual(upgraded.plans,[migrated,...unaffected].sort((a,b) => a.id.localeCompare(b.id)));

    // A subsequent open of the same v8 profile must preserve its refreshed projection.
    await page.evaluate(async () => {
      const {database} = await import('/storage.js');
      const tx = (await database()).transaction('journalMeta','readwrite');
      tx.objectStore('journalMeta').put(41,'derivedRevision');
      await new Promise((resolve,reject) => {
        tx.oncomplete = resolve;
        tx.onabort = () => reject(tx.error);
      });
    });
    await page.reload();
    assert.deepEqual(await page.evaluate(inspect),{...upgraded,projection:41});
  } finally { await page.close(); }
}

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    await check(browser,6,receipt);
    await check(browser,7,receipt); // Funding draft has no receipt-account migration.
    await check(browser,7,migrated); // Receipt draft has no new funding projections.
    console.log('PASS v6 and both v7 IndexedDB upgrades, plan ownership, journal invalidation and reopen');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
