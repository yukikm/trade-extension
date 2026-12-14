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
  function event() {
    const callbacks = new Set();
    return { addListener:callback => callbacks.add(callback), removeListener:callback => callbacks.delete(callback),
      emit:value => callbacks.forEach(callback => callback(value)) };
  }
  const sender = () => ({ id:runtime.id, tab:{id:1, url:location.href}, url:location.href,
    frameId:0, documentId:'fixture-document' });
  const runtime = {
    id: 'market-panel-fixture',
    getURL: name => new URL('/__panel__/' + name, location.origin).href,
    onMessage: { addListener: listener => listeners.add(listener), removeListener: listener => listeners.delete(listener) },
    sendMessage(message) {
      return new Promise(resolve => {
        if (![...listeners].some(listener => listener(message, sender(), resolve) === true)) resolve();
      });
    },
    onConnect:event(),
    connect({name}) {
      // Exercise the worker's real session check even without an installed extension.
      const incoming = event(), outgoing = event(), onDisconnect = event();
      let closed = false;
      const disconnect = () => {
        if (closed) return;
        closed = true;
        onDisconnect.emit();
      };
      const port = (onMessage, other) => ({ name, onMessage, onDisconnect, disconnect,
        postMessage:message => queueMicrotask(() => { if (!closed) other.emit(structuredClone(message)); }) });
      runtime.onConnect.emit({ ...port(incoming, outgoing), sender:sender() });
      return port(outgoing, incoming);
    },
  };
  Object.assign(window.chrome, { runtime, tabs: { get: async () => ({ url: location.href }) },
    action: { onClicked: { addListener() {} } }, permissions: { contains: async () => false },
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

function apiData(url, spotSeries) {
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
  if (path.endsWith('/kline')) return { success: true, data: candles(symbol, Number(q.get('end_time')) + 1)
    .map(([t, o, h, l, c, v]) => ({ t, o, h, l, c, v, s: symbol, i: '5m' })) };
  if (path.endsWith('/trades')) return { success: true, data: [
    { event_type: 'fulfill_maker', symbol, price: String(price + 4), created_at: now }] };
  if (path.includes('/candles_v2/')) return { symbol, timeframe: '5m', from: Number(q.get('from')), to: Number(q.get('to')),
    bars: candles(symbol, Number(q.get('to'))).map(([time, open, high, low, close, volume]) => ({
      time, open, high, low, close, volume, tradeCount: 2, isFinal: true })) };
  if (path.endsWith('/fills')) return { hasMore: false, data: [
    { marketSymbol: symbol, price: String(price + 4), timestamp: new Date(now).toISOString() }] };
  if (path.endsWith('/history')) {
    const rows = candles(symbol, (Number(q.get('to')) + 1) * 1000);
    return { s: 'ok', symbol: symbol + 'USD', t: rows.map(r => r[0] / 1000), o: rows.map(r => r[1]),
      h: rows.map(r => r[2]), l: rows.map(r => r[3]), c: rows.map(r => r[4]) };
  }
  if (path.endsWith('/candles')) return { tokenSymbol: symbol, period: '5m',
    candles: candles(symbol, end).map(([t, o, h, l, c]) => [t / 1000, o, h, l, c]) };
  if (path.endsWith('/tickers')) return [{ tokenSymbol: 'SOL', tokenAddress: 'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH',
    updatedAt: now, timestamp: Math.floor(now / 1000), minPrice: String(134n * 10n ** 21n), maxPrice: String(134n * 10n ** 21n) }];
}

function snapshot(panel) {
  return panel.read(root => {
    const panel = root.getElementById('insight');
    const groups = [...panel.querySelectorAll('.fund-brief > section')];
    return {
      symbol: panel.querySelector('h2')?.innerText,
      tabs: groups.map(group => group.querySelector('h3')?.innerText),
      ai: groups[0]?.innerText || '', spot: groups[1]?.innerText || '', news: groups[2]?.innerText || '',
      source: groups[1]?.querySelector('a')?.href,
      hasSetup: !!groups[0]?.querySelector('.detail-action')?.checkVisibility(),
      extras: !!panel.querySelector('#market-view, #market-quote, #market-venue, #imported-metrics, #commentary-preview, #commentary-send'),
      overflow: panel.scrollWidth - panel.clientWidth,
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

async function check(locale, spotSeries) {
  const args = ['--host-resolver-rules=MAP * ~NOTFOUND'];
  const options = launchOptions(false, true, locale);
  options.args.push(...args);
  const browser = domFixture ? await chromium.launchPersistentContext('', options) : await launchInstalled(locale, args);
  const ja = locale === 'ja-JP';
  const unexpected = [];
  const seenErrors = [];
  let unavailable = false;
  let held, release, oldSpotFinished;
  const missingSettings = ja ? /未接続/ : /not connected/i;
  const headings = ja ? ['AIの講評', 'CoinGecko', '関連記事'] : ['AI review', 'CoinGecko', 'Related news'];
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
      if (req.method() === 'POST' || /\/(l2book|book|orderbook|rates|pool-info|info\/prices)(?:\/|$)/.test(url.pathname)) {
        unexpected.push(req.method() + ' ' + url.pathname);
        return route.abort();
      }
      if (url.hostname === 'api.geckoterminal.com') {
        if (held && url.searchParams.get('limit') === '13' && url.pathname.includes(spotSeries.BTC.pool)) {
          const gate = held;
          held = null;
          await gate;
          await route.fulfill({ headers: { 'Access-Control-Allow-Origin': '*' }, json: apiData(url, spotSeries) });
          oldSpotFinished();
          return;
        }
        if (unavailable) return route.fulfill({ status: 503, headers:{'Access-Control-Allow-Origin':'*'}, json: {} });
      }
      const data = apiData(url, spotSeries);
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
          const view = await expectPanel(panel, [locale, venue, symbol].join(' '), state =>
            state.symbol === symbol && missingSettings.test(state.news) && state.spot.includes('$' + (prices[symbol] + 20)));
          assert.deepEqual(view.tabs, headings);
          assert.equal(view.extras, false, 'Market should have no second analysis screen or order-book widgets');
          assert.ok(view.overflow <= 1, 'Market must fit the extension width');
          assert.ok(view.hasSetup, 'Unpaired users should be able to connect from the review');
          assert.match(view.ai, ja ? /接続/ : /connect/i);
          assert.match(view.spot, /\$456/);
          assert.match(view.spot, /UTC/);
          assert.match(view.spot, ja ? /5分足の騰落率/ : /5 min change/);
          assert.equal(view.source, 'https://www.coingecko.com/');
          assert.deepEqual(unexpected, [], 'Unpaired Market must not submit an AI request or fetch unrelated metrics');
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
          const partial = await expectPanel(panel, 'Failed BTC spot is explicit', v =>
            v.symbol === 'BTC' && missingSettings.test(v.news) && /取得できません|unavailable/i.test(v.spot));
          assert.deepEqual(partial.tabs, headings);
          assert.doesNotMatch(partial.spot, /390|540|560/, 'Do not substitute an ETH quote or the exchange price');
          unavailable = false;
          await panel.read(root => root.querySelector('#market-metrics .fund-search').focus());
          await page.keyboard.press('Enter');
          await expectPanel(panel, 'BTC retry', v => v.symbol === 'BTC' && v.spot.includes('$560'));
        }
      } finally {
        release?.();
        await page.close();
      }
    }
    assert.deepEqual(unexpected, []);
    assert.deepEqual(seenErrors, []);
    console.log('PASS ' + locale + ' · 5 exchanges × 3 assets, three sections, unpaired fallback, missing/delayed spot and retry');
  } finally {
    await browser.close();
  }
}

(async () => {
  const { spotSeries } = await import('../extension/spot-series.js');
  for (const locale of ['en-US', 'ja-JP']) await check(locale, spotSeries);
})().catch(error => { console.error(error); process.exitCode = 1; });
