// Exercise a real installed extension with a deterministic, mixed-market ledger.
const { replaceJournal } = require('./history-fixture.cjs');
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
    const { manifest } = await workerInfo(browser, 'en');
    const dashboard = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const errors = [], requests = [];
    const page = await browser.newPage();
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(dashboard + '?mode=demo');
    await page.locator('#save:enabled').waitFor();
    // Synthetic data is available on every market without a network request.
    const network = [];
    const received = req => { if (/^https?:/.test(req.url())) network.push(req.url()); };
    page.on('request', received);
    await page.locator('#add-asset').click();
    await page.locator('#asset-code').fill('../DOGE');
    await page.locator('#asset-code').press('Enter');
    assert.equal(await page.locator('#asset').inputValue(), 'SOL');
    await page.locator('#asset-code').fill('1000pepe');
    await page.locator('#asset-code').press('Enter');
    assert.equal(await page.locator('#asset').inputValue(), '1000PEPE');
    for (const symbol of ['1000PEPE', 'BTC', 'ETH']) {
      await page.selectOption('#asset', symbol);
      await page.locator('#save:enabled').waitFor();
      assert.equal(await page.locator('#ticket-symbol').innerText(), symbol + '-PERP');
      assert.match(await page.locator('#similar-regime').innerText(), new RegExp(symbol));
      assert.match(await page.locator('#control-lab').textContent(), new RegExp('Current position in ' + symbol));
      assert.match(await page.locator('.guard-proof').textContent(), /Proved under assumptions.*Counterexample.*Unverified.*Guard v1/);
      const change = page.locator('#position-change');
      await change.locator('summary').click();
      assert.equal(await change.locator('#change-held').inputValue(), '');
      assert.ok(Number(await change.locator('#change-reference').inputValue()) > 0);
      assert.equal(await change.locator('#change-order').inputValue(), '');
      await change.locator('#change-heldSide').selectOption('long');
      await change.locator('#change-orderSide').selectOption('short');
      for (const [key,value] of Object.entries({ held:'2', basis:'100', reference:'110', order:'3', fee:'0', slip:'0' }))
        await change.locator('#change-' + key).fill(value);
      assert.equal(await change.locator('[data-change-type]').getAttribute('data-change-type'), 'reverse');
      assert.equal(await change.locator('[data-change-value=realized]').textContent(), '$20.00');
      assert.equal(await change.locator('[data-change-value=added]').textContent(), '1 ' + symbol);
      await page.locator('#notional').dispatchEvent('input');
      assert.equal(await change.locator('#change-reference').inputValue(), '110');
      await change.getByRole('button', { name:'Use full size' }).click();
      assert.equal(await change.locator('[data-change-type]').getAttribute('data-change-type'), 'close');
      await change.locator('#change-order').fill('1');
      assert.equal(await change.locator('[data-change-type]').getAttribute('data-change-type'), 'reduce');
      await change.locator('#change-compare').fill('3');
      const alternative = change.locator('[data-position-comparison]');
      assert.equal(await alternative.locator('[data-change-type]').getAttribute('data-change-type'), 'reverse');
      assert.equal(await alternative.locator('[data-change-value=realized]').textContent(), '$20.00');
      assert.equal(await alternative.locator('[data-change-value=added]').textContent(), '1 ' + symbol);
      await change.locator('#change-execution').selectOption('reduceOnly');
      assert.match(await alternative.textContent(), /Reduce only exceeds/);
      assert.equal(await alternative.locator('[data-change-value]').count(), 0);
      assert.equal(await change.locator('[data-change-value=realized]').textContent(), '$10.00');
      await change.locator('#change-basis').fill('');
      assert.equal(await change.locator('[data-change-value]').count(), 0);
      await change.locator('summary').click();
      await page.locator('[data-page=journal]').click();
      const journal = page.locator('#review-body');
      const panel = journal.locator('details.exit-comparison');
      await panel.locator(':scope > summary').click();
      await panel.locator('[data-exit-coverage]').filter({ hasText: '48 of 48 comparable' }).waitFor();
      const sample = journal.locator('tr').filter({hasText: 'Sample plan'});
      assert.match(await sample.innerText(), new RegExp(symbol + ' Long'));
      await sample.locator('button').click();
      await journal.locator('.review-comparison').filter({hasText:'Demo plan'}).waitFor();
      assert.match(await journal.locator('.review-detail').innerText(), new RegExp('Quantity .*' + symbol));
      assert.equal(await page.locator('#asset-label').isVisible(), true);
      await page.locator('[data-page=analysis]').click();
    }
    assert.deepEqual(network, []);
    page.off('request', received);
    await replaceJournal(page, history());
    const markets = await page.evaluate(async () => (await import('./review-markets.js')).reviewMarkets);
    let release, delaySol = false, wrongPool = false;
    await browser.route(/^https?:/, async route => {
      const href = route.request().url(), url = new URL(href);
      requests.push(href);
      if (url.origin === 'http://127.0.0.1:8787') {
        const symbol = ['BTC', 'ETH'].find(k => url.pathname === '/v1/markets/' + markets[k].market + '/bars');
        if (!symbol) return route.abort();
        const price = base[symbol];
        return route.fulfill({ headers: { 'access-control-allow-origin': '*' }, json: {
          market: markets[symbol].market, quote: 'USD', priceKind: 'spot', intervalMs: step, freshness: 'fresh',
          knownThrough: Date.now(), gaps: [],
          data: Array.from({ length: 40 }, (_, i) => ({
            startAt: at(i), endAt: at(i + 1), availableAt: at(i + 1), closed: true, revision: 'r1',
            open: price, high: price + 1, low: price - 1, close: price + 1, volume: 100,
          })),
        } });
      }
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
    await page.goto(dashboard + '?venue=bulk&symbol=DOGE%2F..');
    await page.locator('#status').filter({ hasText: 'Invalid ticker' }).waitFor();
    assert.equal(await page.locator('#asset').inputValue(), '');
    assert.ok(await page.locator('#trade-tab').isHidden());
    assert.equal(await page.locator('#ticket-symbol').innerText(), '—');
    assert.equal(requests.length, 0, 'an unsupported market must not load a fallback asset');
    await page.goto(dashboard + '?venue=bulk&symbol=DOGE');
    await page.locator('#status').filter({ hasText: 'Could not load market data' }).waitFor();
    assert.equal(await page.locator('#asset').inputValue(), 'DOGE');
    assert.ok(requests.some(href => href.includes('symbol=DOGE-USD')));
    assert.ok(!requests.some(href => href.includes('symbol=SOL-USD')));
    assert.match(await page.locator('#fundamentals summary').innerText(), /DOGE/);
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
      assert.ok(await page.locator('#provider-label').isVisible());
    };
    await ready('BTC');
    const position = page.locator('#position-change');
    await position.locator('summary').click();
    await position.locator('#change-held').fill('0.2');
    await position.locator('#change-basis').fill('49000');
    await page.locator('#reload').click();
    await ready('BTC');
    assert.equal(await position.locator('#change-held').inputValue(), '0.2');
    assert.equal(await position.locator('#change-basis').inputValue(), '49000');
    assert.equal(await position.locator('#change-reference').inputValue(), String(base.BTC + 1));
    await position.locator('summary').click();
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
    const similar = saved.locator('.plan-similar');
    await similar.locator(':scope > summary').click();
    assert.match(await similar.innerText(), /BTC Long/);
    assert.doesNotMatch(await saved.innerText(), /SOL|ETH/);
    await page.locator('[data-page=analysis]').click();
    delaySol = true;
    // The extension worker owns public reads. A superseded request may
    // finish with a response or be cancelled when the old view disconnects.
    const pending = browser.waitForEvent('request', request => request.url().includes('symbol=SOL-USD'));
    await page.selectOption('#asset', 'SOL');
    const staleRequest = await pending;
    // Subscribe before switching markets. Waiting for response() after the
    // worker cancelled an intercepted request can hang indefinitely.
    const settled = Promise.race(['requestfinished', 'requestfailed'].map(event =>
      browser.waitForEvent(event, request => request === staleRequest)));
    assert.ok(await page.locator('#save').isDisabled());
    await page.selectOption('#asset', 'ETH');
    await ready('ETH');
    assert.equal(await position.locator('#change-held').inputValue(), '');
    assert.equal(await position.locator('#change-basis').inputValue(), '');
    release();
    await settled;
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
    await ready('ETH');
    assert.equal(await book.count(), 0);
    wrongPool = true;
    await page.selectOption('#asset', 'BTC');
    await page.locator('#status').filter({ hasText: 'Could not load market data' }).waitFor();
    assert.ok(await page.locator('#save').isDisabled());
    assert.equal(await page.locator('#last').innerText(), '—');
    assert.equal(requests.some(url => url.includes('fixture') || url.includes('127.0.0.1')), false);
    // The local source is opt-in. A fresh asset selection returns to public
    // data and must not reuse the prior market's API response.
    wrongPool = false;
    await page.evaluate(() => {
      chrome.permissions.request = async ({ origins }) => origins.length === 1 && origins[0] === 'http://127.0.0.1/*';
    });
    for (const symbol of ['BTC', 'ETH']) {
      if (symbol === 'ETH') {
        await page.selectOption('#asset', symbol);
        await ready(symbol);
        assert.equal(await page.locator('#provider').inputValue(), 'public');
      }
      await page.selectOption('#provider', 'local');
      await page.locator('#sources').filter({ hasText: 'via local market API' }).waitFor();
      await ready(symbol);
      await page.locator('#market-details summary').waitFor();
      assert.ok(requests.some(url => url.startsWith('http://127.0.0.1:8787/v1/markets/' + markets[symbol].market + '/bars?')));
    }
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
