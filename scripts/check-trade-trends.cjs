// Exercise the installed extension, including its actual port handshake and
// background validation. Only the disposable copy uses the fake public service.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extension, launchInstalled, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

const output = {
  ja: { summary:'今回の履歴では同じ方向の決済が続きました。', strengths:'方向が一貫していました。',
    weaknesses:'件数が少なく、好調かどうかは判断できません。', next:'次回は決済前後の値動きを比較すると、タイミングを検証できます。' },
  en: { summary:'Long and short closes occurred equally often.', strengths:'Long positions had more positive outcomes.',
    weaknesses:'More losses appeared on the short side.', next:'Compare the conditions before long and short closes next time.' },
};

async function mockEndpoint(worker) {
  await worker.evaluate(output => {
    self.requests = [];
    self.searched = [];
    self.fetch = async (url, init) => {
      const route = new URL(url).pathname;
      if (route === '/v2/public/fundamentals/search') {
        if (self.noMarket) return Response.json({ code:'source_unavailable' }, { status:503 });
        const {asset, bucketEnd} = JSON.parse(init.body);
        searched.push(asset);
        const hour = 3_600_000, now = Date.now();
        return Response.json({
          version:1, reviewVersion:1, tradeReview:true, asset, fetchedAt:now, expiresAt:now + 300_000,
          window:{from:bucketEnd - 169*hour, to:bucketEnd + 168*hour}, snapshotId:'A'.repeat(43),
          searchMode:'on_demand', coveredIntervals:[], gaps:[], versions:[], exclusions:[], cursor:null,
          coinGecko:Array.from({length:29}, (_,i) => ({
            at:bucketEnd - (28-i)*hour, priceUsd:100 + i, volume24hUsd:null, marketCapUsd:null,
          })),
        });
      }
      if (route !== '/v2/public/fundamentals/trends') throw Error('Unexpected request');
      const body = JSON.parse(init.body);
      requests.push(body);
      if (self.failNext) {
        self.failNext = false;
        return Response.json({ code:'source_timeout' }, { status:504 });
      }
      if (self.holdNext) {
        self.holdNext = false;
        await new Promise(resolve => { self.release = resolve; });
      }
      return Response.json({ analysis:output[body.locale], remaining:{standard:5} });
    };
  }, output);
}

