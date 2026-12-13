// Offline fixtures for the isolated-world market reader. No exchange or wallet calls.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

const phoenix = ticker => `<div data-testid="market-selector-controls"><button role="combobox">${ticker} 12.5x</button></div>`;
const pacifica = (buy, sell = buy) => `<section id="placeorder-section">
  <div role="group" data-segmented-control="direction">
    <button aria-pressed="true">Buy ${buy}</button><button aria-pressed="false">Sell ${sell}</button>
  </div></section>`;
const screens = [
  ['bulk', 'https://app.bulk.trade/trade', '1000PEPE', '<h1>1000PEPE-USD</h1>'],
  ['phoenix', 'https://www.phoenix.trade/', 'NEW.V2', phoenix('NEW.v2')],
  ['jupiter', 'https://jup.ag/perps/long/USDC', 'NEW-MARKET', `<aside id="perps-market-sidebar">
    <button aria-current="false" aria-label="Select BTC market">BTC</button>
    <button aria-current="true" aria-label="Select NEW-MARKET market">Position</button></aside>`],
  ['gmtrade', 'https://gmtrade.xyz/trade', 'INDEX_ONE', `<div class="trade-header"><div class="market-selector">
    <span class="token-symbol">INDEX_ONE / USD [ WETH-USDC ]</span></div></div>`],
  ['pacifica', 'https://app.pacifica.fi/trade', 'KBONK', pacifica('kBONK')],
];

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage({ offline: true });
    for (const file of ['history-market.js', 'live-direction.js'])
      await page.addScriptTag({ path: path.join(extension, file) });
    const check = async (venue, url, html, expected, history = expected) => {
      await page.setContent(html);
      const actual = await page.evaluate(([venue, url]) => {
        const reader = PerpAtlasHistoryMarket;
        return [reader.selected(venue, url), reader.current(venue, url), reader.current(venue, url, null),
          reader.current(venue, url, 'FALLBACK')];
      }, [venue, url]);
      assert.deepEqual(actual, [expected, history, expected ?? null, expected === undefined ? 'FALLBACK' : expected], html);
    };
    for (const [venue, url, symbol, html] of screens) {
      await check(venue, url + '?symbol=SOL#BTC', html, symbol);
      assert.equal(await page.evaluate(url => PerpAtlasHistoryMarket.nativeSymbol(url), url), null);
    }

    const url = 'https://www.phoenix.trade/BTC';
    const noise = ['hidden', 'inert', 'aria-hidden="true"', 'style="opacity:0"', 'role="option"',
      'role="listbox"', 'role="menu"', 'role="row"', 'role="dialog"', 'aria-label="Switch account"',
      'contenteditable="true"'].map(attr => `<div ${attr}>${phoenix('OTHER')}</div>`).join('');
    await check('phoenix', url, noise, undefined, 'BTC');
    await check('phoenix', url, noise + phoenix('HYPE'), 'HYPE');
    await check('phoenix', url, '<h1>NEW-PERP</h1>', 'NEW');
    await check('phoenix', url, '<h1>OTHER-USD</h1>' + phoenix('HYPE'), 'HYPE');
    await check('phoenix', url, '<h1>NEW-PERP</h1><h1>OTHER-USD</h1>', null);
    await check('phoenix', url, phoenix('HYPE') + phoenix('ZEC'), null);
    await check('phoenix', url, phoenix('INVALID..SYMBOL'), null);
    await check('phoenix', 'https://www.phoenix.trade/docs', phoenix('HYPE'), null);
    await check('bulk', url, '<h1>OTHER-USD</h1>', null);
    await check('bulk', 'https://app.bulk.trade/trade/OLD-USD',
      '<div data-market-selector><button role="option">UNSELECTED</button></div>' +
      '<input data-market-selector value="INPUT"><h1>Order book</h1>', undefined, 'OLD');

    const pac = 'https://app.pacifica.fi/trade/SOL';
    const menu = '<button class="cursor-pointer" aria-haspopup="menu" aria-expanded="false">Cross</button>';
    await check('pacifica', pac, menu, undefined, 'SOL');
    await check('pacifica', pac, menu + pacifica('1000PEPE'), '1000PEPE');
    await check('pacifica', pac, pacifica('PEPE', '1000PEPE'), null);
    await check('pacifica', pac, pacifica('PEPE') + '<button data-market-selector>1000PEPE</button>', null);
    await check('pacifica', pac, '<button data-market-selector>HYPE/USDC</button>', null);
    await check('pacifica', pac, pacifica('HYPE_SPOT'), null);
    await check('pacifica', pac, '<section aria-label="Spot">' + pacifica('HYPE') + '</section>', null);
    console.log('PASS screen market selection across five venues, conflicts, exclusions and fallback');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
