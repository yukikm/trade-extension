// Synthetic Store CPI events only. The installed extension never needs an RPC
// account, a wallet or external permissions to exercise this import path.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const market = '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const authority = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const unit = 10n ** 20n;
function encode(bytes) {
  let value = BigInt('0x' + bytes.toString('hex')), result = '';
  while (value) {
    result = digits[Number(value % 58n)] + result;
    value /= 58n;
  }
  return result;
}

function tx(id, before, after, price, gross = 0n) {
  const slot = 100 + id;
  const wire = Buffer.alloc(1248);
  Buffer.from('e445a52e51cb9a1dbddb7fd34ee661ee', 'hex').copy(wire);
  const data = wire.subarray(16);
  function write(offset, n, size = 16) {
    n = BigInt.asUintN(size * 8, BigInt(n));
    for (let i = 0; i < size; i++, n >>= 8n) data[offset + i] = Number(n & 255n);
  }
  data[0] = 1 | (before < after ? 4 : 0);
  write(8, id, 8);
  for (let i = 0; i < 7; i++) data.fill(i, 16 + i * 32, 48 + i * 32);
  const pool = [...market].reduce((n, c) => 58n * n + BigInt(digits.indexOf(c)), 0n);
  Buffer.from(pool.toString(16).padStart(64, '0'), 'hex').copy(data, 80);
  write(240, Date.UTC(2026, 11, 1) / 1000 + 60 * id, 8);
  write(248, slot, 8);
  for (const [offset, trade, quantity] of [[256, before ? id - 1 : 0, before], [528, id, after]]) {
    write(offset, trade, 8);
    write(offset + 32, BigInt(quantity) * 10n ** 9n);
    write(offset + 64, BigInt(quantity) * 100n * unit);
  }
  write(944, 10n ** 14n);
  write(976, BigInt(price) * 10n ** 11n);
  write(1024, gross);
  write(1056, 10000n);
  return {
    version: 0, slot,
    transaction: { signatures: [encode(Buffer.alloc(64, id))], message: { accountKeys: [program, authority] } },
    meta: { err: null, innerInstructions: [{ index: 1, instructions: [
      { programIdIndex: 0, accounts: [1], data: encode(wire) },
    ] }] },
  };
}

(async () => {
  const context = await launchInstalled('ja-JP', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    context.setDefaultTimeout(9000);
    const errors = [];
    context.on('weberror', e => errors.push(e.error().message));
    await context.route(/^https?:/, route => route.abort());
    const { manifest } = await workerInfo(context);
    const page = await context.newPage();
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=gmtrade&symbol=SOL#journal');
    const body = page.locator('#review-body');
    const save = body.locator('[data-native-import="gmtrade"]');
    const records = [tx(1, 0, 2, 100), tx(2, 2, 1, 104, 4n * unit), tx(3, 1, 0, 102, 2n * unit + 1n), tx(4, 0, 2, 110)];
    const stored = () => page.evaluate(() => JSON.parse(localStorage.getItem('perp-review.history.v1')));
    await body.getByLabel('取引JSONを読み込む').setInputFiles({
      name: 'gmtrade.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(records)),
    });
    await save.waitFor();
    assert.equal(await stored(), null);
    await save.click();
    await body.getByText(/決済済み建玉を1件取り込み.*1件を除外/).waitFor();
    const first = await stored();
    assert.equal(first.events.length, 0);
    assert.equal(first.nativePositions.length, 1);
    const [p] = first.nativePositions;
    assert.equal(p.symbol, 'SOL');
    assert.equal(p.historySource, 'file');
    assert.equal(p.events.length, 3);
    assert.equal(p.netExact, null);
    assert.equal(p.costExact, null);
    assert.equal(p.grossExact, '6.00000000000000000001');
    assert.equal(p.afterCosts, '5.97000000000000000001');
    await save.click();
    await page.waitForFunction(rev => JSON.parse(localStorage.getItem('perp-review.history.v1')).revision !== rev, first.revision);
    assert.deepEqual((await stored()).nativePositions, first.nativePositions);
    const entry = body.getByRole('button', { name: '2026-12-01 00:03', exact: true });
    const detail = body.locator('.review-detail');
    async function checkDetail(en) {
      await entry.click();
      await detail.waitFor();
      assert.equal(await body.locator('.review-streaks, .exit-comparison').count(), 0);
      assert.equal(await body.getByRole('columnheader', { name: /純損益|net P&L/i }).count(), 0);
      assert.match(await detail.innerText(), en ? /Local transaction JSON/ : /ローカル取引JSON/);
      assert.match(await detail.innerText(), /\+\$6\.00/);
      assert.match(await detail.innerText(), /\$5\.97/);
      assert.match(await detail.innerText(), /2 SOL.*\$100\.00.*\$103\.00/);
      assert.match(await detail.innerText(), en ? /Net P&L is unavailable/ : /純損益は未確定/);
      const events = detail.locator('details').filter({ hasText: en ? 'Fill P&L' : '約定PnL' });
      assert.equal(await events.count(), 3);
      await events.nth(1).locator('summary').click();
      assert.match(await events.nth(1).innerText(), /1 SOL @ 104 USD/);
      if (en) assert.doesNotMatch(await detail.textContent(), /[ぁ-んァ-ヶ一-龥]/);
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px');
      }
    }
    await page.reload();
    await checkDetail(false);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
    await page.locator('html[lang="en"]').waitFor();
    await checkDetail(true);
    assert.deepEqual((await stored()).nativePositions, first.nativePositions);
    assert.deepEqual(errors, []);
    console.log('PASS GMTrade installed import, gross-only review, offline reload and English details');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
