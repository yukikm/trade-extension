// Isolated Chromium pages use the normal settings controls and local settings service.
// Exchange responses are fixtures. No extension installation or network access is required.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

async function checkVenue(browser, venue, service) {
  const account = '11111111111111111111111111111111';
  const page = await browser.newPage();
  const requests = [];
  try {
    const url = 'https://fixture.invalid/' + venue;
    await page.route('**/*', route => route.request().url() === url
      ? route.fulfill({contentType:'text/html', body:'<main></main>'}) : route.abort());
    await page.exposeFunction('guardRequest', async msg => {
      if (msg.type === 'live-guard-settings') {
        if (msg.operation === 'list') return {ok:true, records:await service.list(venue)};
        const record = msg.operation === 'read' ? await service.read(venue, msg) : await service.write(venue, msg);
        return {ok:true, record};
      }
      assert.equal(msg.type, 'live-guard');
      requests.push(msg);
      return {ok:true, account, symbol:'SOL', ruleRevision:msg.ruleRevision, rules:[], observedAt:Date.now(), validUntil:Date.now()+5000};
    });
    async function open() {
      await page.goto(url);
      for (const file of ['history-market.js','order-decision.js','guard-settings-ui.js','live-guard-ui.js'])
        await page.addScriptTag({path:path.resolve(__dirname,'../extension',file)});
      await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
      await page.evaluate(venue => {
        chrome.runtime = {connect:window.fixtureGuardConnect, sendMessage:guardRequest};
        chrome.storage = {onChanged:{addListener() {}, removeListener() {}}};
        PerpAtlasGuard.mount({container:document.querySelector('main'), venue, active:()=>true, getOrder:()=>null});
      }, venue);
      await page.getByText('損失額の通知と口座設定', {exact:true}).click();
    }
    await open();
    const basis = page.getByLabel('日次上限の集計方法');
    const native = ['gmtrade','phoenix'].includes(venue);
    const legacy = native ? 'closed-positions' : '';
    assert.equal(await basis.inputValue(), legacy);
    await page.getByLabel('取引口座の公開アドレス').fill(account);
    await page.getByLabel(native ? '当日決済分の損失上限（USD）' : '日次損失上限（USD）').fill('4');
    await page.getByRole('button',{name:'この端末に条件を保存'}).click();
    await page.getByText('この端末に保存しました（v1）。').waitFor();
    await basis.selectOption('posted-cashflows');
    assert.equal(await page.getByLabel('計上日基準の損失上限（USD）').inputValue(), '4');
    await page.getByRole('button',{name:'この端末に条件を保存'}).click();
    await page.getByText(/受払の計上日による上限 4 USD/).waitFor();
    await page.getByRole('button',{name:'変更を確定する'}).click();
    await page.getByText('この端末に保存しました（v2）。').waitFor();
    await open();
    await page.getByRole('button',{name:'保存した口座を選ぶ'}).click();
    await page.getByLabel('保存した休止ルールの口座').selectOption('0');
    assert.equal(await basis.inputValue(), 'posted-cashflows');
    assert.deepEqual(requests, []);
    await page.getByRole('button',{name:'このタブで有効にする'}).click();
    await page.waitForFunction(()=>document.querySelector('summary').textContent.includes('v2'));
    assert.equal(requests[0].dailyBasis, 'posted-cashflows');
    assert.equal(requests[0].ruleVersion, 2);
  } finally { await page.close(); }
}
(async () => {
  const {createGuardSettings} = await import('../extension/guard-settings.js');
  const data = new Map();
  const service = createGuardSettings(() => ({
    getKeys:async () => [...data.keys()],
    get:async keys => Object.fromEntries([].concat(keys).filter(k=>data.has(k)).map(k=>[k,data.get(k)])),
    set:async items => Object.entries(items).forEach(([key,value])=>data.set(key,structuredClone(value))),
  }));
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) await checkVenue(browser, venue, service);
    console.log('PASS posting-day settings in all five venues: explicit selection, revision, reload and per-tab activation.');
  } finally { await browser.close(); }
})().catch(error=>{ console.error(error); process.exitCode=1; });
