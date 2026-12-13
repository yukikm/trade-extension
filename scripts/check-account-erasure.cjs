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
const { program, tx, encode, indexedEvents } = require('./gmtrade-rpc-fixture.cjs');

const extension = path.resolve(process.env.PERP_ERASURE_EXTENSION || path.join(__dirname,'../extension'));
const locale = process.env.PERP_ERASURE_LOCALE || 'en';
if (!['ja','en'].includes(locale)) throw Error('Unsupported test locale');
const t = (ja,en) => locale === 'ja' ? ja : en;

const a = '11111111111111111111111111111112', b = '11111111111111111111111111111113';
const scope = { venue: 'bulk', account: a };
const stage = ['live', 'bulk', a, '', 'account-api'];


async function checkGmtradeScope(context, origin) {
  const [lookup, erase, uploader] = await Promise.all([context.newPage(), context.newPage(), context.newPage()]);
  const url = origin + '/dashboard.html?venue=gmtrade&symbol=SOL#journal';
  await Promise.all([lookup.goto(url), erase.goto(url), uploader.goto(url)]);
  const ownerA = encode(Buffer.alloc(32, 3));
  await erase.evaluate(async account => {
    await (await import('./storage.js')).addPlan({ id:'gmtrade-A', venue:'gmtrade', account, mode:'live' });
  }, ownerA);
  await lookup.evaluate(({ program, initial, updated }) => {
    const real = window.fetch;
    let reads = 0;
    window.fetch = async (url, init) => {
      if (!String(url).startsWith('https://gmx-solana-sqd.squids.live/')) return real(url, init);
      if (JSON.parse(init.body).variables.owner !== program) throw Error('Wrong GMTrade owner');
      if (++reads === 2) await new Promise(resolve => { window.releaseNewCloses = resolve; });
      return Response.json({ data:{ tradeEvents:[...(reads === 1 ? initial : updated)].reverse() } });
    };
  }, { program, initial:indexedEvents(2), updated:indexedEvents(4) });
  await uploader.evaluate(() => {
    const read = File.prototype.text;
    File.prototype.text = async function() {
      await new Promise(resolve => { window.releaseRaw = resolve; });
      return read.call(this);
    };
  });
  const body = lookup.locator('#review-body'), save = body.locator('[data-native-import="gmtrade"]');
  await body.locator('.gmtrade-history > summary').click();
  await body.getByLabel(t('公開口座アドレス','Public account address'), {exact:true}).fill(program);
  await body.getByRole('button', {name:t('履歴を照会','Load history'), exact:true}).click();
  await save.click();
  const changes = body.getByRole('button', {name:t('新しい決済を照会','Load newer closes'), exact:true});
  await changes.click();
  await lookup.waitForFunction(() => !!window.releaseNewCloses);
  const before = await readJournal(lookup);
  assert.equal(before.nativePositions.filter(p => p.account === program).length, 1);
  await uploader.locator('.gmtrade-history > summary').click();
  await uploader.locator('.gmtrade-history .review-file-source > summary').click();
  await uploader.getByLabel(t('取引JSONを読み込む','Import transaction JSON')).setInputFiles({ name:'old.json', mimeType:'application/json',
    buffer:Buffer.from(JSON.stringify([tx(1,0,1,100),tx(2,1,0,101)])) });
  await uploader.waitForFunction(() => !!window.releaseRaw);
  const ui = erase.locator('#account-erasure');
  await ui.locator('summary').click();
  await ui.locator('input').first().fill(ownerA);
  await ui.getByRole('button', {name:t('削除対象を確認','Review data to delete')}).click();
  await ui.getByText(t('計画・計画内集計 · 1','Plans or plan aggregates · 1'), {exact:true}).waitFor();
  await ui.getByRole('button', {name:t('この口座のデータを削除','Delete this account’s data')}).click();
  await ui.getByText(t('口座データを削除しました。','Account data deleted.'), {exact:true}).waitFor();
  assert.notEqual((await readJournal(lookup)).revision,before.revision);
  await lookup.evaluate(() => window.releaseNewCloses());
  await uploader.evaluate(() => window.releaseRaw());
  await uploader.getByText(t(/口座.*データが変更/,/Account data changed/)).waitFor();
  assert.equal(await uploader.locator('[data-native-import="gmtrade"]').isVisible(), false);
  await body.getByText(t(/前回の決済以降に完了した建玉のみ/,/Only positions closed since the last saved close/)).waitFor();
  await save.click();
  await body.getByText(t(/決済済み建玉を1件取り込みました/,/Imported 1 closed position/)).waitFor();
  assert.equal((await readJournal(lookup)).nativePositions.filter(p => p.account === program).length, 2);
  await Promise.all([lookup.close(), erase.close(), uploader.close()]);
}

