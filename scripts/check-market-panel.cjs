// Exercise the MV3 extension or its code in a Chromium DOM fixture. Exchange pages and API responses
// are fixtures. No wallet, order, provider key or external service is needed.
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { chromium } = require('playwright');
const { extension, launchOptions, launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

const markets = {
  bulk: symbol => 'https://app.bulk.trade/trade/' + symbol + '-USD',
  pacifica: symbol => 'https://app.pacifica.fi/trade/' + symbol,
  phoenix: symbol => 'https://www.phoenix.trade/' + symbol,
  jupiter: symbol => 'https://jup.ag/perps/long/USDC-' + symbol,
  gmtrade: symbol => 'https://gmtrade.xyz/trade/' + symbol + '-USD',
};
const prices = { SOL: 130, BTC: 540, ETH: 370 };
const interval = 300_000;
const assets = Object.keys(prices);

function ticket(venue, symbol) {
  const links = assets.map(asset => '<a id="switch-' + asset + '" href="' + markets[venue](asset) + '">' + asset + '</a>');
  return '<!doctype html><meta charset="utf-8"><body style="margin:60px 0 0 45vw">' +
    '<h1 id="market">' + symbol + '-USD</h1>' + links.join(' ') +
    '<script>document.onclick=e=>{if(e.target.tagName!=="A")return;e.preventDefault();' +
    'history.pushState({}, "",e.target.href);document.querySelector("h1").textContent=e.target.textContent+"-USD"}</script>';
}

// Managed Chromium can prohibit installing unpacked extensions. The DOM
// fixture runs the manifest's unmodified scripts and background message handler
// on synthetic pages with just the Chrome APIs used for this flow.
const domFixture = process.argv.includes('--dom-fixture');
const scripts = require('../extension/manifest.json').content_scripts[0].js;
function browserApiFixture(language) {
  const listeners = new Set();
  const area = {
    get: async () => ({ 'perp-atlas/language': language }),
    set: async () => {}, remove: async () => {},
  };
  const runtime = {
    id: 'market-panel-fixture',
    getURL: name => new URL('/__panel__/' + name, location.origin).href,
    onMessage: { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener) },
    sendMessage(message) {
      const sender = { id: runtime.id, tab: { id: 1, url: location.href }, url: location.href,
        frameId: 0, documentId: 'fixture-document' };
      return new Promise(resolve => {
        if (![...listeners].some(listener => listener(message, sender, resolve) === true)) resolve();
      });
    },
  };
  Object.assign(window.chrome, { runtime, tabs: { get: async () => ({ url: location.href }) },
    action: { onClicked: { addListener() {} } }, permissions: { contains: async () => !!window.localGrant },
    storage: { local: area, session: area }, i18n: { getMessage: () => language } });
}

// Distinct verified closes, latest quotes, marks and spot values expose a
// swapped series or a previous selection even when both requests succeeded.
function candles(symbol, end, spot = false) {
  const close = prices[symbol] + (spot ? 20 : 0);
  return Array.from({ length: 36 }, (_, index) => {
    const price = close - (35 - index);
    return [end - (36 - index) * interval, price - 1, price + 2, price - 2, price, spot ? 456 : 12];
  });
}

