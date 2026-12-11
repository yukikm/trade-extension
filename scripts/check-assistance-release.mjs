// Run at the repository root. Only committed trees, a local npm cache and
// preinstalled Chromium are used. No existing dist, profile, .env or server.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { gitSourcePin, releaseSource } from './release-source.mjs';
import { checkRollbackSchema } from './check-rollback-schema.mjs';
import { prepareOfflineRollback, checkRollbackManifest, checkRollbackNetwork } from './prepare-rollback-offline.mjs';

const features=['direction','size','behavior','news','chat','pause'];
const prefix='perp-atlas/assistance/v1/';
const keys=features.map(feature=>prefix+feature);
const baseline='6310942bdf0bd42b3f060c0bc521be61f23a9d31'; // pre-assistance source using journal schema v6
const revision=ref=>execFileSync('git',['rev-parse','--verify','--end-of-options',ref+'^{commit}'],{encoding:'utf8'}).trim();
const current=revision('HEAD'), previous=revision(baseline);
// Pin the transformation and acceptance code as well as the old source tree.
for(const file of ['check-assistance-release.mjs','check-rollback-schema.mjs','prepare-rollback-offline.mjs','release-source.mjs']) {
  assert.deepEqual(readFileSync(new URL(file,import.meta.url)),execFileSync('git',['show',current+':scripts/'+file]),
    'Commit rollback build and verification changes before running: '+file);
}
const dir=mkdtempSync(join(tmpdir(),'atlas-release-'));
const cache=join(dir,'cache');
const env={PATH:process.env.PATH,HOME:dir,TMPDIR:dir,TMP:dir,TEMP:dir,
  npm_config_cache:cache,npm_config_offline:'true',npm_config_update_notifier:'false',
  npm_config_audit:'false',npm_config_fund:'false',npm_config_ignore_scripts:'true',
  PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD:'1'};
const json=file=>JSON.parse(readFileSync(file,'utf8'));
const sha=file=>createHash('sha256').update(readFileSync(file)).digest('hex');
const run=(cwd,exe,args)=>execFileSync(exe,args,{cwd,env,encoding:'utf8',stdio:'inherit'});

// Copy only lockfile-addressed tarballs. npm rechecks their integrity and
// writes logs, cache bookkeeping and temporary files in the disposable tree.
function seedCache(root) {
  const source=process.env.npm_config_cache || process.env.NPM_CONFIG_CACHE || join(homedir(),'.npm');
  for(const pkg of Object.values(json(join(root,'package-lock.json')).packages)) {
    if(!pkg.integrity) continue;
    assert.match(pkg.integrity,/^sha512-[A-Za-z0-9+/]+=*$/);
    const hex=Buffer.from(pkg.integrity.slice(7),'base64').toString('hex');
    const rel=join('_cacache','content-v2','sha512',hex.slice(0,2),hex.slice(2,4),hex.slice(4));
    if(existsSync(join(cache,rel)) || !existsSync(join(source,rel))) continue;
    mkdirSync(dirname(join(cache,rel)),{recursive:true});
    copyFileSync(join(source,rel),join(cache,rel));
  }
}

