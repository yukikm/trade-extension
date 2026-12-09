// Use the real disconnected SOL/USD ticket and the installed extension.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

async function main() {
  const context = await chromium.launchPersistentContext('', { ...launchOptions(true), locale: 'en-US' });
  try {
    const { manifest, worker } = await workerInfo(context);
    // The exchange ticket is English. These checks exercise the Japanese extension UI.
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'ja' }));
    const page = await context.newPage();
    const response = await page.goto('https://gmtrade.xyz/trade/SOL-USD', { waitUntil: 'domcontentloaded' });
    assert.ok(response.ok());
    const form = page.locator('.tradeBox-exchangeForm:visible');
    const size = form.locator('.tradeBox-exchangeForm-sizeInputCom input');
    const margin = form.locator('.tradeBox-exchangeForm-payInputCom input');
    const unitControl = form.locator('.item-select--sizeUnit');
    await size.waitFor();
    await page.locator('.market-selector .token-symbol').filter({ hasText: /^SOL\/USD\[USDC-USDC\]$/ }).waitFor();
    await form.locator('.tabSelected').filter({ hasText: /^Long$/ }).waitFor();
    assert.equal((await unitControl.innerText()).trim(), 'USD');
    const panel = await panelDriver(page);
    await panel.setUnit('USD');
    await panel.click('#pick-size');
    await margin.click();
    assert.equal(await panel.read((root) => root.getElementById('save').disabled), true);
    await size.click();
    const estimate = async (unit, value, side, entrySource) => pauseUntil(async () => {
      const row = await panel.observation();
      if (row?.ready && row.unit === unit && row.quantity === value && row.side === side && row.entrySource === entrySource) return row;
    }, 20000, [unit, value, side, entrySource].join(' ')).catch(async (error) => {
      const status = await panel.read((root) => ['size', 'status', 'field-info', 'market-info']
        .map((id) => root.getElementById(id).textContent).join(' / '));
      throw Error(error.message + ': ' + status);
    });
    await size.fill('120');
    const market = await estimate('USD', 120, 'long', 'market');
    assert.equal(market.notional, 120);
    assert.equal(market.compareNotional, 60);
    const marketInfo = await panel.read((root) => root.getElementById('market-info').textContent);
    assert.match(marketInfo, /GMTrade.*(?:オラクル|参照価格足)/);
    console.log(marketInfo);

    await unitControl.click();
    await pauseUntil(async () => (await unitControl.innerText()).trim() === 'SOL');
    await pauseUntil(() => panel.read((root) => root.getElementById('save').disabled));
    await panel.setUnit('SOL');
    await form.locator('.trade-type-tab').filter({ hasText: /^Limit$/ }).click();
    await form.locator('.tab').filter({ hasText: /^Short$/ }).click();
    const price = form.locator('.tradeBox-exchangeForm-priceInputCom input');
    await price.fill('60');
    await panel.click('#pick-size');
    await size.click();
    await size.fill('2');
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await price.click();
    const limit = await estimate('SOL', 2, 'short', 'field');
    assert.equal(limit.entryPrice, 60);
    assert.deepEqual([limit.notional, limit.compareNotional, limit.takeProfit, limit.stopLoss], [120, 60, 2.27, -1.33]);
    const exits = form.locator('.profitLoss .toggle-switch');
    await exits.click();
    await pauseUntil(() => panel.read((root) => root.getElementById('save').disabled &&
      root.getElementById('status').textContent.includes('TP/SL')));
    await exits.click();
    await estimate('SOL', 2, 'short', 'field');
    await panel.click('#save');
    await pauseUntil(() => panel.read((root) => root.getElementById('status').textContent.includes('保存しました')));
    const [dashboard] = await Promise.all([context.waitForEvent('page'), panel.click('#saved-plans')]);
    await dashboard.waitForURL('chrome-extension://**/dashboard.html*');
    const saved = dashboard.locator('.plan-item').first();
    await saved.waitFor();
    assert.match(await saved.innerText(), /GMTrade · SOL ショート/);
    assert.match(await saved.innerText(), /注文欄 2 SOL/);
    console.log('PASS GMTrade SOL/USD: installed extension v' + manifest.version + ', Market, Limit, units, direction, TP/SL, saved plan');
  } finally {
    await context.close();
  }
}
main().catch((error) => { console.error(error); process.exitCode = 1; });
