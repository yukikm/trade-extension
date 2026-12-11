import assert from 'node:assert/strict';
import {readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

const policy="default-src 'none'; script-src 'self'; object-src 'none'; connect-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";

// The source root is the verified git archive of the pinned pre-assistance commit.
export function prepareOfflineRollback(root) {
  const file=path=>join(root,path);
  const write=(path,value)=>writeFileSync(file(path),value);
  function replace(path,changes) {
    let source=readFileSync(file(path),'utf8');
    for (const [before,after] of changes) {
      assert.equal(source.split(before).length,2,'unexpected legacy source: '+path);
      source=source.replace(before,after);
    }
    write(path,source);
  }
  const manifest=JSON.parse(readFileSync(file('extension/manifest.json')));
  manifest.permissions=['storage'];
  delete manifest.host_permissions;
  delete manifest.content_scripts;
  delete manifest.optional_host_permissions;
  manifest.content_security_policy={extension_pages:policy};
  write('extension/manifest.json',JSON.stringify(manifest,null,2)+'\n');
  // The old worker would open a connected exchange and process remote queries.
  write('extension/background.js',`chrome.action.onClicked.addListener(() => {
    void chrome.tabs.create({url:chrome.runtime.getURL('dashboard.html?mode=demo')});
  });\n`);
  replace('extension/dashboard.js',[
    ["const replayOnly = document.documentElement.hasAttribute('data-replay-only');","const replayOnly = true;"],
    ["function renderPlans() {",`const savedMode = el('select');
savedMode.id = 'saved-plan-mode';
for (const [id,label] of [['demo',tr('リプレイ','Replay')],['live',tr('実市場で保存','Saved in live mode')]]) {
  const option = el('option',label); option.value = id; savedMode.append(option);
}
const savedLabel = el('label',tr('保存時のモード','Mode when saved'));
savedLabel.append(savedMode);
$('plan-list').before(savedLabel);
savedMode.onchange = () => renderPlans();
function renderPlans() {`],
    ["const shown = contextPlans().sort((a, b) => b.time - a.time);","const shown = plans.filter(p => p.mode === savedMode.value && p.venue === $('venue').value).sort((a, b) => b.time - a.time);"],
    ["const box = el('article', undefined, 'plan-item');",`const box = el('article', undefined, 'plan-item');
    box.dataset.savedMode = p.mode;
    box.append(el('p', (p.mode === 'demo' ? tr('リプレイ','Replay') : tr('実市場で保存','Saved in live mode')) + ' · ' + venueNames[p.venue]));`],
    ["    box.append(button);\n    list.append(box);","    list.append(box);"],
  ]);
  write('extension/explanation-ui.js',`export function initExplanationSettings() {}
export function bindExplanationHistory() {}
export function mountExplanation() { return () => {}; }
`);
  write('extension/candle-news-settings.js','export function initCandleNewsSettings() {}\n');
  write('extension/explanation-endpoint.js','export const explanationOrigin = null;\n');
  // Keep only the beta key. The historical beta builder also granted a hosted
  // endpoint, which would undo the offline manifest when packing the second ZIP.
  replace('scripts/package.js',[
    ["                    manifest['optional_host_permissions'].append(origin + '/*')\n",''],
    ["                elif origin and name == 'explanation-endpoint.js':\n                    content = 'export const explanationOrigin = ' + json.dumps(origin) + ';'\n",''],
  ]);
  replace('scripts/check-release.mjs',[
    ["changed != {'manifest.json', 'explanation-endpoint.js'}","changed != {'manifest.json'}"],
    ["    expected['optional_host_permissions'].append(origin + '/*')\n",''],
    ["    if beta.read('explanation-endpoint.js').decode() != 'export const explanationOrigin = ' + json.dumps(origin) + ';':\n        sys.exit('Unexpected beta endpoint')\n",''],
  ]);
}

export function checkRollbackManifest(manifest) {
  assert.deepEqual(manifest.permissions,['storage']);
  assert.equal(manifest.content_security_policy?.extension_pages,policy);
  for(const field of ['content_scripts','host_permissions','optional_host_permissions','optional_permissions','externally_connectable','web_accessible_resources'])
    assert.ok(!(field in manifest),field+' in rollback manifest');
}

// No token is used. The violation event distinguishes the browser's CSP from
// offline networking, interception, DNS failures and a remote 403.
export async function checkRollbackNetwork(context,page) {
  const origins=['https://perp-atlas-explanations.perp-atlas.workers.dev','http://127.0.0.1:8787','https://mainnet-api1.bulk.trade'];
  for(const origin of origins) {
    const denial=await page.evaluate(async origin=>{
      const url=origin+'/rollback-permission-check';
      const timeout=AbortSignal.timeout(3000);
      const blocked=new Promise((resolve,reject)=>{
        const onViolation=e=>{
          if(e.effectiveDirective==='connect-src') resolve(new URL(e.blockedURI).origin);
        };
        document.addEventListener('securitypolicyviolation',onViolation,{signal:timeout});
        timeout.addEventListener('abort',()=>reject(Error('Missing browser CSP rejection')),{once:true});
      });
      const result=await fetch(url,{signal:timeout}).then(()=>true,()=>false);
      return {result,origin:await blocked};
    },origin);
    assert.deepEqual(denial,{result:false,origin});
  }
  // Each trading document is fulfilled by Playwright. The rollback extension
  // must not inject a panel or have authority to install a script into it.
  for(const target of ['https://app.bulk.trade/trade/SOL-USD','https://app.pacifica.fi/trade/SOL',
    'https://www.phoenix.trade/trade/SOL','https://jup.ag/perps/long/SOL','https://gmtrade.xyz/trade']) {
    const ticket=await context.newPage();
    try {
      await ticket.route(target,route=>route.fulfill({contentType:'text/html',body:'<main>Fixture ticket</main>'}));
      await ticket.goto(target);
      assert.equal(await ticket.locator('aside[aria-label="Perp Atlas"]').count(),0);
      const permitted=await page.evaluate(origin=>chrome.permissions.contains({origins:[origin+'/*']}),new URL(target).origin);
      assert.equal(permitted,false);
    } finally {await ticket.close();}
  }
}