function adaptRollback(root) {
  const file=join(root,'extension/storage.js');
  assert.equal(sha(file),'3279130328641fc5f4c83a18a82f47ca3a7a92d2269a2403a7d244ee2ec5aa5b','unexpected pre-assistance storage');
  const original=readFileSync(file,'utf8');
  // Preserve the old application and its normal addPlan transaction, including erasure fences.
  const source=original.slice(0,original.indexOf('let connection;')) +
    "import { database, planDatabase } from './rollback-database.js';\nexport { database };\n" +
    original.slice(original.indexOf('async function request('))
      .replace('async function request(mode, operation) {\n  const db = await database();',
        'async function request(mode, operation, open = database) {\n  const db = await open();')
      .replace("return request('readwrite', store => store.add(plan));","return request('readwrite', store => store.add(plan), planDatabase);")
      .replace("const db = await database();\n  return new Promise((resolve, reject) => {\n    const tx = db.transaction(['plans', 'journalMeta'], 'readwrite');",
        "const db = await planDatabase();\n  return new Promise((resolve, reject) => {\n    const tx = db.transaction(['plans', 'journalMeta'], 'readwrite');");
  writeFileSync(file,source);
  // A partially completed old erasure can already have a durable marker.
  // That recovery path removes extension settings before its database transaction.
  const erasure=join(root,'extension/account-erasure.js');
  assert.equal(sha(erasure),'5a14ff360bf583f8fcecda437e281679ad3a1117bbffa370f3909d953296326f','unexpected old account erasure');
  const oldErasure=readFileSync(erasure,'utf8');
  const confirm=oldErasure.indexOf('export async function confirmErasure(');
  assert.ok(confirm>0);
  writeFileSync(erasure,oldErasure.slice(0,confirm)+
    'export async function confirmErasure() { throw Error("Use the current release to erase account data."); }\n');
  // Resolve the adapter from the exact candidate Git tree, even when launched
  // from a checkout containing unrelated working files.
  writeFileSync(join(root,'extension/rollback-database.js'),execFileSync('git',['show',current+':scripts/rollback-database.js']));
  prepareOfflineRollback(root);
  return original;
}

function build(name,commit) {
  console.log('Building',name,commit);
  const root=join(dir,name);
  mkdirSync(root);
  const tar=join(dir,name+'.tar');
  execFileSync('git',['archive','--format=tar','--output='+tar,commit,'--',
    'package.json','package-lock.json','extension','scripts','server', ...(name==='candidate' ? ['.gitattributes'] : [])]);
  run(root,'tar',['-xf',tar]);
  let originalStorage;
  if(name==='rollback') originalStorage=adaptRollback(root);
  else {
    const pin=join(dir,'approved-candidate.json');
    writeFileSync(pin,JSON.stringify(gitSourcePin(process.cwd(),commit)));
    releaseSource(root,pin);
  }
  const version=json(join(root,'package.json')).version;
  assert.match(version,/^\d+\.\d+\.\d+$/);
  const base='perp-atlas-'+version;
  for(const path of ['.env','node_modules','dist']) assert.equal(existsSync(join(root,path)),false);
  seedCache(root);
  run(root,'npm',['ci','--offline','--ignore-scripts','--no-audit','--no-fund']);
  run(root,'npm',['run','package:release']);
  const artifact=suffix=>join(root,'dist',base+suffix);
  const hashes={};
  const lines=readFileSync(artifact('-SHA256SUMS.txt'),'utf8').trim().split('\n');
  assert.equal(lines.length,3);
  for (const suffix of ['.zip','-beta.zip','-demo.html']) {
    const digest=sha(artifact(suffix));
    assert.ok(lines.includes(digest+'  '+base+suffix));
    hashes[suffix]=digest;
  }
  console.log(name,version,JSON.stringify(hashes));
  if(name==='rollback') {
    for(const suffix of ['.zip','-beta.zip']) {
      const manifest=JSON.parse(execFileSync('unzip',['-p',artifact(suffix),'manifest.json'],{encoding:'utf8'}));
      checkRollbackManifest(manifest);
      assert.equal(!!manifest.key,suffix==='-beta.zip');
    }
  }
  return {root,version,artifact,hashes,originalStorage};
}

// Only unpack the two archives rebuilt and byte-checked by package:release.
// Replacing the same unpacked path preserves the standard extension's ID.
function install(build,suffix,folder) {
  const archive=build.artifact(suffix);
  assert.equal(sha(archive),build.hashes[suffix]);
  rmSync(folder,{recursive:true,force:true});
  run(build.root,'python3',['-c',`
import pathlib, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    for entry in z.infolist():
        p=pathlib.PurePosixPath(entry.filename)
        if p.is_absolute() or '..' in p.parts or not stat.S_ISREG(entry.external_attr >> 16):
            sys.exit('Unsafe release entry')
    z.extractall(sys.argv[2])
`,archive,folder]);
  const manifest=json(join(folder,'manifest.json'));
  assert.equal(manifest.version,build.version);
  assert.equal(!!manifest.key,suffix==='-beta.zip');
  return sha(join(folder,'dashboard.js'));
}