function apiData(url, spotSeries, jupiterMints) {
  const path = url.pathname;
  const q = url.searchParams;
  const now = Date.now();
  const end = Math.floor(now / interval) * interval;
  const symbol = assets.find(asset => (path + '/' + (q.get('symbol') || q.get('tokenSymbol') || q.get('coin') || '')).includes(asset));
  const price = prices[symbol];
  if (url.hostname === 'api.geckoterminal.com') {
    const spec = Object.values(spotSeries).find(market => path.includes(market.pool));
    if (!spec) return;
    const rows = candles(spec.symbol, (Number(q.get('before_timestamp')) + 1) * 1000, true);
    return { meta: {
      base: { address: spec.token, coingecko_coin_id: spec.coin },
      quote: { address: spec.counter, coingecko_coin_id: spec.counterCoin },
    }, data: { attributes: { ohlcv_list: rows.map(([t, ...values]) => [t / 1000, ...values]) } } };
  }
  if (path.endsWith('/klines')) return candles(symbol, Number(q.get('endTime')) + 1);
  if (path.includes('/ticker/')) return { symbol: symbol + '-USD', timestamp: String(BigInt(now) * 1_000_000n),
    lastPrice: price + 4, markPrice: price + 7, fundingRate: '0.0001', openInterest: '8710' };
  if (path.endsWith('/l2book')) return { symbol: symbol + '-USD', updateType: 'snapshot', timestamp: now,
    levels: [[{ px: price - 3, sz: '5' }], [{ px: price + 3, sz: '8' }]] };
  if (path.endsWith('/kline')) return { success: true, data: candles(symbol, Number(q.get('end_time')) + 1)
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v, s: symbol, i: '5m' })) };
  if (path.endsWith('/book')) return { success: true, data: { s: symbol, t: now,
    l: [[{ p: price - 3, a: '5' }], [{ p: price + 3, a: '8' }]] } };
  if (path.endsWith('/trades')) return { success: true, data: [
    { event_type: 'fulfill_maker', symbol, price: String(price + 4), created_at: now }] };
  if (path.endsWith('/info/prices')) return { success: true, data: assets.map(asset => ({
    symbol: asset, mark: prices[asset] + 7, funding: '0.0001', next_funding: '0.0002', timestamp: now })) };
  if (path.includes('/candles_v2/')) return { symbol, timeframe: '5m', from: Number(q.get('from')), to: Number(q.get('to')),
    bars: candles(symbol, Number(q.get('to'))).map(([time, open, high, low, close, volume]) => ({
      time, open, high, low, close, volume, tradeCount: 2, isFinal: true })) };
  if (path.includes('/orderbook/')) return { symbol, slot: 1300, bids: [[price - 3, '5']], asks: [[price + 3, '8']] };
  if (path.endsWith('/rates')) return { symbol, rates: [{ timestamp: Math.floor(now / 1000), fundingRatePercentage: 0.01 }] };
  if (path.endsWith('/fills')) return { hasMore: false, data: [
    { marketSymbol: symbol, price: String(price + 4), timestamp: new Date(now).toISOString() }] };
  if (path.endsWith('/history')) {
    const rows = candles(symbol, (Number(q.get('to')) + 1) * 1000);
    return { s: 'ok', symbol: symbol + 'USD', t: rows.map(r => r[0] / 1000), o: rows.map(r => r[1]),
      h: rows.map(r => r[2]), l: rows.map(r => r[3]), c: rows.map(r => r[4]) };
  }
  if (path.endsWith('/pool-info')) return { symbol: assets.find(asset => jupiterMints[asset] === q.get('mint')),
    longBorrowRatePercent: '0.002', shortBorrowRatePercent: '0.003', openFeePercent: '0.05',
    longAvailableLiquidity: 980000, shortAvailableLiquidity: 670000 };
  if (path.endsWith('/candles')) return { tokenSymbol: symbol, period: '5m',
    candles: candles(symbol, end).map(([t, o, h, l, c]) => [t / 1000, o, h, l, c]) };
  if (path.endsWith('/tickers')) return [{ tokenSymbol: 'SOL', tokenAddress: 'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH',
    updatedAt: now, timestamp: Math.floor(now / 1000), minPrice: String(134n * 10n ** 21n), maxPrice: String(134n * 10n ** 21n) }];
}

function snapshot(panel) {
  return panel.read(root => {
    const read = id => {
      const area = root.getElementById(id);
      return area ? [area.innerText, ...[...area.querySelectorAll('[role=img][aria-label]')]
        .map(item => item.getAttribute('aria-label'))].join(' ') : '';
    };
    return {
      symbol: root.querySelector('#insight h2')?.innerText,
      market: read('market-metrics'), quote: read('market-quote'), spot: read('market-spot'),
      venue: read('market-venue'), commentary: read('market-commentary'), result: read('commentary-result'),
      canSend: Boolean(root.getElementById('commentary-send')?.checkVisibility()),
    };
  });
}

async function expectPanel(panel, label, predicate) {
  let last;
  try {
    return await pauseUntil(async () => {
      last = await snapshot(panel);
      return last && predicate(last) && last;
    }, 10000, label);
  } catch (error) {
    console.error(label, last);
    throw error;
  }
}

