// Exercise passive reading in the same isolated, disconnected Chromium setup as
// check-click-rows.cjs. All data belongs to these synthetic exchange pages.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    await page.addScriptTag({ path: path.join(extension, 'history-market.js') });
    await page.addScriptTag({ path: path.join(extension, 'trade-trends.js') });
    await page.addScriptTag({ path: path.join(extension, 'click-rows.js') });
    const read = (venue = 'pacifica', symbol = 'SOL') => page.evaluate(
      args => PerpAtlasRows.visibleHistory(...args), [venue, symbol]);
    const at = Date.UTC(2026, 3, 1);
    const fill = (i, status = 'Filled', market = 'SOL') =>
      `<tr><td>${at + i}</td><td>${market}</td><td>Close Long</td><td>2 SOL</td><td>$140</td>
      <td>−$2</td><td>0.10 USDC</td><td>${status}</td><td>trade-${i}</td><td>private-position</td></tr>`;
    const table = (rows, label = 'Trade History') =>
      `<table aria-label="${label}"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th>
      <th>Filled Size</th><th>Price</th><th>Realized PnL</th><th>Fees</th><th>Status</th>
      <th>Trade ID</th><th>Position address</th></tr></thead><tbody>${rows}</tbody></table>`;
    const expected = (i, close = true) => ({ kind:'history', ...(close && {action:'close'}), symbol:'SOL', side:'long', time:at + i, price:140,
      quantity:2, notional:null, entry:null, exit:null, pnl:-2, pnlKind:'realized', fee:0.1 });

    await page.setContent(table(fill(1) + fill(2) + fill(4,'Filled','BTC') + fill(3,'Filled','SOL-USDC')));
    assert.deepEqual(await read(), [expected(2), expected(1)]);
    assert.deepEqual(await read('unsupported'), []);
    assert.deepEqual(await read('bulk', 'ETH'), []);

    // Reading is a fresh snapshot. A later render or hidden tab must not
    // leak old rows, identifiers, raw evidence or another table's figures.
    await page.setContent(table(fill(5)) + table(fill(7)));
    for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade'])
      assert.deepEqual(await read(venue), [expected(5)]);
    await page.locator('table').first().evaluate(el => el.hidden = true);
    assert.deepEqual(await read(), [expected(7)]);
    await page.locator('table').last().evaluate(el => el.remove());
    assert.deepEqual(await read(), []);
    await page.setContent(table(Array.from({ length: 55 }, (_, i) => fill(i)).join('')));
    assert.deepEqual(await read(), Array.from({ length: 50 }, (_, i) => expected(54 - i)));
    assert.deepEqual(await read('bulk', null), Array.from({ length: 50 }, (_, i) => expected(54 - i)));

    // Trading a different market 50 times must not displace the chart's
    // loss reminder or confine the review to the older SOL trades.
    await page.setContent(table(Array.from({length:53}, (_,i) => i < 3 ? fill(i)
      : fill(i, 'Filled', 'BTC').replace('2 SOL', '2 BTC')).join('')));
    const preview = await page.evaluate(() => PerpAtlasRows.historyPreview('bulk', 'SOL'));
    assert.equal(preview.rows.length, 50);
    assert.ok(preview.rows.every(r => r.symbol === 'BTC'));
    assert.deepEqual(preview.reminderRows, [expected(2),expected(1),expected(0)]);

    const tickers = ['kBONK', '1000PEPE', 'XAU.v2', 'DOGE_FUT', 'LONG-COIN', 'A'.repeat(32)];
    const listed = tickers.map((ticker, i) =>
      fill(i, 'Filled', ticker + ['-PERP', '/USD', ' USD', '_USD_PERP', ' / USD [USDC-USDC]', '-USD'][i])
        .replace('2 SOL', '2 ' + ticker).replace('Close Long', 'Buy'));
    await page.setContent(table(listed.join('')));
    const all = tickers.map((symbol, i) => ({ ...expected(i, false), symbol:symbol.toUpperCase(), side:null }));
    assert.deepEqual(await read('gmtrade', null), all.slice().reverse());
    for (const [i, ticker] of tickers.entries()) {
      assert.deepEqual(await read('bulk', ticker.toLowerCase()), [all[i]]);
    }
    assert.deepEqual(await read('gmtrade', 'PEPE'), [], 'contract multipliers are part of the symbol');
    assert.deepEqual(await read('gmtrade', 'DOGE'), []);
    await page.setContent(table(['A'.repeat(33), 'BTC..B', 'ETH/JPY', 'kBONK/USDC', 'ARB-Spot', 'ETH-USDT',
      'SOL_USDC', '../SOL', 'AAA|USD', '1000'].map((market, i) => fill(i, 'Filled', market)).join('')));
    assert.deepEqual(await read('pacifica', null), []);
    await page.setContent(table(listed[2].replace('2 XAU.v2', '2')).replace('Filled Size', 'Filled Size (xau.v2)'));
    assert.deepEqual(await read('phoenix', 'XAU.V2'), [all[2]]);
    await page.setContent(table(listed[1].replace('2 1000PEPE', '2 PEPE')));
    assert.equal((await read('bulk', null))[0].quantity, null);

    // A side of Buy/Sell is not a position direction. Explicit fill evidence
    // allows it to be shown without mistaking a public print for a trade.
    const bare = '<table aria-label="Trade History"><tr><th>Market</th><th>Side</th><th>Size</th><th>Price</th></tr>' +
      '<tr><td>1000PEPE-USD</td><td>Sell</td><td>12 1000PEPE</td><td>0.12</td></tr></table>';
    for (const venue of ['bulk', 'pacifica', 'phoenix']) {
      await page.setContent(bare);
      assert.deepEqual(await read(venue, null), []);
      for (const html of [bare.replace('Trade History', 'My Fills'), bare.replace('Size', 'Filled Qty'),
        bare.replace('Price', 'Execution Price')]) {
        await page.setContent(html);
        const [row] = await read(venue, null);
        assert.deepEqual([row.symbol, row.side, row.price, row.quantity], ['1000PEPE', null, 0.12, 12]);
      }
    }

    const gridRow = (role, values) => '<div role="row">' +
      values.map(v => `<div role="${role}">${v}</div>`).join('') + '</div>';
    await page.setContent('<button role="tab" id="selected">決済履歴（1）</button>' +
      '<div role="tabpanel" aria-labelledby="selected"><div role="grid">' +
      gridRow('columnheader', ['銘柄', '方向', '建値', '決済価格', '確定損益 (USD)', '決済日時 (UTC)']) +
      gridRow('gridcell', ['SOL-PERP', 'ショート', '$140', '$125', '15', '2026-04-01 00:00:00']) + '</div></div>');
    assert.deepEqual(await read('jupiter'), [{ kind:'history', symbol:'SOL', side:'short',
      time:at, price:null, quantity:null, notional:null, entry:140, exit:125, pnl:15, pnlKind:'realized', fee:null }]);
    await page.locator('#selected').evaluate(el => el.setAttribute('aria-selected', 'false'));
    assert.deepEqual(await read('jupiter'), []);

    const divRow = cells => '<div class="grid"><div>' + cells.join('</div><div>') + '</div></div>';
    const virtual = '<div>' + divRow(['Symbol', 'Direction', 'Price', 'Size']) + '</div><div>' +
      divRow(['SOL-PERP', 'Long', '$120', '1 SOL']) + divRow(['BTC', 'Short', '$200', '2 BTC']) + '</div>';
    await page.setContent('<section aria-label="My fills">' + virtual + '</section>');
    const [entry] = await read('gmtrade');
    assert.equal(entry?.price, 120);
    assert.equal(entry.quantity, 1);
    await page.setContent('<section aria-label="Market trades">' + virtual + '</section>');
    assert.deepEqual(await read('gmtrade'), []);

    const tabs = '<div role="tablist"><button role="tab">Positions</button>' +
      '<button role="tab" aria-selected="true" aria-controls="past">History</button></div>';
    const panel = '<div role="tabpanel" id="past">' + virtual + '</div>';
    const gmTabs = '<div class="Exchange-list-tabs"><div>Positions</div><div class="active">Trades</div></div>';
    const gmTable = table(listed[0], '');
    await page.setContent(tabs + panel);
    assert.deepEqual((await read('jupiter', null)).map(row => row.symbol), ['SOL', 'BTC']);
    await page.setContent(gmTabs + gmTable);
    assert.deepEqual(await read('gmtrade', null), [all[0]]);
    await page.setContent(gmTabs +
      '<table><tr><th>Action</th><th>Market</th><th>Size</th><th>Price</th><th>RPNL</th><th>Fees</th></tr>' +
      '<tr><td>Sell</td><td>WIF/USD</td><td>$350</td><td>$1.4</td><td>+2 WIF</td><td>0.1%</td></tr></table>');
    const [gm] = await read('gmtrade', null);
    assert.deepEqual([gm.symbol, gm.notional, gm.side, gm.pnl, gm.fee], ['WIF', 350, null, null, null]);
    await page.setContent(table(fill(1, 'Filled', 'kBONK/USD [ kBONK-USDC ]').replace('2 SOL','2 kBONK')));
    const [pool] = await read('gmtrade', 'KBONK');
    assert.deepEqual([pool.symbol,pool.quantity],['KBONK',2]);
    await page.setContent('<div><div><button>Positions</button></div>' +
      '<div><button aria-pressed="true">Trade History</button></div></div>' + gmTable);
    assert.deepEqual(await read('bulk', null), [all[0]]);
    for (const html of [tabs.replace('true', 'false') + panel, tabs.replace('past', 'other') + panel,
      tabs.replace('Positions', 'Chart') + panel, tabs.replace('History', 'Recent Trades') + panel,
      gmTabs.replace('active', '') + gmTable, gmTabs.replace('Trades', 'Order History') + gmTable,
      gmTabs + gmTable.replace('aria-label=""', 'aria-label="Market Trades"'),
      gmTabs.replace('<div>Positions', '<div class="active">Positions') + gmTable]) {
      await page.setContent(html);
      assert.deepEqual(await read('gmtrade', null), [], html);
    }

    for (const label of ['', 'Order History', '注文履歴', 'Spot Trade History', 'Funding History',
      'Market Trades', 'Recent Trades', 'Order Book', 'Positions', 'Open Orders']) {
      await page.setContent(table(fill(1), label));
      assert.deepEqual(await read(), [], label);
    }
    await page.setContent([
      '<section aria-label="Spot">' + table(fill(1)) + '</section>',
      '<form>' + table(fill(2)) + '</form>',
      '<div role="dialog">' + table(fill(3)) + '</div>',
      '<div aria-hidden="true">' + table(fill(4)) + '</div>',
      table(fill(5).replace('2 SOL', '0 SOL') + fill(6, 'Pending') + fill(7, 'Cancelled') +
        fill(8, 'Open') + fill(9).replace('<tr>', '<tr style="display:none">') +
        fill(10).replace('$140', '<input value="110">$140') + fill(11).replace('<td>', '<td contenteditable>') +
        fill(12).replace('2 SOL', '<span contenteditable>2 SOL</span>')),
      table(fill(13)).replace('<th>Price', '<th>Order Price'),
      table(fill(14)).replace('Trade ID', 'Price'),
      '<table aria-label="Trade history"><tr><th>Symbol</th><th>Time</th><th>Price</th><th>Size</th>' +
        '<th>Side</th></tr><tr><td>SOL</td><td>12:45</td><td>$140</td><td>2 SOL</td><td>Buy</td></tr></table>',
    ].join(''));
    assert.deepEqual(await read(), []);
    console.log('PASS automatic visible trade history, scope, ordering, identifiers, rerenders and exclusions');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