// Compare the existing order ticket and replay, excluding the new AI panels.
// The demo has complete, deterministic spot and perp bars available at close.
// The stricter incomplete-bar and missing-execution handling introduced since
// the baseline therefore needs no exceptions to these result comparisons.
async function replaySnapshot(page,url) {
  await page.goto(url+'?mode=demo&venue=bulk&symbol=SOL');
  const capture=async()=>{
    await page.locator('#save:enabled').waitFor();
    const snapshot=await page.locator('#draft').evaluate(form=>{
      const get=id=>document.getElementById(id);
      // Only the side radios have a name. FormData would miss the amounts,
      // price levels, fees and exit controls, including inactive fields.
      const fields=[...form.querySelectorAll('input[id],select[id]')];
      const draft=Object.fromEntries(fields.map(f=>[f.id,{value:f.value,disabled:f.disabled}]));
      draft.side=form.elements.side.value;
      const output=Object.fromEntries(['selected','entry','last','size-a','size-b','top-profit','top-loss',
        'top-mean','sample','estimate','evidence'].map(id=>[id,get(id).textContent.trim()]));
      const metrics=[...get('metrics').rows].map(row=>[...row.cells].map(cell=>cell.textContent.trim()));
      return {market:['mode','venue','asset'].map(id=>get(id).value),draft,output,metrics};
    });
    assert.deepEqual(snapshot.market,['demo','bulk','SOL']);
    assert.ok(snapshot.metrics.length>=6 && snapshot.metrics.every(row=>row.length===3));
    assert.ok(snapshot.metrics.slice(0,2).every(row=>row.slice(1).every(value=>/\d/.test(value))));
    assert.ok(Object.values(snapshot.output).every(Boolean));
    return snapshot;
  };
  const initial=await capture();
  assert.equal(initial.draft.side,'long');
  await page.locator('#compareNotional').fill('620');
  const edited=await capture();
  assert.equal(edited.draft.compareNotional.value,'620');
  assert.notEqual(edited.metrics[0][2],initial.metrics[0][2],'comparison must recalculate after editing');
  assert.equal(edited.metrics[0][1],initial.metrics[0][1],'editing comparison changed current P&L');
  return {initial,edited};
}

