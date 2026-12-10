// Installed extension, three isolated tabs, synthetic public keys and blocked
// network. Verify that persisted settings do not persist permission to query.
const assert = require('node:assert/strict');
const {mkdtemp, rm} = require('node:fs/promises');
const {tmpdir} = require('node:os');
const path = require('node:path');
const {chromium} = require('playwright');
const {launchOptions, workerInfo, panelDriver, pauseUntil} = require('./extension-browser.cjs');
const account = '11111111111111111111111111111111';
const other = '11111111111111111111111111111112';
const venue = 'https://gmtrade.xyz/trade/SOL-USD';
const save = 'この端末に条件を保存', apply = 'このタブで有効にする';
async function open(profile) {
  const options = launchOptions(true);
  options.args.push('--host-resolver-rules=MAP * ~NOTFOUND');
  const browser = await chromium.launchPersistentContext(profile, options);
  await browser.route('https://**/*', route =>
    route.request().url() === venue ? route.fulfill({contentType:'text/html',body:'<main>Fixture</main>'}) : route.abort());
  const {worker} = await workerInfo(browser);
  await worker.evaluate(() => {
    globalThis.observedGuardScopes = [];
    // Use an empty, authorized indexer fixture. No requests leave this profile.
    chrome.permissions.contains = async ({ origins }) => origins[0] === 'https://gmx-solana-sqd.squids.live/*';
    globalThis.fetch = async url => {
      if (new URL(url).hostname !== 'gmx-solana-sqd.squids.live') throw Error('Network disabled');
      return Response.json({data:{tradeEvents:[]}});
    };
    chrome.runtime.onMessage.addListener((m,sender) => {
      if (m.type === 'live-guard') observedGuardScopes.push([sender.tab.id, m.account, m.ruleVersion]);
    });
  });
  return {browser, worker};
}
async function tab(browser) {
  const page = await browser.newPage();
  await page.goto(venue);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const driver = await panelDriver(page);
  await pauseUntil(() => driver.read(root => {
    const details = [...root.querySelectorAll('details')].find(el=>el.querySelector('summary')?.textContent === '休止ルール');
    if (!details) return false;
    details.open = true;
    return true;
  }));
  function field(label, value) {
    return driver.read((root,label,value) => {
      const input = [...root.querySelectorAll('label')].find(l=>l.textContent === label)?.querySelector('input');
      if (!input) throw Error('field ' + label);
      input.value = value;
      input.dispatchEvent(new Event('input',{bubbles:true}));
    },label,value);
  }
  const includes = (str) => driver.read((root,text) => root.textContent.includes(text),str);
  const seen = (str) => pauseUntil(() => includes(str), 6000, str);
  async function load() {
    await driver.click('保存した口座を選ぶ');
    await pauseUntil(() => driver.read(root=>{
      const select = root.querySelector('[aria-label="保存した休止ルールの口座"]');
      if (select?.options.length !== 2 || select.hidden) return false;
      select.value = '0';
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return true;
    }));
  }
  return {...driver, field, seen, load, page};
}
async function main() {
  const profile = await mkdtemp(path.join(tmpdir(),'perp-atlas-guard-settings-'));
  let state;
  try {
    state = await open(profile);
    const {browser,worker} = state;
    const reads = () => worker.evaluate(()=>observedGuardScopes);
    const a = await tab(browser), b = await tab(browser), c = await tab(browser);
    await a.field('取引口座の公開アドレス', account);
    await a.field('待機を始める決済損失（USD）', '100');
    await a.click(save);
    await a.seen('保存しました（v1）');
    await b.load();
    assert.deepEqual(await reads(), [], 'saving and loading may only use local storage');
    await a.click(apply);
    await a.seen(' · v1');
    await c.field('取引口座の公開アドレス', other);
    await c.field('待機を始める決済損失（USD）', '250');
    await c.click(apply);
    await pauseUntil(async () => (await reads()).some(([,key])=>key === other));
    await b.field('待機を始める決済損失（USD）', '150');
    await b.click(save);
    await b.seen('100 USD');
    assert.deepEqual((await reads()).filter(([,key,v])=>key === account && v !== 1), []);
    await b.click('変更を確定する');
    await a.seen(' · v2');
    const first = await reads();
    assert.equal(new Set(first.filter(([,key])=>key === account).map(([id])=>id)).size, 1,
      'editor tab has no consent to look up the account');
    assert.ok(first.filter(([,key])=>key === other).every(([, ,v])=>v == null));
    const peer = await tab(browser);
    await peer.load();
    await peer.click(apply);
    await peer.seen(' · v2');
    const originalTab = first.find(([, key]) => key === account)[0];
    const issuer = await pauseUntil(async () =>
      (await reads()).find(([id, key, version]) => id !== originalTab && key === account && version === 2)?.[0],
      6000, 'the second activated tab to request guard evidence');
    await worker.evaluate(async ({issuer, account}) => {
      const [request] = await chrome.scripting.executeScript({
        target:{tabId:issuer},
        func:account => chrome.runtime.sendMessage({type:'live-guard-invalidate', path:location.pathname,
          account, pdaIndex:0, subaccount:0}),
        args:[account],
      });
      if (!request.result?.ok) throw Error('The account invalidation was not delivered.');
    }, {issuer, account});
    await a.seen('注文操作後の口座状態を再確認');
    assert.equal(await b.read(root => root.textContent.includes('注文操作後の口座状態を再確認')), false);
    assert.equal(await c.read(root => root.textContent.includes('注文操作後の口座状態を再確認')), false);
    await b.field('待機を始める決済損失（USD）', '');
    await b.click(save);
    await b.click('変更を確定する');
    await a.seen('両方とも無効');
    await b.field('待機を始める決済損失（USD）', '125');
    await b.click(save);
    await b.click('変更を確定する');
    await a.seen(' · v4');
    await browser.close();
    state = await open(profile);
    const fresh = await tab(state.browser);
    await fresh.load();
    await fresh.seen('（v4）の条件を読み込みました');
    assert.deepEqual(await state.worker.evaluate(()=>observedGuardScopes), []);
    const d = await tab(state.browser);
    await fresh.click(apply);
    await fresh.seen(' · v4');
    await d.load();
    await d.click('保存条件を削除');
    await d.click('削除を確定する');
    await fresh.seen('照会を終了しました');
    assert.deepEqual(await state.worker.evaluate(async ()=>(await chrome.storage.local.getKeys()).filter(key=>key.includes('guard-settings'))), []);
    console.log('PASS installed saved guard rules: explicit per-tab consent, exact account scope, revision propagation, disable/enable, restart and deletion.');
  } finally {
    await state?.browser.close();
    await rm(profile,{recursive:true, force:true});
  }
}
main().catch(error=>{ console.error(error); process.exitCode = 1; });
