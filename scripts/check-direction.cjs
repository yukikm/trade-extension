// DOM semantics regression, without loading a venue or requesting an account.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');

async function main() {
  const executablePath =
    process.env.CHROMIUM_PATH || [chromium.executablePath(), '/usr/bin/chromium'].find(fs.existsSync);
  const browser = await chromium.launch({ executablePath, headless: true });
  try {
    const page = await browser.newPage();
    const input = '<input id="qty" name="qty" type="number" aria-label="Order quantity">';
    const radio =
      '<label><input name="side" type="radio" checked>Buy / Long</label><label><input name="side" type="radio">Sell / Short</label>';
    const tab =
      '<div role="tablist" aria-label="Order side"><button type="button" role="tab" aria-selected="false">Long</button><button type="button" role="tab" aria-selected="true">Short</button></div>';
    const selected = () => page.evaluate(() => PerpAtlasDirection.read(document.querySelector('#qty')));
    async function check(html, expected) {
      await page.setContent(html);
      await page.addScriptTag({ path: path.resolve(__dirname, '../extension/live-direction.js') });
      assert.equal(await selected(), expected);
    }
    await check('<form>' + input + radio + '</form>', 'long');
    await page.getByRole('radio', { name: 'Sell / Short' }).check();
    assert.equal(await selected(), 'short');
    await check('<form>' + input + tab + '</form>', 'short');
    await check('<form>' + input + '</form><form>' + tab + '</form>', null);
    await check('<form>' + input + radio + tab + '</form>', null);
    await check('<form>' + input + tab.replace('Order side', 'Positions') + '</form>', null);
    await check('<form>' + input + '<section aria-label="Positions">' + tab + '</section></form>', null);
    await check('<form>' + input + '<button>Buy</button><button>Sell</button></form>', null);
    await check(
      '<form>' + input + tab.replace('aria-selected="false"', 'aria-selected="true"') + '</form>',
      null
    );
    await check('<form>' + input + tab.replace('aria-selected="true"', '') + '</form>', null);
    await check('<form>' + input + tab.replace('Short', 'Sell / Long') + '</form>', null);
    await check('<form>' + input + '<div hidden>' + tab + '</div></form>', null);
    await check(
      '<fieldset>' +
        input +
        '<div role="group" aria-label="売買方向"><button type="button" aria-pressed="true">ロング</button><button type="button" aria-pressed="false">ショート</button></div></fieldset>',
      'long'
    );
    const closing = () => page.evaluate(() => PerpAtlasDirection.isClosing(document.querySelector('#qty')));
    const reduce = '<div><button role="switch" aria-checked="true"></button><span>Reduce Only</span></div>';
    await check('<form>' + input + reduce + '</form>', null);
    assert.equal(await closing(), true);
    await page.getByRole('switch').evaluate((el) => el.setAttribute('aria-checked', 'false'));
    assert.equal(await closing(), false);
    await check('<form>' + input + '</form><form>' + reduce + '</form>', null);
    assert.equal(await closing(), false);
    await check('<form>' + input + '<div hidden>' + reduce + '</div></form>', null);
    assert.equal(await closing(), false);
    const closeTab = '<button role="tab" aria-selected="true">Close</button>';
    const purposeTabs = '<div role="tablist" aria-label="Order purpose">' +
      '<button role="tab" aria-selected="false">Open</button>' + closeTab + '</div>';
    async function checkPurpose(markup, expected) {
      await check('<form>' + markup + '</form>', null);
      assert.equal(await closing(), expected, markup);
    }
    await checkPurpose(input + '<div role="tablist">' + closeTab + '</div>', true);
    await checkPurpose(input + purposeTabs.replace(' aria-label="Order purpose"', ''), true);
    await checkPurpose(input + '<div role="tablist" aria-label="Position history">' + closeTab + '</div>', false);
    await checkPurpose(input + '<section aria-label="History">' + purposeTabs + '</section>', false);
    await checkPurpose(input + '<section aria-label="History">' + reduce + '</section>', false);
    await checkPurpose(input + purposeTabs, true);
    await checkPurpose(input + '<fieldset><legend>Order options</legend>' + reduce + '</fieldset>', true);
    await checkPurpose(input + '<section aria-label="Order entry">' + purposeTabs + '</section>', true);
    await checkPurpose(input + '<fieldset><legend>注文区分</legend><label><input type="radio" checked>決済</label></fieldset>', true);
    await checkPurpose(input + purposeTabs.replace('true">Close', 'false">Close'), false);
    await checkPurpose(input + '<div role="group" aria-label="Order purpose"><button aria-pressed="true">Open</button><span>Close</span></div>', false);
    const linkedTab = '<div role="tablist">' + closeTab.replace('aria-selected', 'aria-controls="close-pane" aria-selected') + '</div>';
    await checkPurpose(linkedTab + '<div role="tabpanel" id="close-pane">' + input + '</div>', true);
    await checkPurpose(input + linkedTab + '<div role="tabpanel" id="close-pane">History</div>', false);
    const pacificaTicket = `<div id="placeorder-section">
      <div role="group" data-segmented-control="direction">
        <button type="button" aria-pressed="true">Buy SOL</button>
        <button type="button" aria-pressed="false">Sell SOL</button>
      </div>
      <button aria-haspopup="menu" aria-label="Order Type: Market">Market</button>
      ${input}
      <div><button role="switch" aria-checked="false"></button>
        <input aria-hidden="true" type="checkbox"><span>Reduce Only</span></div>
      <div><button role="switch" aria-checked="false" aria-label="TP/SL"></button><span>TP/SL</span></div>
    </div>`;
    await page.route('https://app.pacifica.fi/**', (route) => route.fulfill({ body: pacificaTicket, contentType: 'text/html' }));
    await page.goto('https://app.pacifica.fi/trade/SOL');
    await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
    await page.addScriptTag({ path: path.resolve(__dirname, '../extension/live-direction.js') });
    const order = () => page.evaluate(() => PerpAtlasDirection.pacificaOrder(document.querySelector('#qty')));
    assert.deepEqual(await order(), { status: 'bound', side: 'long', mode: 'Market' });
    await page.setContent(pacificaTicket.replace('true">Buy', 'false">Buy').replace('false">Sell', 'true">Sell')
      .replaceAll('Market', 'Limit'));
    assert.deepEqual(await order(), { status: 'bound', side: 'short', mode: 'Limit' });
    for (const html of [
      pacificaTicket.replace('false">Sell', 'true">Sell'),
      pacificaTicket.replace('Reduce Only', 'Other switch'),
      pacificaTicket.replace('aria-checked="false"', 'aria-checked="mixed"'),
      pacificaTicket.replace('aria-checked="false" aria-label="TP/SL"', 'aria-checked="true" aria-label="TP/SL"'),
      pacificaTicket.replaceAll('Market', 'Stop Limit'),
      pacificaTicket.replace('Order Type: Market', 'Order Type: TWAP'),
      pacificaTicket.replace(input, '<dialog open>' + input + '</dialog>'),
      pacificaTicket.replace('data-segmented-control="direction"', 'data-segmented-control="period"'),
    ]) {
      await page.setContent(html);
      assert.equal((await order()).status, 'held', html);
    }
    await page.setContent(pacificaTicket.replaceAll(' SOL', ' BTC'));
    assert.equal((await order()).status, 'lost');
    await page.setContent(pacificaTicket + pacificaTicket.replace('id="qty"', 'id="otherQty"'));
    assert.equal((await order()).status, 'held');
    await page.locator('#otherQty').evaluate((node) => node.closest('#placeorder-section').hidden = true);
    assert.deepEqual(await order(), { status: 'bound', side: 'long', mode: 'Market' });
    await page.setContent(pacificaTicket.replace('aria-checked="false"', 'aria-checked="true"'));
    assert.equal((await order()).status, 'closing');
    await page.setContent(pacificaTicket);
    await page.evaluate(() => history.pushState({}, '', '/trade/SOL-USDC'));
    assert.equal((await order()).status, 'held');
    console.log(
      'PASS  Native and ARIA order side selection, form isolation, ambiguity, hidden controls, fallback.'
    );
  } finally {
    await browser.close();
  }
}
main().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
