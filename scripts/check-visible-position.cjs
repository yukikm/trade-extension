// Disconnected venue fixtures. No wallet, account API or order operation.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const { bulkHistory } = require('./check-click-rows.cjs');

const header = ['Market','Side','Size','Entry Price','Mark Price'];
const values = ['SOL-USD','Short','2 SOL','110','105'];
const holding = { side:'short', quantity:'2', basis:'110', basisQuote:'USD' };
const expected = { ...holding,mark:'105' };
const table = (cells = values, headers = header, label = 'Positions') =>
  '<table aria-label="' + label + '"><thead><tr><th>' + headers.join('</th><th>') + '</th></tr></thead>' +
  '<tbody><tr><td>' + cells.join('</td><td>') + '</td></tr></tbody></table>';
const grid = (role, cells) => '<div role="row">' +
  cells.map(value => '<div role="' + role + '">' + value + '</div>').join('') + '</div>';
const divs = cells => '<div class="grid"><div>' + cells.join('</div><div>') + '</div></div>';

function bulkGrid(size, market = 'SOL-USD') {
  const labels = ['マーケット','数量','ポジション価値','エントリー価格','マーク価格','損益 (ROE%)','清算価格','マージン','資金調達','利確/損切'];
  const cells = [market,size,'$210.00','$110','$105','+$10 (12%)','$151','20x','$0','—'];
  return '<div class="w-full"><div class="sticky"><div><div class="flex">' +
    labels.map(label => '<div><div><h3>' + label + '</h3></div></div>').join('') + '</div></div></div>' +
    '<div><div><div><div><div class="group flex"><div>' + cells.join('</div><div>') + '</div></div></div></div></div></div></div>';
}

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ path:path.join(extension,'history-market.js') });
    await page.addScriptTag({ path:path.join(extension,'click-rows.js') });
    const read = (venue = 'bulk', symbol = 'SOL') =>
      page.evaluate(args => PerpAtlasRows.visiblePosition(...args), [venue,symbol]);
    const check = async (html, want, venue, symbol) => {
      await page.setContent(html);
      assert.deepEqual(await read(venue,symbol), want, html);
    };
    for (const venue of ['bulk','jupiter','gmtrade','phoenix','pacifica']) {
      const basisQuote = ['phoenix','pacifica'].includes(venue) ? 'USDC' : 'USD';
      await check(table(), { ...expected, basisQuote }, venue);
      await check(table(['SOL','Short','2 SOL','110 USD','105 USD']), expected, venue);
      await check(table(['SOL','Short','2 SOL','110 USDC','105 USDC']), { ...expected,basisQuote:'USDC' }, venue);
      await check(table(['SOL','Short','2 SOL','110 USD','105 USDC']), holding, venue);
    }
    assert.equal(await read('other'), null);
    assert.equal(await read('bulk', null), null);
    assert.equal(await read('bulk','BTC'), null);
    await check('<div role="grid" aria-label="保有中の建玉（1）">' +
      grid('columnheader',['銘柄','保有方向','保有数量 (SOL)','平均建値 (USDC)']) +
      grid('gridcell',['SOL-PERP','ロング','1.000000000000000001','1,234.5600']) + '</div>',
      { side:'long', quantity:'1.000000000000000001', basis:'1234.5600', basisQuote:'USDC' }, 'phoenix');
    await check(table(['SOL Long 5x','2 SOL','$250','120.20 / 120.80','125','+$9 (+8%)','$18','<button>Close</button>'],
      ['Token ↑','Size','Position Value','Entry / Breakeven Price','Mark Price','PnL (ROI%)','Realized PnL','Exits'], ''),
      { side:'long',quantity:'2',basis:'120.20',basisQuote:'USDC',mark:'125' }, 'pacifica');
    await check('<section><div>' + divs(['Position','Value (Ex. Fees)','Entry / Mark Price','Liq. Price','Size','Collateral','TP / SL','Close All']) +
      '</div><div>' + divs(['SOL 2x Long','$500','$123.42<br>$125','$80.50','<span>4 SOL</span>','$250','—','']) +
      '</div></section>', { side:'long',quantity:'4',basis:'123.42',basisQuote:'USD',mark:'125' }, 'jupiter');
    await check(table(['ETH Short 3x','$1,200.50','$300','$450','$2,200','2,170.1','$2,901','—'],
      ['POSITION','SIZE','NET VALUE','COLLATERAL','ENTRY PRICE','MARK PRICE','LIQ.PRICE','TP/SL'], ''), null, 'gmtrade','ETH');
    await check(table(['1000PEPE Long','100,000 1000PEPE','0.00001'], ['Token','Size','Entry']), {
      side:'long',quantity:'100000',basis:'0.00001',basisQuote:'USD' }, 'bulk','1000PEPE');
    assert.equal(await read('bulk','PEPE'), null);
    await check(bulkHistory() + bulkGrid('−2<br>SOL'), expected);
    await check(bulkGrid('+2 SOL'), { ...expected,side:'long' });
    await check(bulkGrid('2 SOL','SOL-USD ショート 20x'), expected);
    await check(bulkGrid('2 SOL','SOL-USD クロス 20× <span role="img" aria-label="ショート">↓</span>'), expected);
    await check(bulkGrid('2 SOL','SOL-USD ショート <span aria-label="Long">↑</span>'), null);
    await check(bulkGrid('2 SOL','SOL-USD <span aria-label="Long" hidden>↑</span>'), null);
    await check(bulkGrid('2 SOL'), null);
    await check(bulkGrid('−2 SOL'), null, 'phoenix');
    await check(bulkGrid('−$210'), null);
    await check(table() + bulkGrid('−2 SOL'), null);
    await check(table(values,['Market','Side','Size','Entry (USDC/SOL)','Mark (USDC/SOL)']), { ...expected,basisQuote:'USDC' });
    await check(table(values,['Market','Side','Size','Entry (USD/BTC)','Mark (USD/BTC)']), null);
    await check(table().replace('105','<span aria-hidden="true">105</span>'),holding);
    for (const mark of ['0','-105','0.1K','$12.50…','—','105 USDT','105 USDC'])
      await check(table(['SOL','Short','2 SOL','110',mark]), holding);
    await check(table([...values,'Closed'],[...header,'Status']), null);

    // Reject ambiguous evidence before returning any portion of the row.
    for (const name of ['Trade History','Position History','History','決済履歴','Open Orders','Spot positions'])
      await check(table(values, header, name), null);
    for (const value of ['Buy','Sell','買い','売り','Close Long','Long Short','']) await check(table(['SOL',value,...values.slice(2)]),null);
    for (const size of ['0 SOL','1.2K SOL','1.2M','2','2 USD','$200','2 BTC','2 SOL (20%)','+2 SOL','1e-3 SOL','2.00… SOL'])
      await check(table(['SOL','Short',size,'110','105']), null);
    for (const price of ['0','-$20','110 USDT','100 / 200','0.2M','1e2','—'])
      await check(table(['SOL','Short','2 SOL',price,'105']), null);
    const other = table(['BTC-USD','Long','5 BTC','90000','88900']);
    const closed = table([...values,'105'], [...header,'Exit Price']);
    const ambiguous = table(['SOL','Long','$123','110','105']);
    for (const html of [
      closed, table() + table(), table() + ambiguous, table(['SOL Long',...values.slice(1)]),
      table(values, ['Market','Side','Size (USD)','Entry','Mark']),
      table(values, ['Market','Side','Size','Entry','Entry']),
      table(values, ['Market','Side','Order Size','Order Price','Mark']),
      table(values.slice(0,4),header.slice(0,4),''),
      table().replace('2 SOL','<input value="42">2 SOL'), table().replace('<td>2','<td colspan="2">2'),
      table().replace('2 SOL','<span aria-hidden="true">2 SOL</span>'),
      table().replace('2 SOL','<span style="opacity:0">2 SOL</span>'),
      table().replace('<td>2','<td hidden>2'), table().replace('<tbody><tr>', '<tbody><tr style="opacity:0">'),
      '<form>' + table() + '</form>', '<div role="dialog">' + table() + '</div>',
      '<section aria-label="History">' + table() + '</section>', '<div aria-hidden="true">' + table() + '</div>',
      '<button role="tab" id="positions" aria-selected="false">Positions</button>' +
        '<div role="tabpanel" aria-labelledby="positions">' + table() + '</div>',
    ]) await check(html, null);

    await check(other + closed + table(), expected);
    await page.locator('table').last().locator('tbody td').nth(2).evaluate(cell => cell.textContent = '0.5 SOL');
    assert.deepEqual(await read(), { ...expected,quantity:'0.5' });
    await page.locator('table').last().evaluate(node => node.hidden = true);
    assert.equal(await read(), null);
    console.log('PASS visible position: venue layouts, exact quantities, currencies, rerenders and ambiguity');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
