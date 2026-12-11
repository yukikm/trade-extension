// Offline extension acceptance. The live-tab settings are a synthetic local
// fixture. No order, wallet or network access is needed for historical replay.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const account = '11111111111111111111111111111111';
const storageKey = 'perp-atlas/guard-settings/' + JSON.stringify(['bulk', account, 0, 0]);
const record = {
  venue: 'bulk', version: 3, revision: 'fixture', savedAt: 1800000000000,
  config: { account, pdaIndex: 0, subaccount: 0, dailyLimit: '8', lossThreshold: '10', cooldownMs: 1800000, timeZone: 'UTC' },
};

function fixture() {
  const events = [];
  function trade(m, symbol, net, owner = account) {
    const fill = { venue: 'bulk', account: owner, symbol, type: 'fill', fee: '0', quantity: '1' };
    const time = Date.UTC(2026, 11, 5) + m * 60000;
    events.push({ ...fill, id: 'open' + m, time, side: 'buy', price: 100 });
    events.push({ ...fill, id: 'close' + m, time: time + 60000, side: 'sell', price: 100 + net });
  }
  trade(0, 'BTC', -10);
  trade(4, 'SOL', 3);
  trade(10, 'ETH', -9);
  trade(40, 'SOL', -2);
  trade(50, 'SOL', 1, 'another');
  return { version: 1, startsFlat: true, events };
}

(async () => {
  const context = await launchInstalled('ja-JP');
  try {
    const { manifest, worker } = await workerInfo(context, 'ja');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', error => errors.push(error.message));
    await context.route(/^https?:/, route => route.abort());
    const body = page.locator('#review-body'), panel = body.locator('details.guard-replay');
    const rows = panel.locator('table[data-guard-stats] tbody tr');
    const values = () => rows.evaluateAll(trs => trs.map(tr => Array.from(tr.cells, td => td.textContent.trim())));
    const field = name => panel.locator('input[name=' + name + ']');
    async function open() {
      await panel.locator(':scope > summary').press('Enter');
      await rows.first().waitFor();
    }
    await page.goto(dashboard + '?mode=demo#journal');
    await open();
    assert.deepEqual(await values(), [
      ['日次上限', '6', '$9.21', '$5.16', '+$8.84', '+$4.05', '0', '0', '42'],
      ['損失後の待機', '10', '$17.12', '$19.71', '+$2.20', '-$2.59', '0', '0', '38'],
      ['どちらか一方以上', '12', '$18.89', '$19.71', '+$3.96', '-$0.83', '0', '0', '36'],
    ]);
    assert.match(await panel.innerText(), /両条件に該当 4件/);
    assert.equal(await panel.getByRole('button', { name: 'この口座の保存条件を試す' }).count(), 0);
    await rows.last().getByRole('button').first().press('Enter');
    const positions = panel.locator('.guard-positions'), dates = positions.locator('tbody button');
    assert.equal(await dates.count(), 10);
    await positions.getByRole('button', { name: '次の10件' }).click();
    assert.equal(await dates.count(), 2);
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({ width, height: 900 });
      assert.ok(await panel.evaluate(el => el.scrollWidth <= el.clientWidth && document.documentElement.scrollWidth <= innerWidth),
        'replay should fit ' + width + 'px');
    }
    const stamp = (await dates.first().innerText()).slice(0, 16);
    await dates.first().press('Enter');
    await body.locator('.review-detail').waitFor();
    assert.ok((await body.locator('.review-detail').innerText()).includes(stamp));
    assert.equal(await dates.count(), 2, 'inspection preserves the second page of the breakdown');
    assert.equal(await rows.last().getByRole('button').first().getAttribute('aria-expanded'), 'true');
    await field('minutes').fill('0');
    assert.equal(await rows.count(), 0);
    assert.match(await panel.innerText(), /1〜1440分/);
    await field('lossThreshold').fill('');
    assert.equal(await rows.count(), 1);
    assert.ok(await field('minutes').isDisabled());
    await field('dailyLimit').fill('');
    assert.equal(await rows.count(), 0);
    await field('dailyLimit').fill('2');
    await field('timeZone').fill('invalid');
    assert.equal(await rows.count(), 0);
    await field('timeZone').fill('Asia/Tokyo');
    assert.equal(await rows.count(), 1);
    await worker.evaluate(([key, value]) => chrome.storage.local.set({ [key]: value }), [storageKey, record]);
    await page.goto(dashboard + '?venue=bulk#journal');
    await body.getByLabel('正規化済みの履歴JSON').setInputFiles({
      name: 'guard-replay.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture())),
    });
    await open();
    const load = panel.getByRole('button', { name: 'この口座の保存条件を試す' });
    await load.click();
    await panel.getByText(/保存時の条件 v3/).waitFor();
    assert.equal(await field('dailyLimit').inputValue(), '8');
    assert.equal(await field('minutes').inputValue(), '30');
    await body.getByLabel(/^銘柄/).selectOption('SOL');
    assert.deepEqual((await values()).map(r => r.slice(1, 5)), [
      ['2', '$2.00', '$3.00', '$0.00'], ['1', '$0.00', '$3.00', '-$2.00'], ['2', '$2.00', '$3.00', '$0.00'],
    ]);
    await field('dailyLimit').fill('25');
    assert.equal((await values())[0][1], '0');
    const side = body.getByLabel(/^方向/);
    await side.selectOption('short');
    assert.equal(await panel.count(), 0);
    await side.selectOption('');
    assert.equal(await field('dailyLimit').inputValue(), '25');
    assert.equal(await field('lossThreshold').inputValue(), '10');
    const select = body.locator('label').filter({ hasText: /^口座/ }).locator('select');
    await select.selectOption(JSON.stringify(['bulk', 'another', null, 'file']));
    assert.equal(await field('dailyLimit').inputValue(), '100');
    assert.equal(await load.count(), 0);
    assert.equal((await values())[2][1], '0');
    assert.deepEqual(await worker.evaluate(async key => (await chrome.storage.local.get(key))[key], storageKey), record);
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'en' }));
    await page.goto(dashboard + '?mode=demo#journal');
    await open();
    assert.match(await panel.innerText(), /Test safeguards on past trades/);
    assert.match(await panel.innerText(), /Both rules: 4/);
    await rows.first().getByRole('button').first().click();
    assert.doesNotMatch(await panel.innerText(), /[ぁ-んァ-ン一-龯]/);
    assert.deepEqual(errors, []);
    console.log('PASS historical safeguards, filters, saved rules, drill-down, mobile layout, English and Japanese');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
