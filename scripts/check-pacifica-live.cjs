// Run the installed extension against Pacifica's public, wallet-disconnected SOL ticket.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

const { observePublicRequests, assertMarketHold } = require('./pacifica-quote-check.cjs');

const url = 'https://app.pacifica.fi/trade/SOL';

async function estimate(panel, { quantity, unit, side, entrySource, price }) {
  const state = await pauseUntil(async () => {
    const row = await panel.observation();
    if (!row?.ready || row.quantity !== quantity || row.unit !== unit ||
        row.side !== side || row.entrySource !== entrySource) return null;
    if (price !== undefined && row.entryPrice !== price) return null;
    return row;
  }, 25000, [quantity, unit, side, entrySource].join(' ')).catch(async (error) => {
    const message = await panel.read((root) => root.getElementById('status').textContent);
    throw Error(error.message + ' (' + message + ') ' + JSON.stringify(await panel.observation()));
  });
  assert.ok(state.entryPrice > 0);
  const notional = unit === 'USD' ? quantity : quantity * state.entryPrice;
  assert.ok(Math.abs(notional - state.notional) <= 0.011);
  assert.ok(Math.abs(notional / 2 - state.compareNotional) <= 0.011);
  assert.ok(state.takeProfit > state.compareTakeProfit && state.compareTakeProfit > 0);
  assert.ok(state.stopLoss < state.compareStopLoss && state.compareStopLoss < 0);
  assert.equal(await panel.read((root) => root.getElementById('side').disabled), true);
  return state;
}

async function pickSize(panel, input, unit) {
  await panel.setUnit(unit);
  await panel.click('#pick-size');
  await input.click();
}

async function fillQuantity(input, quantity) {
  // After a market or direction change the native ticket can clear a just-entered amount.
  // Retry a cleared field once, and require the live input to retain the amount across renders.
  for (let attempt = 0; attempt < 2; attempt++) {
    await input.fill(String(quantity));
    let matchingReads = 0;
    try {
      return await pauseUntil(async () => {
        const actual = Number(await input.inputValue());
        matchingReads = actual === quantity ? matchingReads + 1 : 0;
        if (matchingReads >= 3) return actual;
      }, 2000, 'Pacifica native amount ' + quantity);
    } catch (error) {
      const observed = await input.inputValue();
      if (attempt === 1 || Number(observed) !== 0) {
        throw Error(error.message + ' (native input: ' + JSON.stringify(observed) + ')');
      }
    }
  }
}

async function checkPublicPrice(panel, terms, publicRequests) {
  const info = await pauseUntil(async () => {
    const snapshot = publicRequests();
    const state = await panel.read((root) => ({
      text: root.getElementById('market-info').textContent,
      saveDisabled: root.getElementById('save').disabled,
      now: Date.now(),
    }));
    if (state?.text.includes('Pacifica') && state.text.includes('USD / SOL')) return { ...state, priced: true };
    if (state?.text.includes('指値欄または想定入口価格で試算できます') && snapshot === publicRequests())
      return { ...state, snapshot, priced: false };
  }, 25000, 'Pacifica public quote or unavailable-price status');
  if (info.priced) {
    console.log('Market', info.text, JSON.stringify(await estimate(panel, terms)));
    return;
  }
  assert.equal(info.saveDisabled, true);
  await assertMarketHold(info.snapshot, info.now);
  console.log('Market 拡張が受け取った約定・確定足を照合し、価格の更新待ちと保存の保留を確認。');
}

async function checkHold(control, panel, input, expected, message) {
  assert.equal(await control.getAttribute('aria-checked'), 'false');
  await control.click();
  await pauseUntil(async () => await control.getAttribute('aria-checked') === 'true');
  await pauseUntil(() => panel.read((root, message) =>
    root.getElementById('save').disabled &&
    root.getElementById('t1').textContent === '—' &&
    root.getElementById('status').textContent.includes(message), message),
  5000, message);
  await control.click();
  await pauseUntil(async () => await control.getAttribute('aria-checked') === 'false');
  // On a disconnected account Pacifica can reset the quantity to zero when switching Reduce Only.
  if (Number(await input.inputValue()) !== expected.quantity) {
    assert.ok(Number(await input.inputValue()) === 0, 'Unexpected native quantity after switching order intent');
    assert.equal((await panel.observation()).ready, false);
    await fillQuantity(input, expected.quantity);
  }
  await estimate(panel, expected);
}

