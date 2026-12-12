// Exercise the installed extension on the wallet-disconnected Phoenix desktop ticket.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil, savedEntryOutcomes } = require('./extension-browser.cjs');

const url = 'https://www.phoenix.trade/SOL';
const usdAssumption = /1 USDC＝1 USDと仮定/;

async function estimate(panel, quantity, side, source, price) {
  const state = await pauseUntil(async () => {
    const row = await panel.observation();
    if (row?.ready && row.quantity === quantity && row.unit === 'SOL' && row.side === side &&
        row.entrySource === source && (price === undefined || row.entryPrice === price)) return row;
  }, 30000, [quantity, 'SOL', side, source].join(' ')).catch(async (error) => {
    const status = await panel.read((root) => ['size', 'status', 'market-info', 'field-info']
      .map((id) => root.getElementById(id).textContent).join(' / '));
    const dependency = source === 'market' ? ' 本番成行試算の確認には、期限内の公開約定または直近の確定5分足が必要です。' : '';
    throw Error(error.message + ' (' + status + ')' + dependency);
  });
  assert.ok(state.entryPrice > 0);
  const notional = quantity * state.entryPrice;
  assert.ok(Math.abs(notional - state.notional) < 0.011);
  assert.ok(Math.abs(notional / 2 - state.compareNotional) < 0.011);
  assert.ok(state.takeProfit > state.compareTakeProfit && state.compareTakeProfit > 0);
  assert.ok(state.stopLoss < state.compareStopLoss && state.compareStopLoss < 0);
  assert.equal(await panel.read((root) => root.getElementById('side').disabled), true);
  assert.match(await panel.read((root) => root.getElementById('basis').textContent), usdAssumption);
  return state;
}

async function checkHeld(panel, field, message) {
  await pauseUntil(() => panel.read((root, field, message) =>
    root.getElementById('save').disabled &&
    root.getElementById(field).textContent.includes(message) &&
    ['n1', 'n2', 't1', 's1', 't2', 's2'].every((id) => root.getElementById(id).textContent === '—'),
    field, message), 5000, message);
}

async function pickSize(panel, amount) {
  await panel.click('#pick-size');
  await amount.click();
}

async function verifySavedPlan(context, panel, state) {
  await panel.click('#save');
  await pauseUntil(() => panel.read((root) => root.getElementById('status').textContent.includes('保存しました')));
  const [dashboard] = await Promise.all([context.waitForEvent('page'), panel.click('#saved-plans')]);
  await dashboard.waitForURL('chrome-extension://**/dashboard.html*');
  const plan = dashboard.locator('.plan-item');
  await plan.waitFor();
  const text = await plan.innerText();
  assert.match(text, /Phoenix Perp · SOL ショート/);
  assert.match(text, /注文欄 2 SOL/);
  assert.match(text, /注文画面の指値欄/);
  assert.match(text, usdAssumption);
  assert.deepEqual(await savedEntryOutcomes(plan), [
    [state.takeProfit, state.compareTakeProfit], [state.stopLoss, state.compareStopLoss],
  ]);
}

