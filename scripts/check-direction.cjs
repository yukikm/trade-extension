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