async function check(locale, spotSeries, jupiterMints) {
  const args = ['--host-resolver-rules=MAP * ~NOTFOUND'];
  const options = launchOptions(false, true, locale);
  options.args.push(...args);
  const browser = domFixture ? await chromium.launchPersistentContext('', options) : await launchInstalled(locale, args);
  const ja = locale === 'ja-JP';
  const requests = [];
  const seenErrors = [];
  let unavailable = false;
  let held, release, oldSpotFinished;
  let commentaryStatus = 200, commentaryCode;
  try {
    browser.on('weberror', error => { seenErrors.push(error.error().message); console.error(error.error()); });
    await browser.route(/^https?:/, async route => {
      const req = route.request(), url = new URL(req.url());
      if (domFixture && /^\/__panel__\/[\w-]+\.js$/.test(url.pathname)) {
        const file = path.join(extension, path.basename(url.pathname));
        return route.fulfill({ contentType: 'text/javascript', body: fs.readFileSync(file) });
      }
      for (const [venue, address] of Object.entries(markets)) {
        const symbol = assets.find(asset => address(asset) === url.href);
        if (symbol) {
          let body = ticket(venue, symbol);
          if (domFixture) {
            const modules = ['background.js', ...scripts].map(file => 'await import("/__panel__/' + file + '");');
            body += '<script type="module">' + modules.join('') + '</script>';
          }
          return route.fulfill({ contentType: 'text/html', body });
        }
      }
      if (url.origin === 'http://127.0.0.1:8787' && url.pathname === '/v1/commentaries') {
        const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST',
          'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Private-Network': 'true' };
        if (req.method() === 'OPTIONS') return route.fulfill({ status: 204, headers: cors });
        assert.equal(req.method(), 'POST');
        const input = req.postDataJSON();
        requests.push(input);
        return route.fulfill({ status: commentaryStatus, headers: cors, json: commentaryStatus === 200 ?
          { text: 'Fixture market commentary.', evidence: ['spotReturnPct'] } : { code: commentaryCode } });
      }
      if (url.hostname === 'api.geckoterminal.com') {
        if (held && url.pathname.includes(spotSeries.BTC.pool)) {
          const gate = held;
          held = null;
          await gate;
          await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: apiData(url, spotSeries, jupiterMints) });
          oldSpotFinished();
          return;
        }
        if (unavailable) return route.fulfill({ status: 503, json: {} });
      }
      const data = apiData(url, spotSeries, jupiterMints);
      return data ? route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: data }) : route.abort();
    });
    const worker = domFixture ? null : (await workerInfo(browser)).worker;
    if (domFixture) await browser.addInitScript(browserApiFixture, ja ? 'ja' : 'en');
    else await worker.evaluate(async language => chrome.storage.local.set({ 'perp-atlas/language': language }), ja ? 'ja' : 'en');
    for (const [venue, address] of Object.entries(markets)) {
      const page = await browser.newPage();
      const panel = await panelDriver(page);
      try {
        await page.goto(address('SOL'));
        await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
        await page.locator('#market').click();
        for (const symbol of assets) {
          if (symbol !== 'SOL') await page.locator('#switch-' + symbol).click();
          const close = ['pacifica', 'phoenix'].includes(venue) ? prices[symbol] + ' USDC' : '$' + prices[symbol];
          const view = await expectPanel(panel, [locale, venue, symbol].join(' '), state => state.symbol === symbol &&
            state.market.includes(close) && state.spot.includes(String(prices[symbol] + 20)) &&
            state.venue.length && state.commentary.length);
          assert.match(view.spot, /456/);
          assert.match(view.spot, /USD/);
          assert.match(view.market, /UTC/);
          assert.match(view.market, ['jupiter', 'gmtrade'].includes(venue) ?
            (ja ? /オラクル/ : /oracle/i) : (ja ? /約定/ : /trade/i));
          if (['bulk', 'pacifica', 'phoenix'].includes(venue)) {
            assert.match(view.venue, ja ? /最良買い/ : /Best bid/);
            assert.match(view.venue, ja ? /資金調達/ : /funding/i);
            assert.match(view.quote, new RegExp(prices[symbol] + 4));
          }
          if (['bulk', 'pacifica'].includes(venue)) assert.match(view.venue, new RegExp(prices[symbol] + 7));
          if (venue === 'bulk') assert.match(view.quote, ja ? /ティッカー更新時刻/ : /Ticker update time/);
          if (venue === 'pacifica') {
            assert.ok(view.quote.includes((prices[symbol] + 4) + ' USDC'));
            assert.ok(view.venue.includes((prices[symbol] + 7) + ' USDC'));
            assert.ok(view.venue.includes((prices[symbol] - 3) + ' USDC'));
          }
          if (['gmtrade', 'jupiter'].includes(venue)) assert.match(view.venue, ja ? /借入/ : /borrow/i);
          if (venue === 'jupiter' || (venue === 'gmtrade' && symbol !== 'SOL'))
            assert.match(view.quote, ja ? /取得できません/ : /unavailable/i);
          assert.match(view.commentary, ja ? /未設定/ : /not configured/i);
          assert.equal(view.canSend, false);
          assert.equal(requests.length, 0);
        }
        if (venue === 'bulk') {
          const finished = new Promise(resolve => { oldSpotFinished = resolve; });
          held = new Promise(resolve => { release = resolve; });
          await page.locator('#switch-BTC').click();
          await pauseUntil(() => held === null, 5000, 'BTC spot response is pending');
          await page.locator('#switch-ETH').click();
          const eth = await expectPanel(panel, 'ETH ready before BTC', v => v.symbol === 'ETH' && v.spot.includes('390'));
          release();
          await finished;
          // Give the worker's resolved response and render callback a turn
          // after Chrome has accepted the intercepted network response.
          await page.waitForTimeout(250);
          const settled = await expectPanel(panel, 'ETH after BTC response', v => v.symbol === 'ETH' && v.spot.includes('390'));
          assert.equal(settled.spot, eth.spot);
          unavailable = true;
          await page.locator('#switch-BTC').click();
          const partial = await expectPanel(panel, 'Failed BTC spot with public perp still visible', v =>
            v.symbol === 'BTC' && v.market.includes('$540') && /取得不能|利用でき|確認でき|取得でき|unavailable|could not|not available/i.test(v.spot));
          assert.doesNotMatch(partial.spot, /390|560/);
          unavailable = false;
        }
      } finally {
        release?.();
        await page.close();
      }
    }
    // Simulate the user's optional localhost grant for the local-only
    // commentary. Keep all network responses intercepted in this profile.
    if (domFixture) await browser.addInitScript(() => { window.localGrant = true; });
    else await worker.evaluate(() => {
      const contains = chrome.permissions.contains.bind(chrome.permissions);
      chrome.permissions.contains = query => query.origins?.length === 1 &&
        query.origins[0] === 'http://127.0.0.1/*' ? Promise.resolve(true) : contains(query);
    });
    const page = await browser.newPage();
    const panel = await panelDriver(page);
    await page.goto(markets.bulk('ETH'));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    await page.locator('#market').click();
    const preview = async () => {
      await panel.click('#commentary-preview');
      return expectPanel(panel, 'explicit preview before send', state => state.canSend);
    };
    let state = await preview();
    assert.match(state.commentary, ja ? /騰落/ : /change/i);
    assert.equal(requests.length, 0);
    await panel.click('#commentary-send');
    state = await expectPanel(panel, 'commentary and referenced metric', s => s.result.includes('Fixture market commentary.'));
    assert.match(state.commentary, ja ? /根拠.*現物/ : /Based on Spot change/i);
    assert.equal(requests.length, 1);
    assert.equal(requests[0].market, spotSeries.ETH.market);
    assert.deepEqual(Object.keys(requests[0]).sort(), ['asOf', 'market', 'metrics']);
    assert.deepEqual(Object.keys(requests[0].metrics).sort(),
      ['baselineBarCount', 'perpReturnPct', 'spotReturnPct', 'volumeVsMedianRatio']);
    for (const [status, code, message] of [
      [429, 'rate_limited', ja ? /利用制限|上限|制限/ : /limit/i],
      [503, 'commentary_disabled', ja ? /未設定/ : /not configured/i],
      [503, 'upstream_failure', ja ? /取得不能|取得でき|利用でき|接続|応答/ : /unavailable|could not|cannot|failed/i],
    ]) {
      commentaryStatus = status;
      commentaryCode = code;
      const count = requests.length;
      await page.locator('#market').click();
      await preview();
      await panel.click('#commentary-send');
      state = await expectPanel(panel, 'local HTTP ' + status, s => message.test(s.result));
      assert.match(state.spot, /390/);
      assert.equal(requests.length, count + 1);
    }
    for (const venue of ['jupiter', 'gmtrade']) {
      commentaryStatus = 200;
      await page.goto(markets[venue]('SOL'));
      await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
      await page.locator('#market').click();
      const previewState = await preview();
      assert.match(previewState.market, ja ? /オラクル/ : /oracle/i);
      assert.doesNotMatch(previewState.commentary, ja ? /先物騰落率/ : /Perp change/);
      await panel.click('#commentary-send');
      await expectPanel(panel, 'oracle market spot commentary', s => s.result.includes('Fixture market commentary.'));
      assert.ok(Object.hasOwn(requests.at(-1).metrics, 'spotReturnPct'));
      assert.equal(Object.hasOwn(requests.at(-1).metrics, 'perpReturnPct'), false);
    }
    await page.close();
    assert.deepEqual(seenErrors, []);
    console.log('PASS ' + locale + ' · 5 exchanges × 3 assets, missing and delayed spot quotes, explicit commentary and provider errors');
  } finally {
    await browser.close();
  }
}

(async () => {
  const { spotSeries } = await import('../extension/spot-series.js');
  const { jupiterMints } = await import('../extension/markets.js');
  for (const locale of ['en-US', 'ja-JP']) await check(locale, spotSeries, jupiterMints);
})().catch(error => { console.error(error); process.exitCode = 1; });