async function reviewScreen(context, worker, url, body, count) {
  await worker.evaluate(() => { requests.length = 0; });
  const page = await context.newPage();
  await page.route(url, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8">' + body}));
  await page.goto(url);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.click('#panel-review');
  const label = await pauseUntil(() => panel.read(root =>
    root.querySelector('#auto-history .trend-run')?.textContent), 6000, 'screen trades on ' + url);
  assert.ok(label.includes(count + '件'), url + ' ' + label);
  assert.deepEqual(await worker.evaluate(() => requests), []);
  await panel.click(label);
  await pauseUntil(() => panel.read((root, text) =>
    root.querySelector('#auto-history .trend-result')?.innerText.includes(text), output.ja.summary), 6000, 'panel review on ' + url);
  const review = await panel.read(root => {
    const el = root.querySelector('#auto-history .trade-trends');
    return {fits:el.scrollWidth <= el.clientWidth + 1, rows:root.querySelectorAll('#auto-history button.activity').length,
      text:el.querySelector('.trend-result').innerText, dates:el.querySelector('.trend-result details').textContent};
  });
  assert.ok(review.fits, url);
  assert.equal(review.rows, count, url);
  for (const text of Object.values(output.ja)) assert.ok(review.text.includes(text), url);
  const calls = await worker.evaluate(() => requests);
  assert.equal(calls.length, 1, url);
  const [request] = calls;
  assert.equal(request.locale, 'ja');
  assert.equal(request.stats.source, 'screen');
  assert.equal(request.stats.total.count, count, url);
  assert.equal(request.marketContext.covered, count, url);
  assert.equal(request.marketContext.exits.withMove, count, url);
  assert.doesNotMatch(JSON.stringify(request), /\d+\.\d+|"pnl"|"fee"|"price"|"quantity"|"time"|"points"|private-id/i);
  await page.close();
  return {stats:request.stats, ...review};
}

async function checkPanel(context, worker) {
  const row = (time, symbol) => '<tr><td>' + time + '</td><td>' + symbol + '</td><td>Close Long</td>' +
    '<td>2 ' + symbol + '</td><td>$140</td><td>−$2</td><td>Filled</td></tr>';
  const {stats} = await reviewScreen(context, worker, 'https://app.bulk.trade/trade/SOL-USD',
    '<h1>SOL-USD</h1><table aria-label="Trade History"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th>' +
    '<th>Filled Size</th><th>Price</th><th>PnL</th><th>Status</th></tr></thead><tbody>' +
    row(Date.UTC(2025,5,5), 'BTC') + row(Date.UTC(2025,5,5,0,1), 'ETH') + '</tbody></table>', 2);
  assert.equal(stats.basis, 'none', 'a generic P&L column does not establish realized results');
  assert.equal(stats.within5m.count, 0);
  assert.equal(stats.sameSide.count, 0);
  assert.deepEqual(await worker.evaluate(() => searched.sort()), ['BTC','ETH']);
}

const gmUrl = 'https://gmtrade.xyz/trade/SOL-USD';
const gmHeader = '<div class="trade-header"><div class="market-selector">' +
  '<span class="token-symbol">SOL/USD [ USDC-USDC ]</span></div></div>' +
  '<div class="Exchange-list-tabs"><div>Positions</div><div class="active">Trades</div></div>';
const gmColumns = ['ACTION','MARKET','SIZE','PRICE','RPNL','FEES','MINT GT'];
const gmRow = ['Sell','SOL/USD','$350','$140','+2 SOL','0.1%','0'];
const table = (labels, rows) => '<table><thead><tr><th>' + labels.join('</th><th>') + '</th></tr></thead><tbody>' +
  rows.map(cells => '<tr><td>' + cells.join('</td><td>') + '</td></tr>').join('') + '</tbody></table>';

// The seven-column GMTrade example has no execution time or connected
// account. A synthetic dated row later makes an individual review possible.
async function checkUndatedTrades(context, worker) {
  await worker.evaluate(() => { requests.length = 0; });
  const page = await context.newPage();
  await page.route(gmUrl, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><body style="margin-left:420px">' + gmHeader + table(gmColumns, [gmRow])}));
  await page.goto(gmUrl);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  const state = () => panel.read(root => {
    const tab = root.querySelector('#panel-review');
    const line = root.querySelector('#auto-history-line');
    return {disabled:tab.disabled, pressed:tab.getAttribute('aria-pressed'), visible:tab.checkVisibility(),
      status:line?.dataset.status, lineDisabled:line?.disabled, journal:root.querySelector('#history-journal')?.checkVisibility()};
  });
  await pauseUntil(async () => (await state())?.status === 'screen', 6000, 'undated GMTrade rows');
  const inactive = {disabled:true, pressed:'false', visible:true, status:'screen', lineDisabled:true, journal:false};
  assert.deepEqual(await state(), inactive, 'manual import alone must not enable the review tab');
  await panel.manage();
  assert.equal((await state()).journal,false,'no import prompt in the main plan view');
  await panel.read(root => root.getElementById('more-settings').open = true);
  assert.equal((await state()).journal,true,'manual import remains available in advanced settings');
  assert.ok(await panel.read(root => {
    const reason = root.getElementById(root.querySelector('#panel-review').getAttribute('aria-describedby'));
    return reason?.checkVisibility() && reason.textContent.includes('日時');
  }), 'unavailable history should explain the missing execution time');
  await panel.simulator();
  await page.locator('.Exchange-list-tabs .active').click();
  assert.deepEqual(await state(), inactive, 'clicking the venue tab must not open an unavailable review');
  await page.locator('tbody td').first().click();
  assert.ok(await panel.read(root => root.querySelector('#panel-order').getAttribute('aria-pressed') === 'true' &&
    !root.querySelector('#insight').checkVisibility()), 'an undated row cannot bypass the disabled tab');
  await page.evaluate(() => {
    const table = document.querySelector('table');
    const head = document.createElement('th');
    head.textContent = 'TIME';
    table.tHead.rows[0].append(head);
    table.tBodies[0].rows[0].insertCell().textContent = '2025-06-05T00:23:00Z';
  });
  await pauseUntil(async () => (await state())?.disabled === false, 8000, 'review enabled after a dated trade appears');
  assert.equal((await state()).lineDisabled, false);
  await panel.click('#panel-review');
  assert.equal((await state()).pressed, 'true');
  assert.ok(await panel.read(root => root.querySelectorAll('#auto-history button.activity').length === 1 &&
    !root.querySelector('#auto-history .trend-run')));
  await page.locator('tbody td').last().evaluate(cell => { cell.textContent = '—'; });
  await pauseUntil(async () => (await state())?.disabled, 8000, 'disable the open list after losing the only dated row');
  assert.deepEqual(await state(), inactive);
  assert.equal(await panel.read(root => root.querySelector('#panel-order').getAttribute('aria-pressed')), 'true');
  assert.deepEqual(await worker.evaluate(() => requests), []);
  await page.close();
}

// Synthetic pages adapted from check-click-rows, check-visible-history and
// check-screen-symbol. These test supported formats, not current exchange DOMs.
async function checkOtherVenues(context, worker) {
  const trades = Array.from({length:52}, (_,i) => ({
    i, iso:new Date(Date.UTC(2025,5,5,0,i)).toISOString(), exit:i%2 ? '152.45' : '147.63',
    pnl:i%2 ? '+$2.45' : '−$2.37',
  }));
  const grid = (role, cells) => '<div role="row">' +
    cells.map(value => '<div role="' + role + '">' + value + '</div>').join('') + '</div>';
  const screens = [
    ['https://app.pacifica.fi/trade/SOL',
      '<button aria-label="Select market" aria-haspopup="menu">SOL</button><section aria-label="Trade History">' +
      table(['Time','Token','Side','Order Type','Size','Price','Trade Value','Fees','Realized PnL'],
        trades.map(({iso,exit,pnl}) => ['<time datetime="' + iso + '">Today</time>', 'SOL', 'Close Long',
          'Market', '1 SOL', exit, exit + ' USD', '0.06 USDC', pnl])) + '</section>'],
    ['https://www.phoenix.trade/SOL',
      '<div data-testid="market-selector-controls"><button role="combobox">SOL 10x</button></div>' +
      '<div role="tablist"><button role="tab">Positions</button><button role="tab" aria-selected="true">History</button></div>' +
      table(['Market','Side','Entry Price','Exit Price','Realized P&L','Quantity','Time','Trade ID'],
        trades.map(({i,iso,exit,pnl}) => ['SOL-PERP','Long','150',exit,pnl,'1 SOL',iso,'private-id-' + i]))],
    ['https://jup.ag/perps/long/USDC-SOL',
      '<aside id="perps-market-sidebar"><button aria-current="true" aria-label="Select SOL market">Trade</button></aside>' +
      '<button role="tab" id="past">決済履歴</button><div role="tabpanel" aria-labelledby="past"><div role="grid">' +
      grid('columnheader', ['銘柄','方向','建値','決済価格','確定損益 (USD)','決済日時 (UTC)']) +
      trades.map(({iso,exit,pnl}) => grid('gridcell', ['SOL-PERP','ロング','$150','$' + exit,
        pnl.replace('$',''),iso.slice(0,19).replace('T',' ')])).join('') + '</div></div>'],
    // The existing GMTrade sample has no timestamp. Exercise dated reductions
    // separately; a token-denominated RPNL cannot be counted as a USD outcome.
    [gmUrl, gmHeader + table([...gmColumns,'TIME'], [[...gmRow,'—'],
          ...trades.map(({i,iso,exit,pnl}) => ['Decrease Long','SOL/USD','$350','$' + exit,
            i === 51 ? '+2 SOL' : pnl,'0.1%','0',iso])]), 'reduce'],
  ];
  for (const [url,body,action = 'close'] of screens) {
    const {stats, text, dates} = await reviewScreen(context, worker, url, body, 50);
    const reduction = action === 'reduce';
    assert.equal(stats.basis, 'realized', url);
    assert.deepEqual(stats.total, {count:50, wins:reduction ? 24 : 25, losses:25, flat:0}, url);
    assert.deepEqual(stats.long, stats.total, url);
    assert.deepEqual(stats[action], stats.total, url);
    assert.match(text, reduction ? /決済・縮小50件中49件で実現損益/ : /決済50件中50件で実現損益/, url);
    assert.match(dates, /2025-06-05 00:02 – 2025-06-05 00:51 UTC/, url);
  }
}

async function checkBulkRealized(context, worker, english = false) {
  await worker.evaluate(() => { requests.length = searched.length = 0; });
  const page = await context.newPage();
  const session = await context.newCDPSession(page);
  await session.send('Emulation.setTimezoneOverride', {timezoneId:'Asia/Tokyo'});
  const url = 'https://app.bulk.trade/trade/SOL-USD';
  // BULK renders a sticky header and virtual rows, including a two-part
  // local clock. Opening fees must never become realized losses.
  const headers = english
    ? ['Time','Market','Side','Price','Size','Value','Fee','Status','Realised Profit']
    : ['時間','マーケット','方向','価格','サイズ','価値','手数料','ステータス','実現利益'];
  const rows = ['+$17.35','−$12.43','$0.00','+$5.88','-$0.34'].map((pnl,i) => {
    const open = i === 4;
    const symbol = i%2 ? 'BTC' : 'ETH';
    const cells = ['<span>2025-06-05</span><span>10:0' + (4-i) + ':12</span>', symbol + '-USD',
      english ? (open ? 'Open Short' : 'Close Short') : (open ? 'ショートオープン' : 'ショートクローズ'),
      english ? '100.00' : '$100.00', (open ? '4.92' : '1.23') + '<br>' + symbol,
      open ? '$492.00' : '$123.00', '-$0.34', '—', pnl];
    return '<div class="group flex">' + cells.map(cell => '<div>' + cell + '</div>').join('') + '</div>';
  });
  await page.route(url, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><h1>SOL-USD</h1><style>.flex{display:flex;gap:12px}</style>' +
      '<div class="w-full"><div class="sticky"><div><div class="flex">' +
      headers.map(label => '<div><div><h3>' + label + '</h3></div></div>').join('') + '</div></div></div>' +
      '<div><div><div><div>' + rows.join('') + '</div></div></div></div></div>'}));
  await page.goto(url);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.click('#panel-review');
  await panel.click('直近5件をAIで分析');
  await pauseUntil(() => panel.read(root =>
    root.querySelector('#auto-history .trend-result')?.innerText.includes('取引履歴のみで分析')), 6000, 'BULK clock-only review');
  assert.deepEqual(await worker.evaluate(() => searched), [], 'never search a guessed instant');
  const historyOnly = await worker.evaluate(() => requests);
  assert.equal(historyOnly.length, 1);
  assert.deepEqual(Object.keys(historyOnly[0]).sort(), ['locale','stats','version']);
  assert.equal(historyOnly[0].stats.sameSide.count, 0);
  assert.match(await panel.read(root => root.querySelector('#auto-history .trend-result details').textContent),
    /10:00 – 2025-06-05 10:04 BULK/);
  await panel.click('市況も含める');
  const label = await pauseUntil(() => panel.read(root =>
    Array.from(root.querySelectorAll('#auto-history .trend-run'), button => button.textContent)
      .find(text => text.includes('Asia/Tokyo'))), 6000, 'BULK time zone choice');
  assert.match(label, /5件/);
  await panel.click('履歴のみの分析に戻る');
  assert.match(await panel.read(root => root.querySelector('#auto-history .trend-result')?.innerText),
    /取引履歴のみで分析/);
  await panel.click('市況も含める');
  assert.deepEqual(await worker.evaluate(() => requests), historyOnly);
  await panel.click(label);
  await pauseUntil(() => panel.read((root, text) =>
    root.querySelector('#auto-history .trend-result')?.innerText.includes(text), output.ja.summary), 6000, 'BULK review');
  const [,request] = await worker.evaluate(() => requests);
  assert.deepEqual(await worker.evaluate(() => searched.sort()), ['BTC','ETH']);
  assert.deepEqual(request.stats, historyOnly[0].stats);
  const {stats} = request;
  assert.equal(stats.source, 'screen');
  assert.equal(stats.basis, 'realized');
  assert.deepEqual(stats.total, {count:5, wins:2, losses:1, flat:1});
  assert.deepEqual(stats.short, stats.total);
  assert.deepEqual(stats.open, {count:1, wins:0, losses:0, flat:0});
  assert.deepEqual(stats.close, {count:4, wins:2, losses:1, flat:1});
  assert.doesNotMatch(JSON.stringify(request), /\d+\.\d+|"pnl"|"fee"|"price"|"quantity"|"time"|"points"/i);
  const {lead, breakdown} = await panel.read(root => {
    const result = root.querySelector('#auto-history .trend-result');
    return {lead:result.querySelector('p').innerText, breakdown:result.querySelector('details').textContent};
  });
  assert.equal(lead, '決済4件中4件で実現損益を確認。利益2件・損失1件・損益ゼロ1件。');
  assert.match(breakdown, /実現損益/);
  assert.match(breakdown, /2勝\s*1敗\s*1分/);
  assert.match(breakdown, /2025-06-05 01:04 UTC/);
  await page.close();
}