async function checkGmtradePermission(context, origin) {
  const url = origin + '/dashboard.html?venue=gmtrade&symbol=SOL#journal';
  const erase = await context.newPage();
  await erase.goto(url);
  const ownerA = encode(Buffer.alloc(32, 21));
  await erase.evaluate(async account => {
    await (await import('./storage.js')).addPlan({id:'rpc-permission-A',venue:'gmtrade',account,mode:'live'});
  }, ownerA);
  // Neither position has appeared in the journal. Their pending permission
  // requests deliberately outlive A's deletion in the other tab.
  async function pendingPosition(ownerByte, positionByte) {
    const page = await context.newPage();
    await page.goto(url);
    const account = encode(Buffer.alloc(32, ownerByte)), address = encode(Buffer.alloc(32, positionByte));
    const ids = { ownerByte, positionByte };
    const transactions = [tx(2,1,0,101,0n,ids), tx(1,0,1,100,0n,ids)];
    await page.evaluate(() => {
      chrome.permissions = { request: () => new Promise(resolve => { window.allowRpc = resolve; }) };
    });
    await page.route('https://api.mainnet-beta.solana.com/', route => {
      const { method, params } = route.request().postDataJSON();
      if (method === 'getSignaturesForAddress') {
        assert.equal(params[0], address);
        return route.fulfill({json:{ jsonrpc: '2.0', id: 1, result:transactions.map(t => ({signature:t.transaction.signatures[0],err:null,slot:t.slot}))}});
      }
      assert.equal(method, 'getTransaction');
      return route.fulfill({json:{ jsonrpc: '2.0', id: 1, result:transactions.find(t => t.transaction.signatures[0] === params[0])}});
    });
    const box = page.locator('#review-body');
    await box.locator('.gmtrade-history > summary').click();
    await box.locator('select').filter({has:page.locator('option[value=position]')}).selectOption('position');
    await box.getByLabel(t('建玉アドレス','Position address'), {exact:true}).fill(address);
    await box.getByRole('button', {name:t('履歴を照会','Load history'),exact:true}).click();
    await page.waitForFunction(() => typeof window.allowRpc === 'function');
    return { page, address, account, save:box.locator('[data-native-import="gmtrade"]') };
  }
  const [rpcA, rpcB] = await Promise.all([pendingPosition(21, 30), pendingPosition(7, 31)]);
  assert.equal((await readJournal(erase)).nativePositions.filter(p => [rpcA.address,rpcB.address].includes(p.position)).length, 0);
  const ui = erase.locator('#account-erasure');
  await ui.locator('summary').click();
  await ui.locator('input').first().fill(ownerA);
  await ui.getByRole('button', {name:t('削除対象を確認','Review data to delete')}).click();
  await ui.getByText(t('計画・計画内集計 · 1','Plans or plan aggregates · 1'), {exact:true}).waitFor();
  await ui.getByRole('button', {name:t('この口座のデータを削除','Delete this account’s data')}).click();
  await ui.getByText(t('口座データを削除しました。','Account data deleted.'), {exact:true}).waitFor();
  await Promise.all([rpcA.page,rpcB.page].map(page => page.evaluate(() => window.allowRpc(true))));
  await rpcA.page.getByText(t(/口座.*データが変更/,/Account data changed/)).waitFor();
  assert.equal(await rpcA.save.isVisible(), false);
  assert.equal(await rpcA.page.getByLabel(t('建玉アドレス','Position address'), {exact:true}).inputValue(), '');
  assert.equal(await rpcA.page.getByText(t(/照会 2取引/,/Checked 2 transactions/)).count(), 0);
  const leaked = await rpcA.page.evaluate(async address => {
    const db = await (await import('./storage.js')).database();
    const scope = ['live','gmtrade',address,'','rpc-position'];
    const range = IDBKeyRange.bound([scope],[scope,[]]);
    const tx = db.transaction(['scans','streams','pages']);
    const counts = ['scans','streams','pages'].map(store => tx.objectStore(store).count(store === 'scans' ? scope : range));
    return new Promise(resolve => { tx.oncomplete = () => resolve(counts.map(c => c.result)); });
  }, rpcA.address);
  assert.deepEqual(leaked,[0,0,0]);
  await rpcB.save.click();
  await rpcB.page.getByText(t(/決済済み建玉を1件取り込みました/,/Imported 1 closed position/)).waitFor();
  const afterRpc = (await readJournal(erase)).nativePositions;
  assert.equal(afterRpc.filter(p => p.account === ownerA).length, 0);
  assert.equal(afterRpc.filter(p => p.account === rpcB.account && p.position === rpcB.address).length, 1);
  await Promise.all([rpcA.page.close(),rpcB.page.close()]);
  await erase.close();
}

