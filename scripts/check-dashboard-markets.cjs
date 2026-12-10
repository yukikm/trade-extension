// Exercise a real installed extension with a deterministic, mixed-market ledger.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const step = 300000, end = Math.floor(Date.now() / step) * step;
const base = { SOL: 100, BTC: 50000, ETH: 2000 };
const at = i => end - (40 - i) * step;

function history() {
  const events = [];
  for (const [symbol, price] of Object.entries(base)) {
    const fill = { account: 'fixture', symbol: symbol + '-USD', venue: 'bulk', type: 'fill', quantity: 1, fee: 0 };
    events.push(
      { ...fill, id: symbol + '-open', time: at(28), price, side: 'buy' },
      { ...fill, id: symbol + '-close', time: at(32), price: price * 1.01, side: 'sell' }
    );
  }
  return { version: 1, startsFlat: true, events };
}

(async () => {
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    browser.setDefaultTimeout(8000);
    const { manifest } = await workerInfo(browser);
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const errors = [], requests = [];
    const page = await browser.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(dashboard + '?mode=demo');
    await page.locator('#save:enabled').waitFor();
    const markets = await page.evaluate(async ledger => {
      localStorage.setItem('perp-review.history.v1', JSON.stringify(ledger));
      return (await import('./review-markets.js')).reviewMarkets;
    }, history());
    let release, delaySol = false, wrongPool = false;
    await browser.route(/^https?:/, async route => {
      const href = route.request().url(), url = new URL(href);
      requests.push(href);
      const pool = ['BTC', 'ETH'].find(k => url.pathname.includes(markets[k].pool));
      const symbol = pool || (url.host.includes('gecko') ? 'SOL' : /SOL|BTC|ETH/.exec(href)?.[0]);
      const price = base[symbol];
      if (!price) return route.abort();
      const bars = Array.from({ length: 40 }, (_, i) => [at(i), price, price + 1, price - 1, price + 1, 100]);
      if (url.host === 'api.geckoterminal.com') {
        const spec = markets[wrongPool ? 'ETH' : symbol];
        const meta = { base: { address: spec.token, coingecko_coin_id: spec.coin },
          quote: { address: spec.counter, coingecko_coin_id: spec.counterCoin } };
        return route.fulfill({ json: { meta, data: { attributes: {
          ohlcv_list: bars.map(([t, ...values]) => [t / 1000, ...values]),
        } } } });
      }
      if (url.pathname.endsWith('/klines')) {
        if (symbol === 'SOL' && delaySol) {
          await new Promise(resolve => { release = resolve; });
        }
        return route.fulfill({ json: bars });
      }
      const snapshot = { symbol: symbol + '-USD', timestamp: Date.now() * 1e6 };
      if (url.pathname.endsWith('/l2book')) return route.fulfill({ json: {
        ...snapshot, updateType: 'snapshot', levels: [
          [{ px: price - 1, sz: 1 }], [{ px: price, sz: 0.002 }, { px: price + 100, sz: 0.002 }],
        ],
      } });
      if (url.pathname.includes('/ticker/')) return route.fulfill({ json: {
        ...snapshot, markPrice: price, fundingRate: 0.001, openInterest: 10,
      } });
      return route.abort();
    });
    await page.goto(dashboard + '?venue=bulk&symbol=DOGE');
    await page.locator('#status').filter({ hasText: 'Market data for DOGE is unavailable' }).waitFor();
    assert.equal(await page.locator('#asset').inputValue(), '');
    assert.ok(await page.locator('#trade-tab').isHidden());
    assert.equal(await page.locator('#ticket-symbol').innerText(), '—');
    assert.equal(requests.length, 0, 'an unsupported market must not load a fallback asset');
    await page.selectOption('#asset', 'SOL');
    await page.locator('#save:enabled').waitFor();
    assert.equal(await page.locator('#ticket-symbol').innerText(), 'SOL-PERP');
    assert.ok(await page.locator('#trade-tab').isVisible());
    assert.ok(requests.some(url => url.includes('symbol=SOL-USD')));
    await page.goto(dashboard + '?venue=bulk&symbol=BTC');
    const ready = async symbol => {
      await page.locator('#save:enabled').waitFor();
      assert.equal(await page.locator('#asset').inputValue(), symbol);
      assert.equal(await page.locator('#ticket-symbol').innerText(), symbol + '-PERP');
      assert.ok((await page.locator('#trade-tab').getAttribute('href')).endsWith('/' + symbol + '-USD'));
      assert.ok((await page.locator('#sources').innerText()).includes(symbol === 'BTC' ? 'cbBTC/USDC' : 'WETH/USDC'));
      assert.equal(await page.locator('#last').innerText(), '$' + (base[symbol] + 1).toLocaleString('en-US') + '.00');
      assert.equal(await page.locator('#similar-stats [data-stat=count]').innerText(), '1');
      assert.ok((await page.locator('#similar-stats [data-stat=mean]').innerText()).includes('$' + base[symbol] / 100 + '.00'));
      assert.ok(await page.locator('#window-label').isHidden());
      assert.ok(await page.locator('#provider-label').isHidden());
    };
    await ready('BTC');
    await page.locator('#notional').fill('100');
    await page.locator('#compareNotional').fill('210');
    await page.locator('#venue-metrics summary').click();
    await page.getByRole('button', { name: 'Get latest public BTC data' }).click();
    const book = page.locator('.book-impact');
    await book.waitFor();
    assert.match(await book.innerText(), /Buy 100 USD · Average price 50,000 USD/);
    assert.match(await book.innerText(), /Insufficient depth/);
    // The raw input exceeds the available $200.20 even though valueAsNumber
    // rounds it down to exactly the displayed depth.
    await page.locator('#compareNotional').fill('200.20000000000000001');
    assert.match(await book.innerText(), /Buy 200\.20000000000000001 USD · Insufficient depth\. Visible amount 200\.2 USD/);
    await page.locator('#compareNotional').fill('200.2000000000000000000000000000001');
    assert.match(await book.innerText(), /Enter a notional within the allowed range/);
    await page.locator('#compareNotional').fill('200.2');
    assert.doesNotMatch(await book.innerText(), /Insufficient depth/);
    await page.locator('#compareNotional').fill('200');
    assert.match(await book.innerText(), /Buy 200 USD · Average price 50,049/);
    await page.locator('#save').click();
    await page.getByText('Plan saved.', { exact: true }).waitFor();
    await page.locator('#similar').click();
    await page.locator('#review-body .review-similar').waitFor();
    assert.match(await page.locator('#review-body .review-source').innerText(), /5-minute BTC spot/);
    await page.locator('[data-page=plans]').click();
    const saved = page.locator('.plan-item');
    await saved.locator('.plan-similar summary').click();
    assert.match(await saved.innerText(), /BTC Long/);
    assert.doesNotMatch(await saved.innerText(), /SOL|ETH/);
    await page.locator('[data-page=analysis]').click();
    delaySol = true;
    const pending = page.waitForRequest(request => request.url().includes('symbol=SOL-USD'));
    await page.selectOption('#asset', 'SOL');
    await pending;
    assert.ok(await page.locator('#save').isDisabled());
    await page.selectOption('#asset', 'ETH');
    await ready('ETH');
    const response = page.waitForResponse(res => res.url().includes('symbol=SOL-USD'));
    release();
    await response;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await ready('ETH');
    assert.equal(await book.count(), 0);
    wrongPool = true;
    await page.selectOption('#asset', 'BTC');
    await page.locator('#status').filter({ hasText: 'Could not load market data' }).waitFor();
    assert.ok(await page.locator('#save').isDisabled());
    assert.equal(await page.locator('#last').innerText(), '—');
    assert.equal(requests.some(url => url.includes('fixture') || url.includes('127.0.0.1')), false);
    await page.goto(dashboard + '?venue=jupiter&symbol=BTC&side=short');
    const link = page.locator('#trade-tab');
    await link.waitFor();
    assert.equal(await link.getAttribute('href'), 'https://jup.ag/perps/short/SOL-BTC');
    await page.locator('input[name=side][value=long]').check({ force: true });
    assert.equal(await link.getAttribute('href'), 'https://jup.ag/perps/long/SOL-BTC');
    assert.deepEqual(errors, []);
    console.log('PASS installed dashboard · BTC/ETH market, book impact, similar trades, saved plan, stale SOL and pool mismatch');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
