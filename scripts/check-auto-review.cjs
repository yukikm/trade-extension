// Local dashboard with a simulated extension tab list and no external traffic.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchInstalled, launchOptions, panelDriver, workerInfo } = require('./extension-browser.cjs');
const { bulkHistory } = require('./check-click-rows.cjs');

async function checkBulkClock(browser) {
  const page = await browser.newPage();
  page.setDefaultTimeout(8000);
  const url = 'https://app.bulk.trade/trade/SOL-USD';
  const candles = 'https://mainnet-api1.bulk.trade/api/v1/klines*';
  const queries = [];
  let unique = false;
  await browser.route(candles, route => {
    const params = new URL(route.request().url()).searchParams;
    if (params.get('interval') !== '1m') return route.abort();
    queries.push(Object.fromEntries(params));
    return route.fulfill({json:[1,10].map(hour => {
      const t = Date.UTC(2026,11,3,hour,15);
      const price = unique && hour === 10 ? 300 : 100;
      return {t,T:t+60_000,o:price,h:price+1,l:price-1,c:price,v:15,n:3};
    })});
  });
  await page.route(url, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><h1>SOL-USD</h1>' + bulkHistory()}));
  await page.goto(url);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.click('#panel-review');
  const dashboard = await panel.openDetail('#dashboard', '#auto-review[data-status=screen]');
  const preview = dashboard.locator('#auto-review');
  const rows = preview.locator('tbody tr');
  assert.equal(await rows.count(), 2);
  assert.match(await rows.nth(1).innerText(), /1\.23 ETH/);
  assert.match(await preview.locator('.trend-run').innerText(), /直近2件/);
  const row = rows.first();
  const review = preview.locator('.trade-review');
  assert.match(await row.innerText(), /2026-12-03 10:15:42 BULK/);
  assert.doesNotMatch(await preview.locator('thead').innerText(), /UTC/);
  await row.locator('button').evaluate(node => node.click());
  assert.deepEqual(queries, [], 'rendering and synthetic events never trigger a time lookup');
  for (const [zone, time] of [['UTC','10:15:42'], ['Asia/Tokyo','01:15:42']]) {
    await row.locator('td').last().click();
    const choice = review.getByRole('button', {name:new RegExp('^' + zone + ' ')});
    await choice.evaluate(node => node.click());
    assert.equal(await review.locator('.fund-host,input').count(), 0, 'require a trusted time-zone choice');
    await choice.click();
    await review.locator('.fund-host[open] .fund-brief').waitFor();
    assert.ok((await review.locator('.trade-heading').innerText()).includes('2026-12-03 ' + time + ' UTC'));
    await review.getByRole('button', {name:'取引履歴に戻る'}).click();
  }
  assert.equal(queries.length, 2, 'both plausible prices require a time-zone choice');
  unique = true;
  await row.locator('button').click();
  await review.getByText('BULKの1分足から時刻を推定', {exact:true}).waitFor();
  const automatic = review.locator('.fund-host[open] .fund-brief');
  await automatic.waitFor();
  assert.match(await review.locator('.trade-heading').innerText(), /2026-12-03 01:15:42 UTC/);
  await review.getByRole('button', {name:'時刻を変更'}).click();
  assert.equal(await automatic.count(), 0, 'discard the estimated review when correcting the time');
  await review.getByRole('button', {name:/^UTC /}).click();
  await automatic.waitFor();
  assert.match(await review.locator('.trade-heading').innerText(), /2026-12-03 10:15:42 UTC/);
  assert.doesNotMatch(await review.innerText(), /時刻を推定/);
  assert.equal(queries.length, 3, 'a manual correction does not rerun the estimate');
  await panel.closeDetail(dashboard);
  await page.close();
  await browser.unroute(candles);
}

async function selectRecentTrade() {
  // The exchange and its cross-origin extension frame must agree on the
  // local clock even on UTC CI hosts. A page override only covers the DEX.
  const previous = process.env.TZ;
  process.env.TZ = 'Asia/Tokyo';
  const browser = await launchInstalled('ja-JP', [], {offline:true}).finally(() => {
    if (previous === undefined) delete process.env.TZ;
    else process.env.TZ = previous;
  });
  try {
    const { manifest } = await workerInfo(browser, 'ja-JP');
    await checkBulkClock(browser);
    const page = await browser.newPage(), errors = [];
    page.setDefaultTimeout(6000);
    page.on('pageerror', error => errors.push(error.message));
    await page.addInitScript(() => {
      window.reply = { status:'ready', suffix:'bcdef', checkedAt:Date.UTC(2026,10,9), rows:[
        { symbol:'SOL', kind:'funding', time:Date.UTC(2026,10,8), fee:1 },
        { symbol:'BTC', kind:'close', side:'short', time:Date.UTC(2026,10,7,12,30,20), quantity:3, pnl:12, price:125 },
        { symbol:'ETH', kind:'increase', side:'long', time:Date.UTC(2026,10,6), quantity:1, price:150 },
        { symbol:'SOL', kind:'history', side:'long', quantity:2, price:100 },
      ] };
      chrome.tabs.getCurrent = async () => ({ windowId:1, openerTabId:3 });
      chrome.tabs.query = async () => [{ id:3, url:'https://app.bulk.trade/trade/SOL-USD' }];
      chrome.tabs.sendMessage = async () => reply;
      const connect = chrome.runtime.connect.bind(chrome.runtime);
      window.searches = [];
      chrome.runtime.connect = options => {
        const port = connect(options);
        const send = port.postMessage.bind(port);
        port.postMessage = request => {
          if (request.op === 'search') searches.push(request.context);
          send(request);
        };
        return port;
      };
    });
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const preview = page.locator('#auto-review');
    const rows = preview.locator('tbody tr');
    const detail = preview.locator('.trade-review');
    const review = detail.locator('.fund-host[open] .fund-brief');
    await rows.nth(3).waitFor();
    assert.equal(await rows.locator('button').count(), 2);
    assert.match(await rows.nth(1).innerText(), /AI講評/);
    for (const width of [375,768,1280]) {
      await page.setViewportSize({width, height:780});
      assert.ok(await preview.locator('.trade-rows').evaluate(grid => grid.scrollWidth <= grid.clientWidth));
    }
    await rows.nth(1).locator('button').evaluate(button => button.click());
    assert.equal(await review.count(), 0, 'synthetic events cannot start a review');
    await rows.nth(1).locator('td').last().click();
    await review.waitFor();
    assert.match(await detail.innerText(), /BTC · ショート · 決済 · 2026-11-07 12:30:20 UTC/);
    await page.waitForFunction(() => searches.length === 1);
    const first = await page.evaluate(() => searches[0]);
    assert.equal(first.asset, 'BTC');
    assert.deepEqual(first.review, {kind:'trade',side:'short',action:'close'});
    assert.equal(first.time, Date.UTC(2026,10,7,12,30,20));
    assert.ok(!('pnl' in first || 'quantity' in first || 'account' in first));
    const original = await review.elementHandle();
    await page.evaluate(() => {
      reply.checkedAt += 60000;
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await preview.getByText(/取得 00:01:00/).waitFor();
    assert.ok(await original.evaluate(node => node.isConnected));
    await detail.getByRole('button',{name:'取引履歴に戻る'}).click();
    assert.equal(await review.count(), 0);
    assert.ok(await rows.nth(1).locator('button').evaluate(button => document.activeElement === button));
    await rows.nth(2).locator('button').press('Enter');
    await review.waitFor();
    await page.waitForFunction(() => searches.length === 2);
    assert.equal(await page.evaluate(() => searches[1].asset), 'ETH');
    assert.deepEqual(await page.evaluate(() => searches[1].review), {kind:'trade',side:'long',action:'add'});
    await page.evaluate(() => {
      reply.suffix = 'other';
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await preview.getByText(/…other/).waitFor();
    assert.equal(await review.count(), 0, 'a changed account invalidates the old review');
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}

async function check(browser, base, locale) {
  const page = await browser.newPage({ locale });
  const ja = locale === 'ja-JP';
  const errors = [];
  page.on('pageerror', e => errors.push(e.message));
  page.setDefaultTimeout(6000);
  const requests = [];
  await page.route(/^https:/, route => { requests.push(route.request().url()); return route.abort(); });
  await page.addInitScript(() => {
    window.calls = [];
    window.current = { windowId: 1, openerTabId: 3 };
    window.candidates = [
      { id: 1, url:'https://app.bulk.trade/trade/BTC-USD' },
      { id: 2, url:'https://app.bulk.trade/trade/SOL-USD' },
      { id: 3, url:'https://app.bulk.trade/trade/SOL-USD' },
    ];
    window.reply = { status:'ready', checkedAt:Date.UTC(2026,10,15), suffix:'bcdef', partial:true,
      rows:[{ symbol:'SOL', side:'long', time:Date.UTC(2026,10,14), entry:101, price:108, pnl:7, fee:0.2, quantity:1, kind:'close' }] };
    const query = new URLSearchParams(location.search), ticker = query.get('symbol');
    if (ticker === 'SOL') {
      // The trading tab was opened by another SOL tab with a different account.
      // In-panel review must use its own document even when both are visible.
      window.PerpAtlasDetail = { tabId:3 };
      current.openerTabId = 2;
    } else {
      const first = { kind:'history', symbol:ticker?.toUpperCase() ?? '1000PEPE', quantity:1000, price:0.0000456 };
      window.reply = { status:'screen', rows:[first] };
      if (ticker === 'new2027') window.reply = { status:'ready', suffix:'bcdef', rows:[{...first, kind:'close'}] };
      if (!ticker) reply.rows.push({ kind:'history', symbol:'SKY', notional:35 });
      if (query.get('venue') === 'jupiter') {
        candidates = [{id:3, url:'https://jup.ag/perps/long/USDC-BTC'}];
      } else {
        candidates[2].url = ticker ? 'https://app.bulk.trade/trade/' + first.symbol + '-USD' : 'https://app.bulk.trade/trade';
        if (ticker) delete current.openerTabId;
      }
    }
    chrome.tabs = {
      getCurrent: async () => current,
      query: async query => query.windowId === 1 && query.url?.some(url => candidates[0].url.startsWith(url.slice(0,-1))) ? candidates : [],
      sendMessage: async (...args) => { calls.push(args); return reply; },
    };
  });
  const url = new URL('/dashboard.html?venue=bulk&symbol=SOL#journal',base);
  await page.goto(url.href);
  const preview = page.locator('#auto-review');
  await preview.getByText('+$7.00').waitFor();
  assert.match(await preview.innerText(), ja ? /取得できた範囲のみ/ : /Partial history/);
  assert.equal(await page.locator('#journal input[type=file]:visible').count(), 0);
  assert.equal(await page.locator('#journal input[type=text]:visible').count(), 0);
  assert.equal(await page.getByRole('button',{name:/表示口座の履歴を消去|Delete this account’s history/}).count(), 0);
  assert.deepEqual(await page.evaluate(() => calls[0]), [3, {type:'read-auto-review', venue:'bulk', symbol:'SOL'}, {frameId:0}]);
  for (const width of [375,1280]) {
    await page.setViewportSize({width,height:780});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    assert.ok(await preview.locator('.review-scroll').evaluate(el => el.scrollWidth <= el.clientWidth));
    if (process.env.REVIEW_SCREENSHOTS) await page.screenshot({path:process.env.REVIEW_SCREENSHOTS+'/'+locale+'-'+width+'.png'});
  }
  await page.evaluate(() => {
    reply = { status:'screen', rows:[{symbol:'ETH',kind:'history',exit:105.23,quantity:1,pnl:4.23}] };
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText('+$4.23').waitFor();
  assert.match(await preview.innerText(), /1 ETH/);
  assert.doesNotMatch(await preview.innerText(), /bcdef|\+\$7.00/);
  await page.evaluate(() => {
    candidates.pop();
    delete window.PerpAtlasDetail;
    delete current.openerTabId;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#auto-review[data-status=missing]').waitFor();
  assert.ok(await page.evaluate(() => calls.every(([id]) => id === 3)));
  assert.equal((await page.evaluate(async () => (await import('./journal-db.js')).readJournal())).events.length, 0);
  await page.evaluate(() => {
    candidates.push({id:4, url:'https://app.bulk.trade/trade/SOL-USD'});
    document.querySelector('[data-page=plans]').click();
  });
  await preview.waitFor({state:'detached'});
  await page.locator('[data-page=journal]').click();
  await page.locator('#auto-review[data-status=multiple]').waitFor();
  await page.evaluate(() => candidates.pop());
  await page.locator('#auto-review[data-status=screen]').waitFor({timeout:7500});
  assert.equal(await page.evaluate(() => calls.at(-1)[0]), 2);
  for (const [venue, ticker] of [['bulk','1000PEPE'], ['bulk','new2027'], ['jupiter','SKY'], ['bulk',null]]) {
    requests.length = 0;
    url.searchParams.set('venue',venue);
    if (ticker) url.searchParams.set('symbol', ticker);
    else url.searchParams.delete('symbol');
    await page.goto(url.href);
    await preview.getByText('$0.0000456').waitFor();
    const symbol = ticker?.toUpperCase() ?? null;
    assert.equal(await preview.getAttribute('data-status'), ticker === 'new2027' ? 'ready' : 'screen');
    assert.deepEqual(await page.evaluate(() => calls[0]), [3,{type:'read-auto-review',venue,symbol},{frameId:0}]);
    assert.equal(await page.locator('#asset').inputValue(), symbol ?? '');
    assert.equal(await page.locator('#save').isEnabled(), false);
    if (!symbol) assert.equal(await page.locator('#status').isVisible(), false);
    const text = await preview.innerText();
    assert.ok(text.includes(symbol ?? '1000PEPE'));
    if (!symbol) assert.ok(text.includes('SKY'));
    assert.doesNotMatch(text,/SOL|null|undefined/);
    await page.evaluate(() => {
      reply = { status:'unmapped' };
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await preview.getByText(ja ? /画面の約定履歴/ : /fills are visible/).waitFor();
    await page.locator('[data-page=analysis]').click();
    await page.locator('#status').waitFor();
    assert.equal(await page.locator('#asset').inputValue(), symbol ?? '');
    if (!symbol) assert.deepEqual(requests, [], 'unidentified markets must not query a substitute asset');
    else for (const request of requests) assert.ok(decodeURIComponent(request).includes(symbol), request);
  }
  url.searchParams.set('symbol','1000PEPE');
  url.searchParams.set('mode','demo');
  await page.goto(url.href);
  await page.locator('.review-source').waitFor();
  assert.equal(await preview.count(), 0);
  assert.equal(await page.evaluate(() => calls.length), 0);
  assert.deepEqual(errors, []);
  await page.close();
}
(async () => {
  const server = spawn(process.execPath, [require.resolve('./demo.js')], {env:{...process.env,PORT:'0'}});
  let browser;
  try {
    const [line] = await once(server.stdout, 'data');
    const base = String(line).trim().split(' ').at(-1);
    browser = await chromium.launch(launchOptions(false));
    await Promise.all(['ja-JP','en-US'].map(locale => check(browser,base,locale)));
    await selectRecentTrade();
    console.log('PASS automatic review, new and ambiguous tickers, source tab isolation, screen fallback, no journal writes, replay isolation and responsive layout');
  } finally { server.kill(); await browser?.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