async function checkRelease(candidate,rollback) {
  const require=createRequire(join(candidate.root,'package.json'));
  const {chromium}=require('playwright');
  const {workerInfo}=require('./scripts/extension-browser.cjs');
  const {betaExtensionId}=await import(pathToFileURL(join(candidate.root,'scripts/beta-identity.js')));
  const executablePath=process.env.CHROMIUM_PATH || [chromium.executablePath(),'/usr/bin/chromium'].find(existsSync);
  if(!executablePath) throw Error('Install the lockfile Playwright Chromium build before running offline.');
  const options={headless:true,executablePath,env,locale:'en-US',
    args:['--disable-background-networking','--host-resolver-rules=MAP * ~NOTFOUND',
      '--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']};
  const schemaBrowser=await chromium.launch(options);
  try {await checkRollbackSchema(schemaBrowser,candidate,rollback);}
  finally {await schemaBrowser.close();}
  for (const flavor of ['standard','beta']) {
    const suffix=flavor==='standard'?'.zip':'-beta.zip';
    const folder=join(dir,flavor+'-extension'),profile=join(dir,flavor+'-profile');
    let id,plan,rollbackPlan,livePlan;
    const analyses=[];
    async function open(build,step,fn) {
      const digest=install(build,suffix,folder);
      const context=await chromium.launchPersistentContext(profile,{...options,offline:true,timezoneId:'UTC',
        ignoreDefaultArgs:['--disable-extensions'],args:[...options.args,'--load-extension='+folder,'--disable-extensions-except='+folder]});
      try {
        const attempts=[],errors=[];
        context.on('request',request=>{if(/^https?:/.test(request.url())) attempts.push(new URL(request.url()).origin);});
        await context.route(/^https?:/,route=>route.abort());
        const {manifest}=await workerInfo(context);
        assert.equal(manifest.version,build.version);
        assert.equal(manifest.id===betaExtensionId,flavor==='beta');
        id??=manifest.id;
        assert.equal(manifest.id,id);
        const page=await context.newPage();
        page.setDefaultTimeout(8000);
        page.on('pageerror',error=>errors.push(error.message));
        const url='chrome-extension://'+id+'/dashboard.html';
        if(!plan) {
          analyses.push({build,step:'fresh install before enabling any feature',snapshot:await replaySnapshot(page,url)});
          await stored(page,[]);
        }
        // The explicit unsupported market keeps public price reads off. Only
        // the permission UI needs live mode. Plans use the synthetic replay.
        await page.goto(url+'?venue=bulk&symbol=FIXTURE');
        if(build===rollback) {
          await page.locator('#save:enabled').waitFor();
          assert.equal(await page.locator('#mode').inputValue(),'demo');
          assert.equal(await page.locator('#mode option[value=live]').count(),0);
          const active=await page.evaluate(()=>chrome.runtime.getManifest());
          checkRollbackManifest(active);
          assert.deepEqual(await page.evaluate(()=>chrome.permissions.getAll()),{permissions:['storage'],origins:[]});
        } else {
          await page.locator('#status').filter({hasText:'FIXTURE'}).waitFor();
          assert.equal(await page.locator('#mode').inputValue(),'live');
        }
        const actual=await page.evaluate(async()=>{
          const res=await fetch(chrome.runtime.getURL('dashboard.js'),{cache:'no-store'});
          const hash=await crypto.subtle.digest('SHA-256',await res.arrayBuffer());
          return Array.from(new Uint8Array(hash),n=>n.toString(16).padStart(2,'0')).join('');
        });
        assert.equal(actual,digest,'browser must load the requested build');
        await fn(page);
        assert.deepEqual(await page.evaluate(()=>chrome.storage.session.get('perp-atlas/explanation-session')),{});
        const optional=await page.evaluate(async()=>{
          const granted=await chrome.permissions.getAll();
          return (chrome.runtime.getManifest().optional_host_permissions??[]).filter(pattern=>granted.origins.includes(pattern));
        });
        assert.deepEqual(optional,[]);
        analyses.push({build,step,snapshot:await replaySnapshot(page,url)});
        if(!plan || build===rollback) {
          await page.locator('#save').click();
          await page.getByText(/Plan saved\.|計画を保存しました。/,{exact:true}).waitFor();
        }
        await page.locator('[data-page=plans]').click();
        await page.locator('#plan-list').filter({hasText:'620.00'}).waitFor();
        const saved=await page.evaluate(async()=>(await import('./storage.js')).allPlans());
        if(!plan) plan=saved[0];
        if(build===rollback) rollbackPlan=saved.find(row=>row.mode==='demo' && row.id!==plan.id);
        assert.ok(build!==rollback || rollbackPlan, 'the pre-assistance UI must save a second plan');
        assert.equal(saved.length,1+Number(!!rollbackPlan)+Number(!!livePlan));
        assert.deepEqual(saved.find(row=>row.id===plan.id),plan);
        if(rollbackPlan) assert.deepEqual(saved.find(row=>row.id===rollbackPlan.id),rollbackPlan);
        if(livePlan) assert.deepEqual(saved.find(row=>row.id===livePlan.id),livePlan);
        if(build===rollback) {
          const labels=page.locator('#plan-list [data-saved-mode]');
          assert.equal(await labels.count(),2);
          await page.locator('#saved-plan-mode').selectOption('live');
          await page.locator('#plan-list [data-saved-mode="live"]').filter({hasText:'712.00'}).waitFor();
          assert.equal(await labels.count(),1);
          assert.match(await labels.first().innerText(),/Saved in live mode · BULK|実市場で保存 · BULK/);
          assert.equal(await page.locator('#mode').inputValue(),'demo');
          assert.equal(await labels.getByRole('button',{name:/Delete plan|この計画を削除/}).count(),0);
          await page.locator('#saved-plan-mode').selectOption('demo');
        }
        if(step==='restart with permissions removed') {
          livePlan=await page.evaluate(async plan=>{
            const live={...plan,id:'retained-live-plan',mode:'live',dataMode:'live',notional:712,compareNotional:712};
            await (await import('./storage.js')).addPlan(live);
            return live;
          },plan);
          await page.evaluate(async()=>{
          const db=await (await import('./storage.js')).database();
          await new Promise((resolve,reject)=>{
            const tx=db.transaction('journalDerived','readwrite');
            tx.objectStore('journalDerived').put({receipt:'synthetic-v8',sourceVersion:8},'rollback-evidence');
            tx.oncomplete=resolve;tx.onabort=()=>reject(tx.error);
          });
        });
        }
        if(rollbackPlan) assert.deepEqual(await page.evaluate(async()=>{
          const db=await (await import('./storage.js')).database();
          return new Promise((resolve,reject)=>{
            const req=db.transaction('journalDerived').objectStore('journalDerived').get('rollback-evidence');
            req.onsuccess=()=>resolve(req.result);req.onerror=()=>reject(req.error);
          });
        }),{receipt:'synthetic-v8',sourceVersion:8});
        assert.deepEqual(errors,[]);
        assert.deepEqual(attempts,[]);
        if(build===rollback) {
          // CSP rejects before network, while the five fixture pages below are deliberate navigations.
          await checkRollbackNetwork(context,page);
          assert.deepEqual(attempts,[
            'https://app.bulk.trade','https://app.pacifica.fi','https://www.phoenix.trade','https://jup.ag','https://gmtrade.xyz',
          ]);
        }
        console.log('PASS',flavor,step,page.context().browser()?.version()||await page.evaluate(()=>navigator.userAgent));
      } finally {await context.close();}
    }
    const stored=async(page,expected)=>{
      const state=await page.evaluate(keys=>chrome.storage.local.get(keys),keys);
      assert.deepEqual(state,Object.fromEntries(expected.map(f=>[prefix+f,true])));
    };
    async function controls(page,expected) {
      const box=page.locator('#assistance-settings');
      await box.locator(':scope > summary').click();
      const select=box.locator('select'),check=box.locator(':scope > label input[type=checkbox]');
      assert.deepEqual(await select.locator('option').evaluateAll(nodes=>nodes.map(n=>n.value).sort()),[...features].sort());
      const selectFeature=async(feature,enabled)=>{
        await select.selectOption(feature);
        await box.locator(':scope > label input:enabled').waitFor();
        assert.equal(await check.isChecked(),enabled,feature);
        assert.equal(await box.locator('.ai-body').isVisible(),false);
      };
      await stored(page,expected);
      for (const feature of features) await selectFeature(feature,expected.includes(feature));
      return async(feature,on,others)=>{
        await selectFeature(feature,!on);
        // The UI clears and disables the checkbox while re-reading storage.
        // Observe its final state after the click and storage notification.
        await check.click();
        await box.locator(':scope > label input:enabled'+(on?':checked':':not(:checked)')).waitFor();
        assert.equal(await check.isChecked(),on,feature);
        await stored(page,on?[...others,feature]:others);
      };
    }
    await open(candidate,'fresh install, each permission alone and all together',async page=>{
      const toggle=await controls(page,[]);
      for (const feature of features) {
        await toggle(feature,true,[]);
        await toggle(feature,false,[]);
      }
      for (const [i,feature] of features.entries()) await toggle(feature,true,features.slice(0,i));
    });
    await open(candidate,'restart with all six enabled, independent revocation',async page=>{
      const toggle=await controls(page,features);
      for (const [i,feature] of features.entries()) await toggle(feature,false,features.slice(i+1));
    });
    await open(candidate,'restart with permissions removed',page=>controls(page,[]));
    await open(candidate,'explicit opt-in before the offline compatibility build',async page=>{
      const toggle=await controls(page,[]);
      await toggle('direction',true,[]);
    });
    await open(rollback,'same-ID offline rollback retains plans and stored consent',async page=>{
      assert.equal(await page.locator('#assistance-settings').count(),0);
      await stored(page,['direction']);
    });
    await open(candidate,'reinstall retains consent and allows explicit revocation',async page=>{
      const toggle=await controls(page,['direction']);
      await toggle('direction',false,[]);
    });
    const reference=analyses.find(row=>row.build===rollback).snapshot;
    assert.equal(analyses.length,7);
    for(const {step,snapshot} of analyses)
      assert.deepEqual(snapshot,reference,flavor+' replay differs from pre-assistance release at '+step);
    console.log('PASS',flavor,'draft inputs and replay results match rollback before enablement, with all enabled, after revocation, restart and reinstall');
  }
  const browser=await chromium.launch(options);
  try {
    const page=await browser.newPage({offline:true,locale:'en-US'});
    const archive=join(dir,'offline.html');
    copyFileSync(candidate.artifact('-demo.html'),archive);
    const requests=[],errors=[];
    page.setDefaultTimeout(8000);
    page.on('pageerror',error=>errors.push(error.message));
    page.on('request',r=>requests.push(r.url()));
    await page.goto(pathToFileURL(archive).href);
    await page.locator('html[data-replay-only] #save:enabled').waitFor();
    assert.equal(await page.locator('#mode option[value=live]').count(),0);
    const box=page.locator('#assistance-settings');
    await box.locator(':scope > summary').click();
    for(const feature of features) {
      await box.locator('select').selectOption(feature);
      await box.getByRole('button',{name:/Preview an offline example|送信せずに例を見る/}).click();
      assert.equal(JSON.parse(await box.locator('pre').innerText()).task,feature);
      assert.equal(await box.locator(':scope > label input').isDisabled(),true);
      assert.equal(await box.getByRole('button',{name:/Confirm and send|同意して送信/}).count(),0);
    }
    assert.deepEqual(requests,[pathToFileURL(archive).href]);
    assert.deepEqual(errors,[]);
    console.log('PASS portable HTML · six offline examples, no activation, no subrequests');
  } finally {await browser.close();}
}

try {
  const args=process.argv.slice(2);
  if(args.length===2 && args[0]==='--rollback-out') {
    const out=resolve(args[1]);
    if(existsSync(out)) throw Error('Choose a new output directory: '+out);
    const rollback=build('rollback',previous);
    mkdirSync(out);
    const sums=[];
    for(const suffix of ['.zip','-beta.zip']) {
      const file='perp-atlas-'+rollback.version+'-rollback'+suffix;
      copyFileSync(rollback.artifact(suffix),join(out,file));
      sums.push(rollback.hashes[suffix]+'  '+file);
    }
    writeFileSync(join(out,'SHA256SUMS.txt'),sums.join('\n')+'\n');
    console.log('Rollback source',previous,'compatibility adapter',current,'artifacts',out);
  } else {
    if(args.length) throw Error('Use no arguments for acceptance or --rollback-out NEW_DIRECTORY for the two compatibility ZIPs.');
    const candidate=build('candidate',current), rollback=build('rollback',previous);
    await checkRelease(candidate,rollback);
  }
} finally {rmSync(dir,{recursive:true,force:true});}
