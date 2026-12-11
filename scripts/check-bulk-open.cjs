// Installed MV3 extension in a disposable profile. All HTTP responses are local
// fixtures, including both account snapshots bracketing the history read.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const owner = '11111111111111111111111111111111';
const symbol = 'SOL-USD';
const start = Date.UTC(2026, 11, 1);
const nano = (slot) => String(BigInt(start + slot * 1000) * 1000000n);
const plan = {
  id: 'bulk-split-plan', mode: 'live', dataMode: 'live-order', venue: 'bulk', account: owner,
  symbol: 'SOL', side: 'long', time: start + 5000, savedAt: start + 5000, inputUnit: 'SOL', inputValue: 2,
  notional: 26, entryPrice: 13, takeProfitPrice: 15, stopLossPrice: 12,
  holdMinutes: 15, feeBps: 100, slippageBps: 0, carryBpsPerHour: 0,
  exits: { takeProfit: 3.44, stopLoss: -2.5 },
};
const fills = [
  [1, true, '1', '10', 'prior'],
  [3, false, '1', '12', 'prior-close'],
  [6, true, '0.25', '12', 'split'],
  [7, true, '0.75', '14', 'split'],
  [9, false, '1', '16.5', 'close'],
].map(([slot, isBuy, amount, price, orderIdTaker]) => ({
  slot, sequence: 1, timestamp: nano(slot), iso: false, symbol, taker: owner,
  isBuy, amount, price, fee: slot === 9 ? '-0.04' : '-0.02', orderIdTaker,
}));
const positions = [
  [1, 3, '10', '12', '2', '-0.04', '0'],
  [6, 9, '13.5', '16.5', '3', '-0.08', '-0.02'],
].map(([first, closeSlot, avgOpenPrice, avgClosePrice, realizedPnl, fees, funding]) => ({
  owner, iso: false, symbol, openTime: nano(first), closeTime: nano(closeSlot), closeSlot,
  sequence: 1, totalVolume: '2', quantity: '1', avgOpenPrice, avgClosePrice, realizedPnl, fees, funding,
}));
const funding = { owner, iso: false, symbol, slot: 8, sequence: 1, timestamp: nano(8), payment: '-0.02' };

async function readAccount(page) {
  await page.locator('summary', { hasText: 'BULK 公開アドレスで履歴を読む' }).click();
  await page.getByLabel('Solana公開アドレス').fill(owner);
  await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
  const sync = page.getByRole('button', { name: '約定・資金調達を照合して取引レビューに取り込む' });
  await sync.waitFor();
  return sync;
}

async function showOpen(page) {
  const body = page.locator('#review-body');
  await body.getByLabel('期間').selectOption('open');
  await body.getByText(/取込時点で保有中 1件/).waitFor();
  await body.locator('.review-table button').first().click();
  const detail = body.locator('.review-detail');
  const fills = detail.locator('table').first().locator('tbody tr');
  await fills.nth(1).waitFor();
  assert.deepEqual(await fills.evaluateAll(rows => rows.map(row => row.cells[1].textContent)), ['0.25 SOL', '0.75 SOL']);
  return detail;
}

async function verifyOpenLink(detail) {
  const comparison = detail.locator('.review-comparison');
  await comparison.getByText(/本人が照合した注文 split ／ 計画 bulk-split-plan/).waitFor();
  assert.match(await comparison.innerText(), /入口 · 2約定/);
  assert.match(await comparison.innerText(), /未確認 1 SOL/);
  assert.match(await comparison.innerText(), /保有中のため/);
  assert.equal(await comparison.getByText('純損益差').count(), 0);
  const rows = comparison.locator('tbody tr');
  assert.deepEqual(await rows.nth(0).locator('td').allTextContents(), ['数量（SOL）', '2', '1', '-1']);
  assert.deepEqual(await rows.nth(2).locator('td').allTextContents(),
    ['入口価格 / 加重平均', '$13.00', '$13.50', '+$0.50']);
}