async function checkPhoenixClocks(context, origin) {
  const page = await context.newPage();
  await page.goto(origin + '/dashboard.html?venue=phoenix&symbol=SOL#journal');
  const keys = await page.evaluate(async ({a,b}) => {
    const { createGuardService } = await import('./guard-evidence.js');
    const { phoenixClockKey } = await import('./phoenix-guard-clock.js');
    const { accountWrite, readAccountFence } = await import('./account-erasure.js');
    let slot = 100;
    const makeGuard = () => createGuardService({
      session:chrome.storage.session,
      readHistory:async () => ({closes:[],closesComplete:true}),
      readPosition:async (_venue,_account,_fetch,pda) => ({slot:slot+pda,slotIndex:0,position:'2',orderLot:{step:'1'}}),
      withPhoenixWrite:(account, generation, write) => accountWrite({venue:'phoenix',account},generation,write),
    });
    const read = (account,pdaIndex=0,symbol='SOL') => makeGuard()('phoenix',{account,pdaIndex,symbol,timeZone:'UTC',lossThreshold:'1',cooldownMs:60000});
    // Two service instances updating separate PDAs of A must not lose either entry.
    await Promise.all([read(a),read(a,1),read(b)]);
    window.pollPhoenix = ({pda=0,symbol='SOL',advance=false}) => {
      if (advance) slot++;
      return read(a,pda,symbol);
    };
    window.writeOldPhoenixClock = async () => { try { await read(a); return true; } catch { return false; } };
    window.readNewPhoenixGeneration = () => readAccountFence({venue:'phoenix',account:a});
    return Promise.all([phoenixClockKey(a),phoenixClockKey(b)]);
  }, {a,b});
  const clocks = () => page.evaluate(keys => chrome.storage.session.get(keys), keys);
  const before = await clocks();
  assert.deepEqual(Object.keys(before[keys[0]]).sort(),['0','1']);
  assert.ok(!JSON.stringify(before).includes(a));
  const ui = page.locator('#account-erasure');
  await ui.locator('summary').click();
  await ui.locator('input').first().fill(a);
  const review = async () => {
    await ui.getByRole('button',{name:t('削除対象を確認','Review data to delete')}).click();
    await ui.getByText(t('一時データ · 1','Cached records · 1'),{exact:true}).waitFor();
  };
  const remove = ui.getByRole('button',{name:t('この口座のデータを削除','Delete this account’s data')});
  // The outer storage key count stays at one in every case. A new PDA or
  // replacement market is a new deletion scope and must retain the old data.
  for (const change of [{pda:2}, {symbol:'BTC',advance:true}]) {
    await review();
    await page.evaluate(change => window.pollPhoenix(change), change);
    await remove.click();
    await ui.getByText(t(/削除は完了していません/,/Deletion did not complete/)).waitFor();
    assert.ok((await clocks())[keys[0]]);
  }
  await review();
  const reviewed = (await clocks())[keys[0]]['0'];
  await page.evaluate(() => window.pollPhoenix({symbol:'BTC',advance:true}));
  const refreshed = (await clocks())[keys[0]]['0'];
  assert.ok(refreshed.slot > reviewed.slot);
  assert.deepEqual(Object.keys(refreshed.legs),Object.keys(reviewed.legs));
  await remove.click();
  await ui.getByText(t('口座データを削除しました。','Account data deleted.'),{exact:true}).waitFor();
  assert.deepEqual(await clocks(),{[keys[1]]:before[keys[1]]});
  assert.ok(await page.evaluate(() => window.readNewPhoenixGeneration()));
  assert.equal(await page.evaluate(() => window.writeOldPhoenixClock()),false);
  assert.deepEqual(await clocks(),{[keys[1]]:before[keys[1]]});
  await page.close();
}

