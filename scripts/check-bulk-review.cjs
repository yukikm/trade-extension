// Read an explicitly supplied public account and compare the installed extension's
// journal with BULK's own closed-position records, in an ephemeral browser profile.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, pauseUntil } = require('./extension-browser.cjs');

const net = (row) => Number(row.realizedPnl) + Number(row.fees) + Number(row.funding);
const usd = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'USD' });
const side = (row) => Number(row.quantity) > 0 ? 'long' : 'short';

async function run() {
  const owner = process.env.BULK_ACCOUNT;
  if (!owner) throw Error('Set BULK_ACCOUNT to the public account to check.');
  const ctx = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(ctx);
    const page = await ctx.newPage();
    page.setDefaultTimeout(18000);
    const native = new Map();
    const settlements = [];
    page.on('response', (response) => {
      const req = response.request();
      if (req.url() !== 'https://mainnet-api1.bulk.trade/api/v1/account' || req.method() !== 'POST' ||
          req.postDataJSON()?.type !== 'positions' || !response.ok()) return;
      settlements.push(response);
    });
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    // Let the first market request complete before typing into the review, which is redrawn on source changes.
    await pauseUntil(async () => !(await page.locator('#status').innerText()).includes('取得しています'), 25000, 'market loaded');
    const reader = page.locator('details').filter({ has: page.locator('summary', { hasText: 'BULK 公開アドレスで履歴を読む' }) }).last();
    await reader.locator('summary').first().click();
    await reader.getByLabel('Solana公開アドレス').fill(owner);
    await reader.getByRole('button', { name: '履歴を取得', exact: true }).click();
    const sync = reader.getByRole('button', { name: '約定・資金調達を照合して取引レビューに取り込む' });
    await sync.waitFor();
    settlements.length = 0; // Compare only the import snapshot, not the earlier preview.
    await sync.click();
    await pauseUntil(async () => {
      // A separate status reports page progress during a resumable import.
      const message = (await reader.getByRole('status').allTextContents()).join('\n');
      if (message.includes('明細を取り込みました')) return true;
      if (/できません|ありません|失敗|上限/.test(message)) throw Error(message);
      return false;
    }, 60000, 'import');
    for (const response of settlements) {
      const { data } = JSON.parse(await response.text(), (key, value, context) =>
        key === 'closeTime' && typeof value === 'number' ? context.source : value);
      for (const row of data) native.set(JSON.stringify([row.symbol, row.isoPubkey, row.closeSlot, row.sequence]), row);
    }
    const body = page.locator('#review-body');
    const choice = (name) => body.locator('label').filter({ hasText: new RegExp('^' + name) }).locator('select');
    const lanes = await choice('口座').locator('option').evaluateAll((rows) => rows.map((r) => r.value));
    assert.ok(lanes.length, 'No rendered account options after import. ' + (await body.innerText()).split('\n').filter((line) => /件|失敗|できません|口座|実績/.test(line)).join(' ').replace(/[1-9A-HJ-NP-Za-km-z]{32,44}/g, '[account]').slice(-700));
    const stats = body.locator('.review-table').filter({ has: page.getByRole('columnheader', { name: '該当', exact: true }) });
    const countAndNet = async (rows) => {
      const cells = stats.locator('tbody td');
      assert.equal(await cells.nth(0).innerText(), rows.length + '件');
      const total = rows.reduce((sum, row) => sum + net(row), 0);
      if (rows.length) assert.equal(await cells.nth(1).innerText(), usd.format(total));
    };
    let totalClosed = 0;
    for (const lane of lanes) {
      await choice('口座').selectOption(lane);
      await choice('期間').selectOption('all');
      const [, , subaccount] = JSON.parse(lane);
      const symbols = await choice('銘柄').locator('option').evaluateAll((items) => items.map((o) => o.value).filter(Boolean));
      const rows = [...native.values()].filter((r) => (r.isoPubkey ?? null) === subaccount && symbols.includes(r.symbol));
      await countAndNet(rows);
      await choice('期間').selectOption('100');
      await countAndNet(rows.toSorted((a, b) => Number(BigInt(b.closeTime) - BigInt(a.closeTime))).slice(0, 100));
      await choice('期間').selectOption('all');
      totalClosed += rows.length;
      for (const direction of ['long', 'short']) {
        await choice('方向').selectOption(direction);
        await countAndNet(rows.filter((r) => side(r) === direction));
      }
      await choice('方向').selectOption('');
      for (const symbol of symbols) {
        await choice('銘柄').selectOption(symbol);
        await countAndNet(rows.filter((r) => r.symbol === symbol));
      }
      await choice('銘柄').selectOption('');
      if (process.argv.includes('--spot')) {
        const fetchSpot = body.getByRole('button', { name: /過去の.*現物足を取得/ });
        let stalled = 0;
        while (await fetchSpot.count()) {
          await fetchSpot.click();
          const cancel = body.getByRole('button', {name:'現物足の照会を中断'});
          while (await cancel.count()) {
            const last = await body.locator('[data-spot-progress]').textContent();
            await page.waitForFunction(previous => document.querySelector('[data-spot-progress]')?.textContent !== previous,
              last, {timeout:160000});
          }
          if (await fetchSpot.count()) {
            const message = await body.locator('.review-status').allTextContents();
            if (!message.some(line => line.includes('429'))) throw Error('現物足の照会に失敗しました。');
            const report = message.find(line => line.includes('429'));
            stalled = /現物足の照会 0\//.test(report) ? stalled + 1 : 0;
            if (stalled >= 5) throw Error('公開現物APIの制限により照合を完了できません。');
            console.log('Public spot API temporarily rate-limited.', report);
            await new Promise(resolve => setTimeout(resolve, 31000));
          }
        }
        const stats = /対象期間 (\d+)件 ／ 現物足照合 (\d+)件 ／ 出来高比較 (\d+)件/.exec(await body.innerText());
        assert.ok(stats, 'Expected separate candle and volume counts');
        const [inScope, price, volume] = stats.slice(1).map(Number);
        assert.equal(inScope, rows.length);
        assert.ok(volume <= price && price <= inScope);
        console.log('Verified spot in journal:', {inScope, price, volume});
      }
      const details = body.locator('table').filter({ has: page.getByRole('columnheader', { name: '決済 UTC', exact: true }) });
      await details.getByRole('button').first().click();
      const detail = body.locator('.review-detail');
      assert.match(await detail.innerText(), /新規/);
      assert.match(await detail.innerText(), /決済/);
      assert.match(await detail.innerText(), /注文時の計画と約定/);
      await detail.getByLabel('出口を試す保有時間').selectOption('30');
      const compare = body.locator('details').filter({ has: page.locator('summary', { hasText: '直前に決済した取引の勝敗別に比較' }) }).last();
      await compare.locator('summary').click();
      assert.match(await compare.innerText(), /利益の後/);
      assert.match(await compare.innerText(), /損失の後/);
    }
    assert.ok(totalClosed > 0 && totalClosed <= native.size, 'Expected one or more independently verified closed positions');
    const recordCounts = await page.evaluate(async () => {
      const saved = await (await import('./review-history.js')).loadStoredHistory();
      return { fills: saved.events.filter((e) => e.type === 'fill').length,
        funding: saved.events.filter((e) => e.type === 'funding').length,
        savedCloses: saved.events.filter(e => e.settlement).length,
        limitedCloses: saved.events.filter(e => e.settlement?.coverageLimited).length,
        syncPoints: saved.syncPoints.length };
    });
    assert.equal(recordCounts.savedCloses, totalClosed);
    assert.ok((await reader.getByRole('status').allTextContents()).some(message =>
      message.startsWith(totalClosed + ' / ' + native.size + '件の決済済み建玉')));
    const summary = { nativeClosures: native.size, importedClosures: totalClosed, ...recordCounts,
      subaccounts: lanes.length };
    console.log('Verified journal against exchange:', JSON.stringify(summary));
    await page.reload();
    await page.locator('#review-body .review-table').first().waitFor();
    if (recordCounts.limitedCloses === totalClosed) {
      await body.getByText(/取得期間の網羅性は未確認です/).waitFor();
      assert.equal(recordCounts.syncPoints, 0);
    }
    await page.getByRole('button', { name: '注文前分析', exact: true }).click();
    const similar = page.locator('#similar');
    for (let attempt = 0; ; attempt++) {
      const state = await pauseUntil(async () => {
        const status = await page.locator('#status').innerText();
        if (status.includes('取得できませんでした')) return status;
        return (await similar.isEnabled()) && 'ready';
      }, 25000, 'a public SOL candle');
      if (state === 'ready') break;
      if (!state.includes('429') || attempt === 2) throw Error(state);
      await new Promise(resolve => setTimeout(resolve, 31000));
      await page.locator('#reload').click();
    }
    await similar.click();
    const filter = body.getByLabel('選択足との比較');
    assert.equal(await filter.inputValue(), 'on');
    assert.match(await body.innerText(), /決済締切 .*UTC/);
    await filter.selectOption('off');
    assert.equal(await filter.inputValue(), 'off');
    console.log('Verified persistence, plan comparison and similar-trade controls.');
  } finally { await ctx.close(); }
}
run().catch((error) => { console.error(error.message); process.exitCode = 1; });
