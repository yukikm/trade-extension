// Synthetic Store CPI events only. The installed extension never needs an RPC
// account, a wallet or external permissions to exercise this import path.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const { tx, unit, program, authority, market } = require('./gmtrade-rpc-fixture.cjs');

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
    const stored = () => readJournal(page);
    await body.getByLabel('取引JSONを読み込む').setInputFiles({
      name: 'gmtrade.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(records)),
    });
    await save.waitFor();
    assert.equal((await stored()).revision, null);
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
    await page.waitForFunction(async rev => (await (await import('./review-history.js')).loadStoredHistory()).revision !== rev, first.revision);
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
    // A second fixture follows the finalized RPC import path for the same
    // position. Mock both permission and transport so no request can leave.
    await page.evaluate(({ records, position }) => {
      const rpc = 'https://api.mainnet-beta.solana.com';
      chrome.permissions.request = async ({ origins }) => origins.length === 1 && origins[0] === rpc + '/*';
      const original = window.fetch;
      window.fetch = async (url, init) => {
        if (url !== rpc) return original(url, init);
        const { method, params } = JSON.parse(init.body);
        if (method === 'getSignaturesForAddress' && params[0] === position && params[1].commitment === 'finalized')
          return Response.json({ result: [...records].reverse().map(row => ({
            signature: row.transaction.signatures[0], slot: row.slot, err: null,
          })) });
        if (method === 'getTransaction' && params[1].commitment === 'finalized')
          return Response.json({ result: records.find(row => row.transaction.signatures[0] === params[0]) });
        throw Error('Unexpected RPC method');
      };
    }, { records, position: p.position });
    const panel = save.locator('..');
    await panel.locator('select').first().selectOption('position');
    await panel.getByLabel('Position address', { exact: true }).fill(p.position);
    await panel.getByRole('button', { name: 'Load history', exact: true }).click();
    await save.click();
    await body.getByRole('columnheader', { name: 'Total trade net P&L', exact: true }).waitFor();
    const verified = (await stored()).nativePositions;
    assert.equal(verified.length, 1);
    assert.equal(verified[0].historySource, 'rpc');
    assert.equal(verified[0].tradeNetExact, '5.97000000000000000001');
    assert.equal(verified[0].tradeCostExact, '0.03');
    assert.equal(verified[0].netExact, null);
    const exits = body.locator('details.exit-comparison');
    await exits.locator(':scope > summary').click();
    await exits.getByText(/0 of 1 comparable/).waitFor();
    assert.match(await exits.innerText(), /latest 1,000 candles/);
    await exits.getByRole('button', { name: /Load missing reference candles/ }).waitFor();
    await exits.locator(':scope > summary').click();
    await page.reload();
    await entry.click();
    assert.match(await detail.innerText(), /Trade net P&L \+\$5\.97/);
    assert.match(await detail.innerText(), /Excludes builder, swap and network fees/);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
    await page.locator('html[lang="ja"]').waitFor();
    await body.getByRole('columnheader', { name: '取引純損益合計', exact: true }).waitFor();
    await entry.click();
    assert.match(await detail.innerText(), /取引純損益 \+\$5\.97/);
    assert.deepEqual((await stored()).nativePositions, verified);
    // Exercise incremental owner lookup separately. Only the newly closed
    // position should be offered for import, even on a repeated request.
    await page.evaluate(({ program, authority, market }) => {
      const endpoint = 'https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql';
      chrome.permissions.request = async ({ origins }) => origins.length === 1 &&
        origins[0] === new URL(endpoint).origin + '/*';
      const original = window.fetch;
      let reads = 0;
      window.fetch = async (url, init) => {
        if (url !== endpoint) return original(url, init);
        if (JSON.parse(init.body).variables.owner !== program) throw Error('Wrong account');
        const events = Array.from({ length: ++reads === 1 ? 2 : 4 }, (_, i) => {
          const open = i % 2 === 0, slot = 300 + i;
          return {
            id: String(slot).padStart(12, '0') + '-Abcde-000001-000000-000001',
            user: program, store: authority, position: program, order: authority, marketToken: market,
            ts: new Date(Date.UTC(2026, 11, 2, 0, i)).toISOString(), slot: String(slot),
            flags: open ? '5' : '1', tradeId: open ? '1' : '2',
            beforeTradeId: open ? '0' : '1', afterTradeId: open ? '1' : '2',
            beforeSizeInTokens: open ? '0' : '1000000000', afterSizeInTokens: open ? '1000000000' : '0',
            beforeSizeInUsd: open ? '0' : String(10n ** 22n), afterSizeInUsd: open ? String(10n ** 22n) : '0',
            executionPrice: '10000000000000', priceImpactValue: '0', priceImpactDiff: '0',
            pnlPnl: '0', pnlUncappedPnl: '0', pricesLongMin: '100000000000000', pricesLongMax: '100000000000000',
            pricesShortMin: '100000000000000', pricesShortMax: '100000000000000',
            feesOrderFeeForReceiverAmount: '10000', feesOrderFeeForPoolAmount: '0', feesLiquidationFeeAmount: '0',
            feesLiquidationFeeForReceiverAmount: '0', feesTotalBorrowingFeeAmount: '0',
            feesBorrowingFeeForReceiverAmount: '0', feesFundingFeeAmount: '0',
            feesClaimableFundingFeeLongTokenAmount: '0', feesClaimableFundingFeeShortTokenAmount: '0',
          };
        });
        return Response.json({ data: { tradeEvents: events.reverse() } });
      };
    }, { program, authority, market });
    await panel.getByLabel('公開口座アドレス').fill(program);
    const changes = panel.getByRole('button', { name: '新しい決済を照会', exact: true });
    assert.equal(await changes.isVisible(), false);
    await panel.getByRole('button', { name: '履歴を照会', exact: true }).click();
    await save.click();
    await changes.waitFor();
    await changes.click();
    await body.getByText(/前回の決済以降/).waitFor();
    assert.equal((await stored()).nativePositions.length, 2);
    await save.click();
    await page.waitForFunction(async () => (await (await import('./review-history.js')).loadStoredHistory()).nativePositions.length === 3);
    await changes.click();
    await body.getByText(/新しい決済はありません/).waitFor();
    assert.equal(await save.isVisible(), false);
    assert.equal((await stored()).nativePositions.length, 3);
    assert.deepEqual(errors, []);
    console.log('PASS GMTrade file, verified RPC trade costs, offline bilingual review and incremental indexer import');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