async function main() {
  const server = http.createServer(async (req, res) => {
    const name = new URL(req.url, 'http://localhost').pathname.slice(1);
    if (!/^[a-z0-9-]+\.(html|css|js)$/.test(name)) return res.writeHead(404).end();
    try {
      const data = name === 'fixture.html' ? '<!doctype html><title>Test</title>' : name === 'restart-worker.js' ? await readFile(path.join(__dirname,'erasure-worker-fixture.mjs')) : name === 'worker-chrome.js' ? await readFile(path.join(__dirname,'erasure-worker-chrome.mjs')) : await readFile(path.join(extension, name));
      const type = { '.js': 'text/javascript', '.html': 'text/html', '.css': 'text/css' }[path.extname(name)];
      res.writeHead(200, { 'Content-Type': type, 'Cache-Control':'no-store' }).end(data);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const options = launchOptions(false,true,locale);
  options.args.push('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
  const browser = await chromium.launch(options);
  try {
    const context = await browser.newContext({ locale });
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
    const current = [{...fill(a, 'fill-A'),planId:'b',fee:'3.25'}, {...fill(b, 'fill-B'),fee:'0.50'}];
    const withdrawn = { ...fill(a, 'cancelled-A'), symbol:'BTC-USD', time:1739900000000 };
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
    // A migration committed both wallets before the old tab could remove the
    // legacy copy. The real dashboard must clean it up without dropping B.
    await peer.evaluate(events => localStorage.setItem('perp-review.history.v1',JSON.stringify({version:1,startsFlat:true,events})),current);
    const devtools = await context.newCDPSession(peer), versions = new Map();
    devtools.on('ServiceWorker.workerVersionUpdated', event => {
      for (const v of event.versions) versions.set(v.versionId, v);
    });
    await devtools.send('ServiceWorker.enable');
    const inWorker = (request = scope) => peer.evaluate(async scope => {
      const reg = await navigator.serviceWorker.ready, channel = new MessageChannel();
      return new Promise(resolve => {
        channel.port1.onmessage = e => { channel.port1.close(); resolve(e.data); };
        reg.active.postMessage(scope, [channel.port2]);
      });
    }, request);
    assert.equal(await inWorker(), null);
    const ack = await inWorker({op:'erase',scope,mode:'ack'});
    assert.deepEqual(ack.response,{ok:true}); assert.ok(ack.elapsed < 5000);
    assert.equal(ack.notice.account,a);
    const frozen = await inWorker({op:'erase',scope,mode:'frozen'});
    assert.equal(frozen.response.ok,true); assert.ok(frozen.elapsed >= 4990 && frozen.elapsed < 12000);
    const page = await context.newPage();
    await page.goto(origin + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const other = await context.newPage();
    await other.goto(origin + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const form = other.locator('#review-body details').filter({has:other.locator('summary').filter({hasText:t('公開アドレスで履歴を読む','Look up history by public address')})}).first();
    await form.locator('summary').first().click();
    const addressField = form.getByRole('textbox').first();
    await addressField.fill(b);
    await addressField.evaluate(n => {window.checkBField=n;});
    await other.evaluate(() => {
      const realFetch = fetch;
      window.fetch = (url,init) => {
        if (!String(url).startsWith('https://mainnet-api1.bulk.trade')) return realFetch(url,init);
        window.bReading = true;
        init?.signal?.addEventListener('abort',()=>{window.bAbortReason=init.signal.reason?.name;});
        return new Promise(()=>{});
      };
    });
    await form.getByRole('button',{name:t('履歴を取得','Load history'),exact:true}).click();
    await other.waitForFunction(()=>window.bReading);
    async function delayedUpload(account, id) {
      const tab = await context.newPage();
      await tab.goto(origin+'/dashboard.html?venue=bulk&symbol=SOL#journal');
      await tab.evaluate(() => {
        const read = File.prototype.text;
        File.prototype.text = async function() {
          await new Promise(resolve=>{window.releaseFile=resolve;});
          return read.call(this);
        };
      });
      await tab.locator('#review-body input[type=file]').setInputFiles({
        name:'delayed.json',mimeType:'application/json',
        buffer:Buffer.from(JSON.stringify({version:1,startsFlat:true,events:[fill(account,id)]})),
      });
      await tab.waitForFunction(()=>!!window.releaseFile);
      return tab;
    }
    const [uploader, uploaderB] = await Promise.all([delayedUpload(a,'stale-upload'), delayedUpload(b,'current-B')]);
    const ui = page.locator('#account-erasure');
    await page.locator('html[lang='+locale+'] #account-erasure summary').waitFor();
    const markets = await page.evaluate(async scope=>(await (await import('./account-erasure.js')).previewErasure(scope)).markets,scope);
    assert.deepEqual(markets.sort(),['bulk/BTC','bulk/SOL'],'withdrawn BTC-only history must invalidate old trade insights');
    async function ledgerSnapshot() {
      return peer.evaluate(async ({a,b}) => {
        const {readDerivedRows} = await import('./derived-history.js');
        const {reviewHistory, reviewPositions} = await import('./review-history.js');
        const {cashPostings, cashDays} = await import('./cash-postings.js');
        const [walletA,walletB] = await Promise.all([a,b].map(async account => {
          const index = await readDerivedRows({venue:'bulk',account});
          return index.scopes.map(({postings,days}) => ({postings,days}));
        }));
        const demo = reviewHistory({demo:true,venue:'bulk',spot:[{time:1740000000000}],perp:[]});
        const {open,closed} = reviewPositions(demo);
        const demoReceipts = cashPostings([...closed,...open]);
        return {walletA,walletB,demoDays:cashDays(demoReceipts)};
      },{a,b});
    }
    const cashBefore = await ledgerSnapshot();
    assert.ok(cashBefore.walletA.some(g => g.days.length && g.postings.some(r => r.kind==='tradeFee' && r.usdAmount==='-3.25')));
    assert.ok(cashBefore.walletB.some(g => g.days.length && g.postings.some(r => r.kind==='tradeFee' && r.usdAmount==='-0.5')));
    assert.ok(cashBefore.demoDays.length);
    const versionsBefore = await peer.evaluate(async ({a,b}) => {
      const {journalRevisions} = await import('./journal-versions.js');
      return Promise.all([a,b].map(async account => (await journalRevisions({venue:'bulk',account})).length));
    },{a,b});
    await ui.locator('summary').click();
    await ui.locator('input').first().fill(a);
    const preview = ui.getByRole('button', { name:t('削除対象を確認','Review data to delete') }), remove = ui.getByRole('button', { name:t('この口座のデータを削除','Delete this account’s data') });
    await preview.click();
    await ui.getByText(t('取込明細 · 1','History rows · 1'),{exact:true}).waitFor();
    for (const label of [t('取込明細 · 1','History rows · 1'),t('履歴の版 · ','History versions · ')+versionsBefore[0],t('計画・計画内集計 · 2','Plans or plan aggregates · 2'),t('休止条件 · 1','Guard settings · 1'),t('休止記録 · 1','Pause records · 1')])
      await ui.getByText(label, {exact:true}).waitFor();
    await ui.getByRole('button', {name:t('取り消す','Cancel')}).click();
    assert.equal((await readJournal(peer)).events.length, 2);
    await preview.click();
    await page.evaluate(() => { window.failClean = true; });
    await remove.click();
    await ui.getByText(t(/削除は完了していません/,/Deletion did not complete/)).waitFor();
    assert.equal(await peer.evaluate(async scope => {
      try { await (await import('./account-erasure.js')).readAccountFence(scope); return false; } catch { return true; }
    },scope), true);
    await preview.click();
    await ui.getByText(t(/前回の削除は未完了/,/Deletion is incomplete/)).waitFor();
    await remove.click();
    await ui.getByText(t('口座データを削除しました。','Account data deleted.'), {exact:true}).waitFor();
    await uploader.evaluate(()=>window.releaseFile());
    await uploader.getByText(t(/取込を完了できませんでした/,/Import failed/)).waitFor();
    assert.equal((await readJournal(peer)).events.some(row=>row.account===a),false,'a delayed File.text cannot re-register a deleted account');
    assert.equal(await peer.evaluate(()=>localStorage.getItem('perp-review.history.v1')),null);
    assert.equal(await addressField.inputValue(),b);
    assert.equal(await addressField.evaluate(n=>n===window.checkBField),true,'unrelated lookup form remained mounted');
    assert.notEqual(await other.evaluate(()=>window.bAbortReason),'AbortError','unrelated query was not cancelled');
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
    assert.deepEqual([survivors.versionsA,survivors.versionsB,survivors.derivedA,survivors.groupAccounts],[0,versionsBefore[1],0,[b]]);
    assert.deepEqual(survivors.ids,['b','demo','new-A']);
    assert.deepEqual([survivors.oldStored,survivors.stalePlan,survivors.aSettings,survivors.bSettings],[false,false,0,2]);
    assert.deepEqual(survivors.tokens,['perp-atlas/interventions/bulk/' + b]);
    assert.deepEqual((await readJournal(peer)).events.map(e=>e.account),[b]);
    assert.deepEqual(await ledgerSnapshot(),{...cashBefore,walletA:[]});
    await uploaderB.evaluate(()=>window.releaseFile());
    await uploaderB.getByText(t('1件の明細を保存しました。','Saved 1 event.'),{exact:true}).waitFor();
    assert.deepEqual((await readJournal(peer)).events.map(e=>e.id).sort(),['current-B','fill-B']);
    await Promise.all([uploader.close(), uploaderB.close()]);
    const v = await pauseUntil(() => [...versions.values()].find(v => v.scriptURL.endsWith('/restart-worker.js') && v.runningStatus === 'running'));
    await devtools.send('ServiceWorker.stopWorker',{versionId:v.versionId});
    await pauseUntil(() => versions.get(v.versionId)?.runningStatus === 'stopped');
    assert.equal(await inWorker(),survivors.generation);
    // The user may choose the literal name "demo" in a live JSON import.
    await peer.evaluate(async () => {
      const {addPlan} = await import('./storage.js');
      await addPlan({id:'literal-demo',venue:'bulk',account:'demo',mode:'live'});
      await addPlan({id:'actual-demo',venue:'bulk',account:'demo',mode:'demo'});
    });
    await replaceJournal(peer,{version:1,startsFlat:true,events:[fill(b,'fill-B'),fill('demo','literal-live-fill')]});
    await ui.locator('input').first().fill('demo');
    await preview.click(); await ui.getByText(t('計画・計画内集計 · 1','Plans or plan aggregates · 1'),{exact:true}).waitFor();
    await ui.getByText(t('取込明細 · 1','History rows · 1'),{exact:true}).waitFor();
    await remove.click(); await ui.getByText(t('口座データを削除しました。','Account data deleted.'),{exact:true}).waitFor();
    const retained = await peer.evaluate(async()=> (await (await import('./storage.js')).allPlans()).map(p=>p.id));
    assert.ok(!retained.includes('literal-demo') && retained.includes('actual-demo'));
    await checkGmtradeScope(context, origin);
    await checkGmtradePermission(context, origin);
    await checkPhoenixClocks(context, origin);
    console.log('PASS '+locale+' '+extension);
    console.log('PASS delayed file reads, archived markets, GMTrade permission-prompt erasure and unrelated RPC import, GMTrade incremental lookup, preview, cancellation, interrupted cleanup and retry, concurrent page, re-registration, worker restart, unaffected account and demo');
  } finally { await browser.close(); server.close(); }
}
main().catch(e => {console.error(e); process.exitCode=1;});