async function main() {
  const context = await chromium.launchPersistentContext('', {
    ...launchOptions(true, process.env.HEADED !== '1'), locale: 'en-US',
  });
  try {
    const { manifest, worker } = await workerInfo(context);
    // The exchange ticket is English. These checks exercise the Japanese extension UI.
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'ja' }));
    const page = await context.newPage();
    const fromRoot = process.argv.includes('--from-root');
    const response = await page.goto(fromRoot ? new URL('/', url).href : url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    assert.ok(response?.ok(), 'Phoenix page unavailable: HTTP ' + response?.status());
    if (fromRoot) {
      const launcher = await panelDriver(page);
      await pauseUntil(() => launcher.read(root => root.querySelector('#unsupported a')?.checkVisibility()));
      await page.waitForLoadState('load');
      assert.equal(await page.locator('aside[aria-label="Perp Atlas"]').count(), 1);
      assert.equal(await launcher.read(root => root.querySelector('#unsupported a').href), url);
      await launcher.click('SOLの注文画面で連携する');
      await page.waitForURL(url, { waitUntil: 'domcontentloaded' });
      console.log('PASS Phoenix home page has a single panel and links to the SOL ticket.');
    }
    assert.equal(page.url(), url);
    const ticket = page.getByRole('tabpanel').filter({ has: page.getByRole('radio', { name: 'Long/Buy', exact: true }) });
    const amount = ticket.locator('input#order-size-input:visible');
    await amount.waitFor();
    await page.locator('[data-testid="market-selector-controls"]').getByRole('combobox').filter({ hasText: /^SOL\s*\d+(?:\.\d+)?x$/ }).waitFor();
    const unitToggle = ticket.locator('label[for="order-size-input"]:visible').locator('..');
    const sol = unitToggle.getByRole('button', { name: 'SOL', exact: true });
    const usdc = unitToggle.getByRole('button', { name: 'USDC', exact: true });
    await sol.waitFor();
    const panel = await panelDriver(page);
    assert.equal(await ticket.getByRole('tab', { name: 'Market', exact: true }).getAttribute('aria-selected'), 'true');
    const buy = ticket.getByRole('radio', { name: 'Long/Buy', exact: true });
    const sell = ticket.getByRole('radio', { name: 'Short/Sell', exact: true });
    assert.equal(await buy.getAttribute('aria-checked'), 'true');
    await pickSize(panel, amount);
    await amount.fill('1');
    const market = await estimate(panel, 1, 'long', 'market');
    const marketInfo = await panel.read((root) => root.getElementById('market-info').textContent);
    assert.match(marketInfo, /USDC \/ SOL · Phoenix Perp.*(?:約定値|5分足終値).*観測/);
    console.log('Market', marketInfo, JSON.stringify(market));

    await sol.click();
    await usdc.waitFor();
    await checkHeld(panel, 'size', '再選択');
    await pickSize(panel, amount);
    await checkHeld(panel, 'size', '数量欄をクリック');
    await page.keyboard.press('Escape');
    await usdc.click();
    await sol.waitFor();

    const limit = ticket.getByRole('tab', { name: 'Limit', exact: true });
    await limit.click();
    assert.equal(await limit.getAttribute('aria-selected'), 'true');
    const price = ticket.getByLabel('Limit Price', { exact: true });
    await price.fill('60');
    await pickSize(panel, amount);
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await price.click();
    await amount.fill('1');
    await estimate(panel, 1, 'long', 'field', 60);
    assert.match(await panel.read((root) => root.getElementById('field-info').textContent), /^60 USDC \/ SOL/);
    await sell.click();
    assert.equal(await sell.getAttribute('aria-checked'), 'true');
    await amount.fill('2');
    let state = await estimate(panel, 2, 'short', 'field', 60);
    // Limit entry at 60. Exit at 58.8 or 60.6 plus 2 bp, with 3.5 bp fees both ways.
    const outcomes = [2.29, 1.15, -1.31, -0.65];
    assert.deepEqual([state.takeProfit, state.compareTakeProfit, state.stopLoss, state.compareStopLoss], outcomes);

    const reduce = ticket.getByRole('checkbox', { name: 'Reduce Only', exact: true });
    assert.equal(await reduce.getAttribute('aria-checked'), 'false');
    if (await reduce.isEnabled()) {
      await reduce.click();
      assert.equal(await reduce.getAttribute('aria-checked'), 'true');
      await checkHeld(panel, 'status', '決済専用');
      await reduce.click();
      assert.equal(await reduce.getAttribute('aria-checked'), 'false');
      await amount.fill('2');
      await estimate(panel, 2, 'short', 'field', 60);
      console.log('Reduce Only の切替・保留を本番で確認。');
    } else {
      console.log('Reduce Only は未接続の本番画面で無効・オフ。オン時の本番確認は対象外。');
    }
    const exits = ticket.getByRole('checkbox', { name: 'Take Profit / Stop Loss', exact: true });
    assert.equal(await exits.getAttribute('aria-checked'), 'false');
    await exits.click();
    assert.equal(await exits.getAttribute('aria-checked'), 'true');
    await checkHeld(panel, 'status', 'TP/SL');
    await panel.click('#pick-price');
    const prompt = await panel.read((root) => root.getElementById('field-info').textContent);
    await ticket.getByLabel('TP Price', { exact: true }).click();
    assert.equal(await panel.read((root) => root.getElementById('field-info').textContent), prompt);
    await exits.click();
    assert.equal(await exits.getAttribute('aria-checked'), 'false');
    await price.click();
    state = await estimate(panel, 2, 'short', 'field', 60);
    await verifySavedPlan(context, panel, state);
    console.log('Limit', JSON.stringify(state));
    console.log('PASS Phoenix SOL 本番・拡張 v' + manifest.version + '：成行・指値、売買方向、USDC切替、TP/SL、計画の保存と再表示を確認。');
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error('Phoenix 本番受入を完了できませんでした。', error.message);
  process.exitCode = 1;
});
