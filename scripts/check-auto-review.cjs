// Local dashboard with a simulated extension tab list and no external traffic.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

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
      rows:[{ side:'long', time:Date.UTC(2026,10,14), entry:101, price:108, pnl:7, fee:0.2, quantity:1, kind:'close' }] };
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
    reply = { status:'screen', rows:[{kind:'history',exit:105.23,quantity:1,pnl:4.23}] };
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText('+$4.23').waitFor();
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
    console.log('PASS automatic review, new and ambiguous tickers, source tab isolation, screen fallback, no journal writes, replay isolation and responsive layout');
  } finally { server.kill(); await browser?.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
