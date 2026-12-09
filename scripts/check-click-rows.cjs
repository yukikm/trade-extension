// Disconnected fixtures. Exercise the same read-only detector as the classic
// content script, without selecting an account or triggering an order action.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const path = require('node:path');
const { extension, launchOptions } = require('./extension-browser.cjs');

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ path: path.join(extension, 'click-rows.js') });
    const fixture = async html => page.evaluate(value => { document.body.innerHTML = value; }, html);
    const read = (venue, selector = '#pick') => page.locator(selector).evaluate((el, venue) => PerpAtlasRows.read(el, venue), venue);
    const table = (headers, cells, label = '') => fixture(
      '<table aria-label="' + label + '"><thead><tr><th>' + headers.join('</th><th>') + '</th></tr></thead>' +
      '<tbody><tr id="pick"><td>' + cells.join('</td><td>') + '</td></tr></tbody></table>');
    const tabs = [
      ['bulk', '<div><div><button><span id="pick">Positions (0)</span></button></div><div><button>Trade History</button></div></div>', 'position'],
      ['bulk', '<div><button>Positions</button><button id="pick">Order History</button></div>', 'history'],
      ['pacifica', '<div role="tablist"><button role="tab" id="pick">Order History</button></div>', 'history'],
      ['phoenix', '<div role="tablist"><button role="tab">Positions (0)</button><div><button id="pick">History</button></div></div>', 'history'],
      ['jupiter', '<div role="tablist"><button role="tab">Positions</button><button role="tab" id="pick">History</button></div>', 'history'],
      ['gmtrade', '<div class="Exchange-list-tabs"><div>Positions</div><div id="pick">Trades</div></div>', 'history'],
      ['bulk', '<div role="tablist"><button role="tab" id="pick">保有建玉（2）</button></div>', 'position'],
    ];
    for (const [venue, html, kind] of tabs) {
      await fixture(html);
      assert.deepEqual(await read(venue), { kind, tab: true }, venue);
    }

    const pacifica = ['Token ↑', 'Size', 'Position Value', 'Entry / Breakeven Price', 'Mark Price',
      'PnL (ROI%)', 'Realized PnL', 'Exits', 'Liq Price', 'Margin', 'Funding'];
    await table(pacifica, ['SOL Long 5x', '2 SOL', '$250', '120.20 / 120.80', '125',
      '+$9.60 (+8%)', '$18', '<button id="close">Close</button>', '95', '$50', '$2']);
    assert.deepEqual(await read('pacifica', 'td:first-child'), {
      kind: 'position', symbol: 'SOL', side: 'long', quantity: 2, notional: 250, entry: 120.2,
      mark: 125, exit: null, liquidation: 95, price: null, pnl: 9.6, pnlKind: 'unknown', fee: null, time: null, id: null,
    });
    for (const target of ['#close', 'thead th:first-child']) assert.equal(await read('pacifica', target), null);

    // Pacifica historical order prices and sizes are different from fills.
    await table(['Time', 'Token', 'Side', 'Order Type', 'Original Size', 'Filled Size', 'Initial Price',
      'Trigger Condition', 'Avg Filled Price', 'Order Value', 'Status', 'Order ID'],
    ['2026-12-09 08:31', 'SOL', 'Sell', 'Limit', '99 SOL', '1.5 SOL', '$150', '–', '148.40', '$222.60', 'Filled', 'ord-9']);
    const order = await read('pacifica');
    assert.equal(order.idKind, 'order');
    assert.deepEqual([order.kind, order.side, order.quantity, order.price, order.time, order.id], ['history', null, 1.5, 148.4, null, 'ord-9']);

    await table(['Time', 'Token', 'Side', 'Order Type', 'Size', 'Price', 'Trade Value', 'Fees', 'Realized PnL'],
      ['<time datetime="2026-12-09T10:00:00+09:00">Today</time>', 'SOL', 'Close Long', 'Market',
        '2 SOL', '151', '302 USD', '0.06 USDC', '−$7.12']);
    const trade = await read('pacifica');
    assert.deepEqual([trade.time, trade.side, trade.fee, trade.pnl, trade.pnlKind],
      [Date.UTC(2026, 11, 9, 1), 'long', 0.06, -7.12, 'realized']);

    await table(['POSITION', 'SIZE', 'NET VALUE', 'COLLATERAL', 'ENTRY PRICE', 'MARK PRICE', 'LIQ.PRICE', 'TP/SL', ''],
      ['ETH Short 3x', '$1,200.50', '$300', '$450', '$2,200', '2,170.1', '$2,901', '—', '<a id="edit" href="#">Edit</a>']);
    const position = await read('gmtrade');
    assert.deepEqual([position.side, position.quantity, position.notional, position.entry, position.mark, position.liquidation],
      ['short', null, 1200.5, 2200, 2170.1, 2901]);
    assert.equal(await read('gmtrade', '#edit'), null);
    await table(['ACTION', 'MARKET', 'SIZE', 'PRICE', 'RPNL', 'FEES', 'MINT GT'],
      ['Sell', 'SOL/USD', '$350', '$140', '+2 SOL', '0.1%', '0']);
    const close = await read('gmtrade');
    assert.deepEqual([close.kind, close.symbol, close.side, close.quantity, close.notional, close.pnl, close.fee],
      ['history', 'SOL', null, null, 350, null, null]);

    const row = (role, values) => '<div role="row">' + values.map(v => '<div role="' + role + '">' + v + '</div>').join('') + '</div>';
    await fixture('<div role="grid" aria-label="取引履歴">' +
      row('columnheader', ['約定日時 (UTC)', '銘柄', '売買', '約定数量 (SOL)', '約定価格', '実現損益 (USDC)', '手数料', '取引ID']) +
      row('gridcell', ['2026-12-09 01:00:00', '<span id="pick">SOL-USD</span>', '売り', '3.25', '120', '−1.50', '$0.15', 'trade-42']) + '</div>');
    const jp = await read('bulk');
    assert.equal(jp.idKind, 'fill');
    assert.deepEqual([jp.symbol, jp.side, jp.time, jp.quantity, jp.price, jp.pnl, jp.fee, jp.id],
      ['SOL', null, Date.UTC(2026, 11, 9, 1), 3.25, 120, -1.5, 0.15, 'trade-42']);

    const divs = items => '<div class="grid"><div>' + items.join('</div><div>') + '</div></div>';
    await fixture('<section><div>' + divs(['Position', 'Value (Ex. Fees)', 'Entry / Mark Price', 'Liq. Price',
      'Size', 'Collateral', 'TP / SL', 'Close All']) + '</div><div>' +
      divs(['SOL 2x Long', '$500', '$123.42<br>$125', '$80.50', '<span id="pick">4 SOL</span>', '$250', '—', '']) + '</div></section>');
    const jupiter = await read('jupiter');
    assert.deepEqual([jupiter.symbol, jupiter.side, jupiter.quantity, jupiter.entry, jupiter.mark, jupiter.liquidation],
      ['SOL', 'long', 4, 123.42, 125, 80.5]);

    await table(['Market', 'Side', 'Entry Price', 'Exit Price', 'Realized P&L', 'Quantity', 'Time', 'Trade ID'],
      ['SOL-PERP', 'Short', '123', '110', '$7.80', '5', '2026-02-30T10:00:00Z', '0x123…abc']);
    const history = await read('phoenix');
    assert.deepEqual([history.kind, history.side, history.entry, history.exit, history.quantity, history.time, history.id],
      ['history', 'short', 123, 110, null, null, null]);

    const fields = ['Market', 'Order ID', 'Size', 'Status', 'Time'];
    const cancelled = ['SOL', '123', '2 SOL', 'Cancelled', '2026-12-03T12:00:00Z'];
    await table(fields, cancelled, 'Order History');
    assert.equal((await read('pacifica')).unfilled, true);
    await table(fields, ['SOL-USDC', ...cancelled.slice(1)], 'Order History');
    assert.equal(await read('pacifica'), null, 'Pacifica spot sells must never match the perpetual');
    await table(fields, cancelled, 'Spot order history');
    assert.equal(await read('bulk'), null);
    await table(['Market','Trade ID','Time','Size'], ['SOL-USD','123:1','2026-12-03T12:00:00Z','1 SOL']);
    assert.equal((await read('bulk')).id, '123:1');

    await fixture('<table><tr><th>Market</th><th>Time</th><th>Side</th><th>Price</th><th>PnL (USDC)</th></tr>' +
      '<tr><td id="pick">SOL USD</td><td>2026/12/09 01:00:00 UTC</td><td>Buy</td><td>148.40</td><td>$7</td></tr></table>');
    const dated = await read('bulk');
    assert.deepEqual([dated.symbol, dated.time, dated.side, dated.pnl, dated.pnlKind],
      ['SOL', Date.UTC(2026, 11, 9, 1), null, 7, 'unknown']);

    await table(['Market', 'Size', 'Entry', 'Mark', 'Action'],
      ['SOL', '1 SOL', '$100', '$110', '<div data-action="close"><span id="act">Close</span></div>']);
    assert.equal(await read('bulk', '#act'), null);

    const unrelated = [
      '<a href="#" id="pick">Positions</a>',
      '<button id="pick">History</button>',
      '<div role="tablist"><button role="tab">Positions</button><button role="tab" id="pick">Funding History</button></div>',
      '<div><button id="pick">Close Position</button></div>',
      '<div role="row"><div id="pick">SOL</div><div>Short</div><div>$123</div></div>',
    ];
    for (const html of unrelated) {
      await fixture(html);
      assert.equal(await read('bulk'), null);
    }
    for (const [headers, cells, label] of [
      [['Market', 'Time', 'Price', 'Size', 'Side'], ['SOL', '12:31', '120', '3 SOL', 'Buy'], 'Recent trades'],
      [['Token', 'Price', 'Size', 'Side'], ['SOL', '$120', '1 SOL', 'Short'], 'Open Orders'],
      [['Market', 'Size', 'Entry', 'Mark'], ['SOL Long', '10 SOL', '$200']],
      [['Market', 'Size', 'Entry', 'Mark'], ['SOL', '10 SOL', '<span>1</span>', '<b>2</b>'], 'Order book'],
      [['Market', 'Size', 'Entry', 'Mark', 'Mark'], ['SOL', '10 SOL', '$150', '$148', '$155']],
      [['Market', 'Size', 'Entry', 'Mark', 'Side'], ['SOL Long', '10 SOL', '$150', '$148', 'Short']],
    ]) {
      await table(headers, cells, label);
      assert.equal(await read('bulk'), null, headers.join('/'));
    }
    console.log('PASS history and position tabs, venue row signatures, direction, units, timestamps and ambiguous controls');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
