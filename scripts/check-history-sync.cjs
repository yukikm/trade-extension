// Installed extension, local exchange responses only. No wallet or external request.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const owner = '11111111111111111111111111111111';
const other = 'So11111111111111111111111111111111111111112';
const time = Date.UTC(2026, 11, 1);
const nano = slot => String(BigInt(time + slot) * 1_000_000n);
const symbol = 'SOL-USD';
const history = page => page.evaluate(() => JSON.parse(localStorage.getItem('perp-review.history.v1')));

async function verify(venue) {
  const bulk = venue === 'bulk';
  const context = await launchInstalled(bulk ? 'ja-JP' : 'en-US');
  try {
    const { manifest } = await workerInfo(context);
    const errors = [], reads = [];
    let end = 2, partial = false, paused;
    let entered;
    const pending = new Promise(resolve => { entered = resolve; });
    await context.route('https://**/*', async route => {
      const request = route.request(), url = new URL(request.url());
      const rows = [1, 2, 3, 4].filter(id => id <= end);
      if (bulk && url.origin === 'https://mainnet-api1.bulk.trade') {
        if (url.pathname.endsWith('/exchangeInfo'))
          return route.fulfill({ json: [{ symbol, sizeDecimals: 3, sizeIncrement: '0.001' }] });
        if (!url.pathname.endsWith('/account')) return route.abort();
        const body = request.postDataJSON();
        reads.push(body);
        assert.equal(body.user, owner);
        const { type, startSlot = 0 } = body;
        if (type === 'fullAccount') return route.fulfill({ json: [{ fullAccount: { kind: 'MasterEOA', owner, positions: [] } }] });
        const data = type === 'positions' ? rows.filter(slot => slot % 2 === 0).map(closeSlot => ({
          symbol, owner, iso: false, closeSlot, sequence: 1, quantity: '1', totalVolume: '2',
          openTime: nano(closeSlot - 1), closeTime: nano(closeSlot), avgOpenPrice: '10', avgClosePrice: '12',
          realizedPnl: '2', fees: '-0.02', funding: '0',
        })) : type === 'fills' ? rows.filter(slot => slot >= startSlot).map(slot => ({
          symbol, slot, sequence: 1, iso: false, taker: owner, amount: '1', timestamp: nano(slot),
          price: slot % 2 ? '10' : '12', isBuy: slot % 2 === 1, fee: '-0.01', reasonCode: 0,
        })) : [];
        if (type === 'fills' && paused) { entered(); await paused; }
        return route.fulfill({ status: partial && type === 'fills' ? 206 : 200, json: {
          data, page: { startSlot, endSlot: end, asOfSlot: end, coverage: 'complete', hasMore: false },
        } });
      }
      if (!bulk && url.origin === 'https://api.pacifica.fi') {
        const path = url.pathname, start = Number(url.searchParams.get('start_time'));
        if (path.endsWith('/info')) return route.fulfill({ json: { success: true, data: [{symbol:'SOL',instrument_type:'perpetual'}] } });
        if (url.searchParams.get('account') !== owner) return route.abort();
        reads.push({ path, start });
        const fills = path.endsWith('/trades/history');
        const data = fills ? rows.filter(id => time + id >= start).map(id => ({
          symbol: 'SOL', history_id: id, order_id: id, amount: '1', price: id % 2 ? '10' : '12', fee: '0.01',
          side: id % 2 ? 'open_long' : 'close_long', created_at: time + id,
        })) : [];
        return route.fulfill({ status: partial && fills ? 206 : 200, json: { success: true, data, has_more: false } });
      }
      return route.abort();
    });
    const url = 'chrome-extension://' + manifest.id + '/dashboard.html?venue=' + venue + '&symbol=SOL#journal';
    const page = await context.newPage();
    page.on('pageerror', e => errors.push(e.message));
    page.setDefaultTimeout(9000);
    const input = page.getByLabel(bulk ? 'Solana公開アドレス' : 'Public Solana address');
    const delta = page.getByRole('button', { name: bulk ? '差分を照合して取り込む' : 'Verify and import updates' });
    const open = async () => {
      if (page.url() === url) await page.reload();
      else await page.goto(url);
      await page.locator('summary', { hasText: bulk ? 'BULK 公開アドレスで履歴を読む' : 'Pacifica · Look up history' }).click();
      await input.fill(owner);
    };
    await open();
    assert.equal(await delta.count(), 0);
    await page.getByRole('button', { name: bulk ? '履歴を取得' : 'Load history', exact: true }).click();
    if (bulk) await page.getByRole('button', { name: /約定・資金調達を照合して/ }).click();
    await delta.waitFor();
    const first = await history(page);
    assert.equal(first.events.length, 2);
    assert.equal(first.syncPoints[0].count, 2);
    await input.fill(other);
    assert.equal(await delta.count(), 0);
    assert.equal(await page.getByText(bulk ? /件の決済済み建玉を照合し/ : /Records imported/).count(), 0);
    if (bulk) assert.equal(await page.getByRole('button', { name: /約定・資金調達を照合して/ }).count(), 0);
    await open();
    await delta.waitFor();
    reads.length = 0;
    end = 4;
    await delta.click();
    await page.getByText(bulk ? /差分を反映しました（追加2件）/ : /Updates verified. New records: 2/).waitFor();
    assert.ok(bulk ? reads.some(r => r.type === 'fills' && r.startSlot === 2) :
      reads.some(r => r.path.endsWith('/trades/history') && r.start === time + 2));
    const updated = await history(page);
    assert.equal(updated.events.length, 4);
    assert.deepEqual(updated.events.slice(0, 2), first.events);
    assert.notEqual(updated.revision, first.revision);
    partial = true;
    await delta.click();
    await page.getByText(bulk ? /差分の連続性を確認できません/ : /Partial Pacifica response/).waitFor();
    assert.deepEqual(await history(page), updated);
    if (bulk) {
      await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
      await page.getByRole('button', { name: /約定・資金調達を照合して/ }).click();
      await page.getByText(/BULKの応答が一部しか届いていません/).waitFor();
      assert.deepEqual(await history(page), updated);
    }
    partial = false;
    let resume;
    if (bulk) {
      paused = new Promise(resolve => { resume = resolve; });
      await delta.click();
      await pending;
    }
    page.once('dialog', d => d.accept());
    await page.getByRole('button', { name: bulk ? '表示口座の履歴を消去' : 'Delete this account’s history' }).click();
    await page.getByText(bulk ? /口座の取込履歴を削除しました/ : /Deleted the imported account history/).waitFor();
    resume?.();
    await open();
    assert.equal(await delta.count(), 0);
    const cleared = await history(page);
    assert.deepEqual(cleared.events, []);
    assert.deepEqual(cleared.syncPoints, []);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
}
(async () => {
  await verify('bulk');
  await verify('pacifica');
  console.log('PASS manual BULK and Pacifica updates, overlap, restart, partial response and deletion');
})().catch(error => { console.error(error); process.exitCode = 1; });
