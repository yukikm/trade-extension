// Replay a personal explanation and an open account selector against the real IndexedDB.
const assert = require('node:assert/strict');
const path = require('node:path');
const { readFile } = require('node:fs/promises');
const {chromium} = require('playwright');
const {launchOptions} = require('./extension-browser.cjs');

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    await page.route('http://localhost/**', async route => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (!name) return route.fulfill({contentType:'text/html',body:'<main><div id="fields"></div></main>'});
      if (!/^[a-z0-9-]+\.js$/.test(name)) return route.abort();
      await route.fulfill({contentType:'text/javascript',body:await readFile(path.join(__dirname,'../extension',name))});
    });
    await page.goto('http://localhost/');
    const result = await page.evaluate(async () => {
      const {database} = await import('./storage.js');
      const {installExplanationWorker} = await import('./explanation-worker.js');
      const {exampleRequests,explanationSpec} = await import('./explanation-contract.js');
      const {explanationOrigin} = await import('./explanation-endpoint.js');
      const account = '11111111111111111111111111111112', venue = 'bulk';
      const other = '11111111111111111111111111111113';
      const id = JSON.stringify([venue,account]);
      const db = await database();
      async function write(revision, ownerRevision) {
        const tx = db.transaction('journalMeta','readwrite');
        tx.objectStore('journalMeta').put(revision,'revision');
        tx.objectStore('journalMeta').put({[id]:ownerRevision},'accounts');
        await new Promise((ok,fail) => {tx.oncomplete = ok; tx.onabort = fail;});
      }
      await write('first','owner-first');
      const key = 'perp-atlas/explanation-session';
      const session = {[key]:{token:'x'.repeat(43),expiresAt:Date.now()+60000,origin:explanationOrigin}};
      let onConnect, sent = 0;
      const input = exampleRequests()[1], spec = explanationSpec(input);
      const remaining = {standard:3,detail:2};
      const notify = installExplanationWorker({
        runtime:{id:'test',getURL:()=>location.href,onConnect:{addListener:f=>{onConnect=f;}}},
        storage:{session:{get:async()=>session}},
      },async url => {
        if (url.endsWith('/quota')) return Response.json({remaining});
        sent++;
        return Response.json({remaining,explanation:{focus:spec.focus[0],evidence:spec.required,
          caveat:spec.caveat[0],next:spec.next[0]}});
      });
      async function approve(owner) {
        let receive, next, onDisconnect, disconnected;
        onConnect({name:'perp-explanation-v2',sender:{id:'test',url:location.href,tab:{id:1},frameId:0},
          onMessage:{addListener:f=>{receive=f;}},onDisconnect:{addListener:f=>{onDisconnect=f;}},
          postMessage:msg=>next(msg),disconnect:()=>{disconnected=true;onDisconnect();}});
        const send = msg => disconnected ? Promise.resolve({op:'disconnected'}) :
          new Promise(ok=>{next=ok;receive(msg);});
        const generation = crypto.randomUUID();
        const {challenge} = await send({op:'prepare',mode:'live',generation,input,owner});
        await send({op:'allowance',generation,challenge,authorized:true});
        await send({op:'allowance-verified',generation,challenge});
        await send({op:'confirm',generation,challenge,personal:input.scope!=='public',public:input.scope!=='personal'});
        return () => send({op:'verified',generation,challenge});
      }
      const scope = {venue,account,revision:'owner-first'};
      const unaffected = await approve(scope), changed = await approve(scope);
      const all = await approve({revision:'first'});
      notify({venue,account:other});
      await write('erased/second','owner-first');
      const pass = await unaffected(), aggregate = await all();
      await write('another','owner-changed');
      const stale = await changed();
      return [pass.op, aggregate.op, stale.code, sent];
    });
    assert.deepEqual(result,['result','disconnected','invalid_request',1]);
    await page.addScriptTag({url:'http://localhost/guard-settings-ui.js'});
    await page.evaluate(() => {
      window.records = ['A','B'].map(account=>({config:{account,pdaIndex:0,subaccount:0},version:1,revision:account+'-v1'}));
      chrome.runtime = {sendMessage:async msg => {
        if (msg.operation === 'read') return {ok:true,record:window.records.find(r=>r.config.account === msg.account)};
        const records = structuredClone(window.records);
        if (window.delay) await new Promise(ok => {window.resumeList=ok;});
        return {ok:true,records};
      }};
      chrome.storage = {onChanged:{addListener(){},removeListener(){}}};
      window.controller=PerpAtlasGuardSettings.mount({venue:'bulk',fields:document.querySelector('#fields'),
        active:()=>true,signal:new AbortController().signal,getActive:()=>null,
        setForm:config=>{window.selected=config.account;}});
    });
    const list = page.getByRole('button',{name:/保存した口座を選ぶ|Choose a saved account/});
    const picker = page.getByRole('combobox');
    await list.click();
    await picker.selectOption('1');
    await page.waitForFunction(()=>window.selected === 'B');
    await page.evaluate(()=>controller.eraseAccount('A'));
    assert.deepEqual(await picker.locator('option').evaluateAll(options=>options.map(o=>o.value)),['','1']);
    assert.equal(await picker.inputValue(),'1');
    await page.evaluate(()=>{window.delay=true;});
    await list.click();
    await page.waitForFunction(()=>typeof resumeList === 'function');
    await page.evaluate(()=>{controller.eraseAccount('B');resumeList();});
    assert.equal(await page.locator('select option').count(),1);
    assert.equal(await page.locator('select').isHidden(),true);
    console.log('PASS scoped explanation consent through send, aggregate invalidation, open and in-flight account lists');
  } finally { await browser.close(); }
}
main().catch(error => {console.error(error);process.exitCode=1;});