(async () => {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    const url = 'chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL#journal';
    let closed = false, reads = 0, snapshotMode = 'complete';
    const errors = [];
    await context.route('https://**/*', async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.origin !== 'https://mainnet-api1.bulk.trade') return route.abort();
      if (url.pathname === '/api/v1/exchangeInfo')
        return route.fulfill({ json: [{ symbol, sizeDecimals: 3, sizeIncrement: '0.001' }] });
      if (url.pathname !== '/api/v1/account') return route.abort();
      const { user, type } = request.postDataJSON();
      assert.equal(user, owner);
      if (type === 'fullAccount') {
        reads++;
        if (snapshotMode === 'unavailable') return route.fulfill({ status: 503 });
        const current = closed ? [] : [{ symbol, iso: false, size: '1', price: '13.5' }];
        if (snapshotMode === 'missing-fills')
          current.push({ symbol: 'HYPE-USD', iso: false, size: '1', price: '20' });
        return route.fulfill({ json: [{ fullAccount: { kind: 'MasterEOA', owner, positions: current } }] });
      }
      const data = {
        fills: closed ? fills : fills.slice(0, -1),
        positions: closed ? positions : positions.slice(0, 1),
        fundingHistory: closed ? [{ ...funding, slot: 5, timestamp: nano(5), symbol: 'HYPE-USD' }, funding] : snapshotMode === 'missing-fills'
          ? [{ ...funding, slot: 5, timestamp: nano(5), symbol: 'HYPE-USD' }] : [],
      }[type];
      if (type === 'fills' && snapshotMode === 'off-grid')
        data[1] = { ...data[1], amount: '1.0004' };
      const endSlot = closed ? 10 : 7;
      return route.fulfill({ json: {
        data, page: { startSlot: 0, endSlot, asOfSlot: endSlot, coverage: 'complete', hasMore: false, nextCursor: null },
      } });
    });
    async function journal() {
      const page = await context.newPage();
      page.on('pageerror', (error) => errors.push(error.message));
      page.setDefaultTimeout(9000);
      await page.goto(url);
      await page.getByText(/取得できませんでした/).first().waitFor();
      return page;
    }

    const initial = await journal();
    await initial.evaluate(async (plan) => (await import('./storage.js')).addPlan(plan), plan);
    await initial.close();
    const page = await journal();
    const sync = await readAccount(page);
    const stale = await sync.elementHandle();
    const account = page.getByLabel('Solana公開アドレス');
    await account.fill('So11111111111111111111111111111111111111112');
    await sync.waitFor({ state: 'detached' });
    await stale.evaluate(button => button.click());
    await page.getByText(/アドレスが変わりました/).waitFor();
    assert.equal(reads, 0);
    await account.fill(owner);
    await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
    await sync.click();
    await page.getByText(/保有中 1 \/ 1件を照合/).waitFor();
    assert.equal(reads, 2);
    snapshotMode = 'missing-fills';
    // A completed scan can only be committed once. Start a fresh scan
    // for each source change before verifying the new account snapshot.
    await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
    await sync.waitFor();
    await sync.click();
    await page.getByText(/保有中 1 \/ 2件を照合。.*残り1件（HYPE-USD）.*保留/).waitFor();
    await page.getByText(/建玉への帰属が未確認の資金調達は口座明細に記録.*保留.*HYPE-USD/).waitFor();
    snapshotMode = 'off-grid';
    // A completed scan can only be committed once. Start a fresh scan
    // for each source change before verifying the new account snapshot.
    await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
    await sync.waitFor();
    await sync.click();
    await page.getByText(/今回取り込める照合済みの建玉はありません。.*約定数量.*最小単位.*SOL-USD/).waitFor();
    snapshotMode = 'unavailable';
    // A completed scan can only be committed once. Start a fresh scan
    // for each source change before verifying the new account snapshot.
    await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
    await sync.waitFor();
    await sync.click();
    const unknown = page.getByText(/保有中の総件数は不明.*SOL-USD.*保留/);
    await unknown.waitFor();
    assert.doesNotMatch(await unknown.innerText(), /保有中 \d+ \/ \d+/);
    snapshotMode = 'complete';
    await page.getByRole('button', { name: '履歴を取得', exact: true }).click();
    await sync.click();
    await page.getByText(/全件照合で保存済みの明細1件を再確認できません。元の履歴を維持しました/).waitFor();
    const detail = await showOpen(page);
    assert.match(await detail.getByLabel('入口の注文ID').locator('option[value="split"]').innerText(), /split .* 2約定/);
    await detail.getByLabel('入口の注文ID').selectOption('split');
    await detail.getByLabel('保存済みの計画').selectOption(plan.id);
    await detail.getByRole('button', { name: 'この注文と計画を照合して保存' }).click();
    await verifyOpenLink(detail);
    await page.close();

    const reopened = await journal();
    await verifyOpenLink(await showOpen(reopened));
    const finalSync = await readAccount(reopened);
    await reopened.getByText(/BULK決済済み建玉 1件/).waitFor();
    closed = true;
    await finalSync.click();
    await reopened.getByText(/2 \/ 2件の決済済み建玉を照合/).waitFor();
    assert.equal(await reopened.getByText(/BULK決済済み建玉 2件/).count(), 1);
    const body = reopened.locator('#review-body');
    await body.getByText(/決済済み 2件 .* 保有中 0件/).waitFor();
    await body.getByLabel('注文計画').selectOption('照合あり');
    await body.locator('.review-table button').click();
    const comparison = body.locator('.review-comparison');
    assert.match(await comparison.innerText(), /本人が照合した注文 split ／ 計画 bulk-split-plan/);
    // 1 SOL filled at 13.50, closed at 16.50. Fees 0.08 + funding 0.02 = 0.10.
    // Compare the actual 2.90 net against the original 2 SOL plan, without rescaling.
    assert.match(await comparison.innerText(), /費用合計 \$0\.10 .* 実現純損益 \$2\.90/);
    const scenarios = comparison.locator('table').filter({ hasText: '純損益差' }).locator('tbody tr');
    assert.deepEqual(await scenarios.nth(0).locator('td').allTextContents(),
      ['利確', '$15.00', '$0.56', '-$0.46', '$3.44', '-$0.54']);
    assert.deepEqual(await scenarios.nth(1).locator('td').allTextContents(),
      ['損切', '$12.00', '$0.50', '-$0.40', '-$2.50', '+$5.40']);
    const impacts = comparison.locator('.review-attribution tbody tr');
    assert.deepEqual(await impacts.evaluateAll(rows => rows.map(row => [...row.cells].map(cell => cell.textContent))), [
      ['数量', '-$2.00', '+$1.00'],
      ['入口価格', '-$0.50', '-$0.50'],
      ['出口価格', '+$1.50', '+$4.50'],
      ['費用', '+$0.46', '+$0.40'],
      ['決済集計・丸めの差', '$0.00', '$0.00'],
      ['純損益差', '-$0.54', '+$5.40'],
    ]);
    assert.deepEqual(errors, []);
    console.log('PASS installed BULK split order, saved link, tab restart, settlement and plan differences');
  } finally {
    await context.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