async function verifyPlan(context, panel, state) {
  await panel.click('#save');
  await pauseUntil(() => panel.read((root) => root.getElementById('status').textContent.includes('保存しました')));
  const [plans] = await Promise.all([context.waitForEvent('page'), panel.click('#saved-plans')]);
  await plans.waitForURL('chrome-extension://**/dashboard.html*');
  const plan = plans.locator('.plan-item');
  await plan.waitFor();
  assert.match(await plan.innerText(), /Pacifica · SOL ショート/);
  assert.match(await plan.innerText(), /120 USD/);
  const amounts = await plan.getByRole('table', { name: '保存時の条件付き損益（費用控除後）', exact: true }).locator('tbody tr').evaluateAll((rows) =>
    rows.map((r) => Array.from(r.cells).slice(1).map((c) =>
      Number(c.textContent.replace(/[$,\s]/g, '').replace('−', '-'))
    ))
  );
  assert.deepEqual(amounts, [
    [state.takeProfit, state.compareTakeProfit],
    [state.stopLoss, state.compareStopLoss],
  ]);
}

async function main() {
  const context = await chromium.launchPersistentContext('', {
    ...launchOptions(true, process.env.HEADED !== '1'),
    locale: 'en-US',
  });
  try {
    const { worker, manifest } = await workerInfo(context);
    // The exchange ticket is English. These checks exercise the Japanese extension UI.
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'ja' }));
    const publicRequests = observePublicRequests(context, worker);
    const page = await context.newPage();
    const response = await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 35000 });
    assert.ok(response?.ok(), 'Pacifica SOL trade page unavailable: HTTP ' + response?.status());
    assert.equal(new URL(page.url()).origin + new URL(page.url()).pathname, url);
    const panel = await panelDriver(page);
    const form = page.locator('#placeorder-section');
    const direction = form.locator('[data-segmented-control="direction"]');
    // During hydration the ticket briefly shows BTC at the same URL.
    await direction.getByRole('button', { name: 'Buy SOL', exact: true }).waitFor();
    const sell = direction.getByRole('button', { name: 'Sell SOL', exact: true });
    assert.equal(await sell.getAttribute('aria-pressed'), 'false');
    const amount = (unit) => form.getByPlaceholder('Amount', { exact: true })
      .locator('..').filter({ hasText: new RegExp('^' + unit + '$') }).getByPlaceholder('Amount');
    const sol = amount('SOL'), usd = amount('USD');
    await sol.waitFor();
    await usd.waitFor();

    await pickSize(panel, usd, 'SOL');
    assert.equal(await panel.read((root) => root.getElementById('size').textContent), '数量欄をクリック');
    assert.equal((await panel.observation()).ready, false);
    await page.keyboard.press('Escape');
    await pickSize(panel, sol, 'SOL');
    const market = { unit: 'SOL', quantity: await fillQuantity(sol, 0.5), side: 'long', entrySource: 'market' };
    await checkPublicPrice(panel, market, publicRequests);

    await form.getByRole('button', { name: 'Order Type: Market', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Limit', exact: true }).click();
    await form.getByRole('button', { name: 'Order Type: Limit', exact: true }).waitFor();
    const price = form.getByPlaceholder('Price', { exact: true });
    await price.fill('60');
    await pickSize(panel, sol, 'SOL');
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await price.click();
    const limit = { ...market, quantity: await fillQuantity(sol, 0.5), entrySource: 'field', price: 60 };
    console.log('Limit', JSON.stringify(await estimate(panel, limit)));

    await sell.click();
    await pauseUntil(async () => await sell.getAttribute('aria-pressed') === 'true');
    const short = { ...limit, quantity: await fillQuantity(sol, 1), side: 'short' };
    console.log('Limit', JSON.stringify(await estimate(panel, short)));
    const reduce = form.getByText('Reduce Only', { exact: true }).locator('..').getByRole('switch');
    await checkHold(reduce, panel, sol, short, '決済専用');
    const exits = form.getByRole('switch', { name: 'TP/SL', exact: true });
    await checkHold(exits, panel, sol, short, 'TP/SL');

    await pickSize(panel, usd, 'USD');
    await exits.click();
    const takeProfit = form.getByPlaceholder('TP Price', { exact: true });
    await takeProfit.waitFor();
    await panel.click('#pick-price');
    const pickerPrompt = await panel.read((root) => root.getElementById('field-info').textContent);
    await takeProfit.click();
    assert.equal(await panel.read((root) => root.getElementById('field-info').textContent), pickerPrompt);
    await exits.click();
    await takeProfit.waitFor({ state: 'hidden' });
    await sol.click();
    assert.equal(await panel.read((root) => root.getElementById('field-info').textContent), pickerPrompt);
    await price.click();
    for (const size of [60, 120]) {
      const quantity = await fillQuantity(usd, size);
      const terms = { quantity, unit: 'USD', side: 'short', entrySource: 'field', price: 60 };
      const state = await estimate(panel, terms);
      console.log('Limit', JSON.stringify(state));
      if (size === 120) await verifyPlan(context, panel, state);
    }
    console.log('PASS Pacifica SOL 本番・拡張 v' + manifest.version +
      '：SOLとUSD、売買方向、Reduce OnlyとTP/SL、指値、保存した2サイズの損益を確認。');
  } finally {
    await context.close();
  }
}

main().catch((error) => {
  console.error('Pacifica 本番受入を完了できませんでした。', error.message);
  process.exitCode = 1;
});