async function checkDashboard(context, worker, id) {
  await worker.evaluate(async () => {
    requests.length = 0;
    self.noMarket = true;
    self.failNext = true;
    await chrome.storage.local.set({'perp-atlas/language':'en'});
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const rows = Array.from({length:52}, (_, i) => ({
      kind:'close', symbol:i%2 ? 'BTC' : 'ETH', time:Date.UTC(2025,5,1,0,i), side:i%2 ? 'long' : 'short',
      pnl:i%2 ? 4 : -3, price:151, quantity:0.5, fee:0.02,
    }));
    rows.push({kind:'funding', symbol:'SOL', time:Date.UTC(2025,5,1,1), fee:1});
    window.historyReply = {status:'ready', suffix:'abcde', checkedAt:Date.UTC(2025,5,2), rows};
    chrome.tabs.getCurrent = async () => ({windowId:1, openerTabId:3});
    chrome.tabs.query = async () => [{id:3, url:'https://app.bulk.trade/trade/SOL-USD'}];
    chrome.tabs.sendMessage = async () => historyReply;
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    window.starts = [];
    chrome.runtime.connect = options => {
      const port = connect(options);
      const send = port.postMessage.bind(port);
      port.postMessage = message => {
        if (message.op === 'trends') starts.push(message);
        send(message);
      };
      return port;
    };
  });
  await page.goto('chrome-extension://' + id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
  const preview = page.locator('#auto-review');
  const widget = preview.locator('.trade-trends');
  const run = widget.locator('.trend-run');
  const result = widget.locator('.trend-result');
  await run.waitFor();
  assert.match(await run.innerText(), /50/);
  await run.evaluate(button => button.click());
  assert.deepEqual(await page.evaluate(() => starts), [], 'rendering and synthetic clicks do not request analysis');
  await run.press('Enter');
  await widget.locator('.trend-status').filter({hasText:/timed out/i}).waitFor();
  assert.equal(await run.isEnabled(), true);
  const [first] = await page.evaluate(() => starts);
  assert.equal(first.points.length, 50);
  assert.deepEqual(first.points.slice(0, 2).map(p => p.asset), ['BTC','ETH']);
  assert.equal(first.stats.sameSide.count, 0);
  assert.match(await preview.locator('tbody tr').first().innerText(), /0\.5 ETH/);
  assert.equal(first.points[0].time, Date.UTC(2025,5,1,0,51));
  assert.equal(first.points.at(-1).time, Date.UTC(2025,5,1,0,2));
  assert.equal(first.stats.total.count, 50);
  await worker.evaluate(() => { self.holdNext = true; });
  await run.click();
  await pauseUntil(() => worker.evaluate(() => !!self.release));
  assert.equal(await run.isDisabled(), true);
  // Resolve the AI request while a slow visibility recheck temporarily
  // hides the table. An identical source must restore this exact review.
  await page.evaluate(() => {
    const send = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = () => new Promise(resolve => {
      chrome.tabs.sendMessage = send;
      window.releaseRead = () => resolve(historyReply);
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#auto-review.review-checking').waitFor({state:'attached'});
  await worker.evaluate(() => self.release());
  await preview.locator('.trade-trends:not([aria-busy=true])').waitFor({state:'attached'});
  await page.evaluate(() => releaseRead());
  await result.getByText(output.en.summary, {exact:true}).waitFor();
  for (const text of Object.values(output.en)) assert.ok((await result.innerText()).includes(text));
  for (const width of [375,768,1280]) {
    await page.setViewportSize({width, height:780});
    assert.ok(await widget.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth));
  }
  const toggle = widget.locator('.trend-toggle');
  await toggle.click();
  await result.waitFor({state:'hidden'});
  await toggle.click();
  await result.waitFor();
  await page.evaluate(() => {
    historyReply.checkedAt += 60000;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText(/00:01:00 UTC/).waitFor();
  assert.ok((await result.innerText()).includes(output.en.next));
  const requests = await worker.evaluate(() => self.requests);
  assert.equal(requests.length, 2, 'only a trusted request and one retry');
  assert.deepEqual(requests[1], {version:1, locale:'en', stats:first.stats}, 'lookup points remain inside the extension');
  await page.evaluate(() => {
    historyReply.suffix = 'other';
    historyReply.rows = historyReply.rows.slice(0, 1);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText(/…other/).waitFor();
  assert.ok(!(await preview.innerText()).includes(output.en.summary), 'account changes clear the previous result');
  assert.equal(await run.count(), 0, 'one trade has no group review');
  await checkImported(page, worker);
  await page.close();
}

async function checkImported(page, worker) {
  const events = Array.from({length:54}, (_, i) => (i%2 ? ['buy','sell'] : ['sell','buy']).map((side,j) => ({
    type:'fill', venue:'bulk', account:'fixture-wallet', id:'private-' + i + '-' + j, symbol:i%2 ? 'BTC-USD' : 'ETH-USD',
    time:Date.UTC(2025,5,1,i, j*20), side, quantity:'1', price:String(100 + j), fee:'0.01',
  }))).flat();
  await replaceJournal(page, {version:1, startsFlat:true, events});
  await page.reload();
  const history = page.locator('#review-body .trade-history');
  const run = history.locator('.trend-run');
  await history.getByRole('button',{name:'Next',exact:true}).click();
  assert.ok((await history.locator('tbody tr').count()) < 50);
  assert.match(await run.innerText(), /50/, 'includes trades outside the visible page');
  await run.click();
  await history.getByText(output.en.summary, {exact:true}).waitFor();
  const {stats} = await worker.evaluate(() => requests.at(-1));
  assert.equal(stats.source, 'import');
  assert.equal(stats.basis, 'net');
  assert.deepEqual(stats.total, {count:50, wins:25, losses:25, flat:0});
  await page.locator('#review-body').getByLabel(/^Direction/).selectOption('long');
  assert.match(await run.innerText(), /27/);
  assert.ok(!(await history.innerText()).includes(output.en.summary), 'filters invalidate the earlier sample');
  assert.equal(await worker.evaluate(() => requests.length), 3, 'changing filters does not trigger a new analysis');

  // The panel uses the worker's IndexedDB projections, independently of
  // the dashboard filters and with no trades in the chart's market.
  const exchange = await page.context().newPage();
  const url = 'https://app.bulk.trade/trade/SOL-USD';
  await exchange.route(url, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><h1>SOL-USD</h1>'}));
  await exchange.goto(url);
  const panel = await panelDriver(exchange);
  await panel.click('#panel-review');
  await panel.click('Analyze last 50 with AI');
  await pauseUntil(() => panel.read((root, text) =>
    root.querySelector('#review-summary .trend-result')?.innerText.includes(text), output.en.summary),
    6000, 'cross-market imported review');
  assert.deepEqual(await worker.evaluate(() => requests.at(-1).stats), stats);
  assert.match(await panel.read(root => root.querySelector('#recent-close-0 b').ariaLabel), /BTC/);
  await panel.click('#recent-close-0');
  await pauseUntil(() => panel.read(root => root.querySelector('.trade-title')?.textContent.includes('BTC')),
    6000, 'imported close in its own market');
  await replaceJournal(page, {version:1, startsFlat:true, events:[...events, ...events.slice(0,2).map(e =>
    ({...e, account:'another-wallet', symbol:'XRP-USD'}))]});
  await panel.click('#panel-review');
  await pauseUntil(() => panel.read(root => root.querySelector('#review-summary')?.innerText.includes('Choose an account')),
    6000, 'account selection instead of pooled closes');
  assert.equal(await panel.read(root => !!root.querySelector('#review-summary .trend-run')), false);
  await exchange.close();
}

(async () => {
  const copy = await fs.mkdtemp(path.join(os.tmpdir(),'atlas-trends-'));
  let context;
  try {
    await fs.cp(extension, copy, {recursive:true});
    await fs.writeFile(path.join(copy,'fundamentals-endpoint.js'), 'export const publicFundamentals = true;\n');
    await fs.writeFile(path.join(copy,'explanation-endpoint.js'), "export const explanationOrigin = 'https://fixture.invalid';\n");
    const manifestPath = path.join(copy,'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.host_permissions.push('https://fixture.invalid/*');
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    context = await launchInstalled('ja-JP', [], {offline:true, extensionPath:copy});
    context.setDefaultTimeout(6000);
    const errors = [];
    context.on('weberror', error => errors.push(error.error().message));
    const {worker, manifest:{id}} = await workerInfo(context, 'ja-JP');
    await mockEndpoint(worker);
    await checkPanel(context, worker);
    await checkBulkRealized(context, worker);
    await checkBulkRealized(context, worker, true);
    await checkUndatedTrades(context, worker);
    await checkOtherVenues(context, worker);
    await checkDashboard(context, worker, id);
    assert.deepEqual(errors, []);
    console.log('PASS offline trend review with simulated BULK, Pacifica, Phoenix, Jupiter and GMTrade histories, 2–50 trades, retry, privacy, scope and responsive layout');
  } finally {
    await context?.close();
    await fs.rm(copy, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
