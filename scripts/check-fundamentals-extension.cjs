// On-demand fixture news → loopback API → installed MV3 → fixture Responses API. A 1-minute rise
// and the opposite 5-minute simulation price must never become interchangeable.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

(async () => {
  const { createMarketServer } = await import('../server/market-api.js');
  const { openLocalCollection } = await import('../server/fundamentals-local.js');
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
  const errors = [], models = [], queries = [], newsRequests = [];
  let server, page;
  try {
    const { worker, manifest } = await workerInfo(browser, 'en');
    const extension = 'chrome-extension://' + manifest.id;
    const pairingCode = randomBytes(32).toString('base64url');
    const searchCode = randomBytes(32).toString('base64url');
    const hour = 3600000, base = Math.floor(Date.now() / hour) * hour - hour;
    const bar = { exchange: 'BULK', symbol: 'SOL-USD', start: base + 120000,
      minutes: 1, open: 100, high: 101, low: 99, close: 101 };
    const fundamentalsEnv = {
      CRYPTOBRIEFING_KEY: 'fixture',
      FUNDAMENTALS_EXTENSION_ORIGIN: extension, FUNDAMENTALS_PAIRING_CODE: searchCode,
      FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
      FUNDAMENTALS_LICENSE: JSON.stringify({ scope:'local', provider:'cryptobriefing', historyDays:30,
        id:'test', holder:'test', verifiedAt:1,
        expiresAt:Date.now() + hour, rights:['fetch','process','store','display','externalAI','translate','derivatives','retention'],
        delayMs:0, retentionMs:300000, requestsPerDay:200, requestMicros:0, dailyMicros:0, searchLimit:12 }),
    };
    const news = new Map([
      [base - 900000, { id: 3, headline: 'Payments provider adds 1000PEPE support',
        summary: 'A payments provider has added the token to its list of settlement options for merchants.' }],
      [base - 600000, { id: 1, headline: '<b>Solana</b> adopted for payments',
        summary: 'The company said it will use the network for payments for all of its merchants in the United States.' }],
      [bar.start, { id: 2, headline: 'Exchange pauses Solana withdrawals',
        summary: 'The exchange has temporarily suspended all withdrawals of Solana while it performs scheduled maintenance.' }],
    ]);
    const comparison = {
      previous: { at:base - 24 * hour, priceUsd:98, marketCapUsd:980000, volume24hUsd:50000 },
      current: { at:base, priceUsd:102, marketCapUsd:1020000, volume24hUsd:65000 },
    };
    const synthesis = { refs:['F1'],
      summary:'Payment adoption could support demand. CoinGecko prices and the spot pool both rose over different periods.' };
    const tokens = [
      { symbol:'1000PEPE', address:'asset', coingecko_coin_id:'pepe-contract' },
      { symbol:'USDC', address:'quote', coingecko_coin_id:'usd-coin' },
    ];
    const discovery = { included:tokens.map(attributes => ({type:'token', id:'eth_' + attributes.address, attributes})),
      data:[{id:'eth_sample', type:'pool', attributes:{address:'sample', reserve_in_usd:'50000'}, relationships:{
        base_token:{data:{id:'eth_asset',type:'token'}}, quote_token:{data:{id:'eth_quote',type:'token'}},
      }}] };
    const collection = openLocalCollection(fundamentalsEnv, ':memory:', {
      fetcher: async (url, init) => {
        const request = new URL(url), params = request.searchParams;
        if (request.origin === 'https://api.geckoterminal.com') {
          assert.equal(params.get('query'), '1000PEPE');
          assert.equal(init.headers, undefined);
          return Response.json(discovery);
        }
        if (request.origin === 'https://api.coingecko.com') {
          assert.equal(request.pathname, '/api/v3/coins/solana/market_chart/range');
          assert.equal(init.headers['x-cg-demo-api-key'], 'market-fixture');
          const series = key => Object.values(comparison).map(point => [point.at, point[key]])
            .concat([[base + hour, 999]]);
          return Response.json({ prices:series('priceUsd'), market_caps:series('marketCapUsd'),
            total_volumes:series('volume24hUsd') });
        }
        assert.equal(request.origin, 'https://api.cryptobriefing.com');
        assert.equal(init.headers['X-API-Key'], 'fixture');
        assert.equal(params.get('source'), null);
        newsRequests.push(request.href);
        return Response.json([...news].reverse().flatMap(([time, story]) => {
          const symbol = story.id === 3 ? '1000PEPE' : 'SOL';
          const public_id = symbol === 'SOL' ? 'cg:solana' : 'cg:pepe-contract';
          const date = new Date(time).toISOString().slice(0,10);
          if (params.get('public_id') !== public_id || date < params.get('from_date') || date > params.get('to_date')) return [];
          return [{ id:'abcd1234-1234-4321-9876-abcdef01234' + story.id, source_type:'article', version:1,
            timestamp:time / 1000, corrected_at:null, tickers:[{ symbol, public_id, asset_class:'crypto' }],
            headline:story.headline, short_context:story.summary, source_url:'https://cryptobriefing.com/fixture/' + story.id }];
        }));
      },
    });
    let contradict = false;
    server = createMarketServer({ pairingCode, explanationsEnabled: true, modelKey: 'fixture', fundamentalsEnv,
      fundamentalsCollector: {
        search(query) {
          queries.push(query);
          return collection.search(query);
        }, close: collection.close,
      },
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        const input = JSON.parse(JSON.parse(init.body).input);
        models.push(input);
        assert.ok(input.review);
        const output = { synthesis:contradict ? { ...synthesis, refs:['F9'] } : synthesis };
        return Response.json({ status:'completed', output:[{ type:'message', role:'assistant', status:'completed',
          content:[{ type:'output_text', text:JSON.stringify(output) }] }] });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await worker.evaluate(({port, tokens, discovery}) => {
      const original = fetch;
      chrome.permissions.contains = async ({ origins }) => origins?.[0] === 'http://127.0.0.1/*';
      globalThis.fetch = async (target, init) => {
        const url = new URL(target);
        if (url.href.startsWith('http://127.0.0.1:8787/v2/'))
          return original(url.href.replace(':8787/', ':' + port + '/'), init);
        const spot = url.hostname === 'api.geckoterminal.com';
        if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
          throw Error('Unknown fixture');
        const params = url.searchParams;
        if (spot && url.pathname.endsWith('/search/pools') && params.get('query') === '1000PEPE')
          return Response.json(discovery);
        const minute = spot ? params.get('aggregate') === '1' : params.get('interval') === '1m';
        const end = spot ? (+params.get('before_timestamp') + 1) * 1000 : +params.get('endTime') + 1;
        const bars = Array.from({length:80}, (_, i) => [
          (end - (80 - i) * (minute ? 60000 : 300000)) / (spot ? 1000 : 1), 100, 101, 99, minute ? 101 : 99, 10,
        ]);
        return Response.json(spot ? {data:{attributes:{ohlcv_list:bars}},
          ...(params.get('token') === 'asset' && {meta:{base:tokens[0],quote:tokens[1]}})} : bars);
      };
    }, {port:server.address().port, tokens, discovery});
    page = await browser.newPage();
    page.setDefaultTimeout(10000);
    page.on('pageerror', error => errors.push(error.message));
    await page.route(/^https?:/, route => route.abort());
    await page.goto(extension + '/dashboard.html?venue=bulk&symbol=SOL&bar=' + encodeURIComponent(JSON.stringify(bar)));
    await page.locator('#save:enabled').waitFor();
    await page.evaluate(() => { chrome.permissions.request = async () => true; });
    for (const [selector, code, connected] of [
      ['#fundamentals-settings', searchCode, 'Disconnect search'], ['#ai-settings', pairingCode, 'Disconnect'],
    ]) {
      const settings = page.locator(selector);
      if (selector === '#fundamentals-settings') {
        // The initial status lookup must not erase a code entered while it is pending.
        await settings.evaluate((el, value) => {
          el.open = true;
          el.querySelector('input').value = value;
        }, code);
        await settings.getByText('Search disconnected', {exact:true}).waitFor();
        assert.equal(await settings.locator('input').inputValue(), code);
      } else {
        await settings.locator('summary').click();
        await settings.locator('input:visible').first().fill(code);
      }
      await settings.locator('button:visible').first().click();
      await settings.getByRole('button', { name: connected, exact:true }).waitFor();
      await settings.locator('summary').click();
    }
    assert.equal(queries.length, 0);
    const box = page.locator('#fundamentals');
    async function preview() {
      if (!await box.locator('.fund-host[open]').count()) await box.locator('.fund-host > summary').click();
      await box.locator('.fund-preview').click();
      return JSON.parse(await box.locator('pre').textContent());
    }
    // A newer sample inside the rounded search bucket must stay out of
    // both the reviewed data and the request sent for this specific candle.
    fundamentalsEnv.COINGECKO_DEMO_API_KEY = 'market-fixture';
    const minute = await preview();
    assert.deepEqual(minute.coinGecko, comparison);
    assert.deepEqual(minute.review, { kind:'candle' });
    assert.match(await box.locator('.fund-prices').innerText(), /1.02M/);
    assert.match(await box.locator('.fund-stats').innerText(), /\+30%/);
    await box.locator('.fund-more-market > summary').click();
    assert.match(await box.locator('.fund-more-market').innerText(), /Volume \/ prior 12-bar median/);
    await box.locator('.fund-more-market > summary').click();
    assert.deepEqual(await box.locator('.fund-brief > section > h3').allInnerTexts(), ['AI review', 'CoinGecko', 'Related news']);
    assert.equal(minute.market.start, bar.start);
    assert.equal(minute.market.price, '1');
    assert.deepEqual(minute.articles.map(a => a.relation), ['before','inside']);
    assert.equal(minute.articles[0].headline, 'Solana adopted for payments');
    assert.equal(minute.articles[0].source, 'cryptobriefing');
    assert.equal(await box.locator('.fund-card a').first().getAttribute('href'),
      'https://cryptobriefing.com/fixture/2');
    assert.equal(models.length, 0);
    await box.locator('.fund-submit').click();
    await box.locator('.fund-reading').waitFor();
    assert.deepEqual(models, [minute]);
    assert.equal(await box.locator('.fund-reading').innerText(), synthesis.summary);
    assert.match(await box.locator('article').last().innerText(), /Cited/);
    // Keep exercising the original, spot-only contract when no key is set.
    delete fundamentalsEnv.COINGECKO_DEMO_API_KEY;
    const chart = page.locator('#chart [role=slider]');
    await page.locator('#dailyPnl').evaluate(el => { el.closest('details').open = true; });
    await page.locator('#dailyPnl').fill('12');
    await chart.press('End');
    assert.equal(await page.locator('#dailyPnl').inputValue(), '');
    await chart.press('ArrowLeft');
    await chart.press('End');
    assert.equal(await box.locator('.fund-reading').count(), 0);
    const five = await preview();
    assert.ok(!Object.hasOwn(five, 'coinGecko'));
    assert.equal(five.market.end, base);
    assert.equal(five.market.price, '-1');
    assert.equal(five.articles.length, 1);
    assert.equal(queries.at(-1).bucketEnd, base);
    assert.equal(await box.locator('.fund-later article').count(), 1);
    await box.getByRole('button', {name:'Cancel', exact:true}).click();
    assert.deepEqual(await preview(), five);
    await box.locator('pre').evaluate(node => { node.textContent = 'Changed after preview'; });
    await box.locator('.fund-submit').click();
    await box.getByText(/stale_snapshot/).waitFor();
    await box.locator('.fund-host > summary').click();
    await box.locator('.fund-brief').waitFor({state:'detached'});
    assert.equal(models.length, 1);
    // Both fills share the same remote bucket. The later story, the exact
    // fill times and the private ledger identity must stay out of entry input.
    const account = 'fixture-private-wallet';
    const events = ['buy','sell'].map((side, i) => ({
      type:'fill', venue:'bulk', account, id:account + i, symbol:'SOL-USD',
      time:base + (i ? 660123 : 60123), side, quantity:'1', fee:'0.01', price:'100',
    }));
    await require('./history-fixture.cjs').replaceJournal(page, { version:1, startsFlat:true, events });
    const priorSearches = queries.length;
    const altered = await page.evaluate(async () => {
      const { positionContexts } = await import('./fundamentals-position.js');
      const { reviewPositions, loadStoredHistory } = await import('./review-history.js');
      const file = await loadStoredHistory();
      const { context } = positionContexts(reviewPositions(file).closed[0], file);
      const port = chrome.runtime.connect({ name:'perp-fundamentals-v1' });
      return new Promise(resolve => {
        port.onMessage.addListener(resolve);
        port.postMessage({ op:'search', locale:'en', context:{ ...context, time:context.time + 1 } });
      });
    });
    assert.equal(altered.erase, true);
    assert.equal(queries.length, priorSearches);
    await page.locator('[data-page="journal"]').click();
    await page.locator('#review-body tr button[aria-expanded=false]').last().click();
    const selected = page.locator('#review-body .review-detail .fund-host');
    await selected.locator('.fund-preview').waitFor();
    for (const phase of ['open','close']) {
      await selected.locator('[value=' + phase + ']').click();
      assert.equal(await selected.locator('pre').count(), 0);
      await selected.locator('.fund-preview').click();
      const input = JSON.parse(await selected.locator('pre').textContent());
      assert.deepEqual(input.review, {kind:'trade', action:phase, side:'long'});
      assert.equal(await selected.locator('.fund-later article').count(), phase === 'open' ? 1 : 0);
      assert.equal(input.articles.length, phase === 'open' ? 1 : 2);
      assert.equal(input.market.end, base + (phase === 'open' ? 0 : 600000));
      assert.ok(!JSON.stringify(input).includes(account));
      assert.deepEqual(queries.at(-1), { version:1, reviewVersion:1, asset:'SOL', hours:25, bucketEnd:base + hour });
      if (phase === 'close') {
        await selected.locator('.fund-submit').click();
        await selected.locator('.fund-reading').waitFor();
        assert.equal(await selected.locator('.fund-reading').innerText(), synthesis.summary);
        assert.deepEqual(models, [minute, input]);
      }
    }
    await page.evaluate(async account => {
      const { previewErasure, confirmErasure } = await import('./account-erasure.js');
      const scope = { venue:'bulk', account };
      await confirmErasure(scope, await previewErasure(scope), []);
    }, account);
    await selected.waitFor({state:'detached'});
    assert.equal(models.length, 2);

    // The source owns the in-panel preview. Cancel and re-open without
    // losing the selection, repeating the search, or sending anything.
    const tab = await browser.newPage();
    const exchange = 'https://app.bulk.trade/trade/SOL-USD';
    await tab.route(/^https?:/, route => route.request().url() === exchange ?
      route.fulfill({contentType:'text/html',body:'<h1 style="margin-left:410px">SOL-USD</h1>'}) : route.abort());
    await tab.goto(exchange);
    await tab.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(tab);
    await tab.locator('h1').click();
    await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-preview')), 8000, 'panel news');
    const searches = queries.length;
    const handoff = await panel.openDetail('Get AI review', '.fund-submit');
    const previewText = await handoff.locator('pre').textContent();
    await handoff.getByRole('button', {name:'Cancel', exact:true}).click();
    await panel.waitForClose(handoff);
    assert.ok(await panel.read(root => root.querySelector('.fund-preview')?.checkVisibility()));
    const reopened = await panel.openDetail('Get AI review', '.fund-submit');
    assert.equal(await reopened.locator('pre').textContent(), previewText);
    assert.equal(queries.length, searches);
    await tab.evaluate(() => history.pushState(null, '', '/trade/ETH-USD'));
    await panel.waitForClose(reopened);
    await tab.close();
    assert.equal(models.length, 2);
    // No route ticker. Follow only the active heading, including when a
    // switch to a different contract leaves the original tab URL unchanged.
    const screen = await browser.newPage();
    await screen.route('https://app.bulk.trade/**', route => route.fulfill({ contentType:'text/html',
      body:`<h1>PEPE-USD</h1><div role="listbox"><h1>BTC-USD</h1></div>
        <table aria-label="Trade History" style="margin-left:430px">
        <thead><tr><th>Market</th><th>Side</th><th>Quantity</th><th>Entry price</th>
        <th>Exit price</th><th>Time (UTC)</th><th>Realized PnL</th></tr></thead>
        <tbody><tr><td id="historical">SOL-USD</td><td>Long</td><td>2 SOL</td><td>100</td>
        <td>105</td><td>${new Date(base + 60123).toISOString()}</td><td>10</td></tr></tbody></table>` }));
    await screen.goto('https://app.bulk.trade/trade?symbol=SOL');
    const live = await panelDriver(screen);
    await live.click('#panel-market');
    const ready = asset => pauseUntil(() => live.read((root, asset) =>
      root.querySelector('#market-metrics')?.parentElement.querySelector('h2')?.textContent.startsWith(asset) &&
      !!root.querySelector('#market-metrics .fund-brief'), asset), 8000, 'selected market ' + asset);
    await ready('PEPE');
    await screen.locator('body > h1').evaluate(node => { node.textContent = '1000PEPE-USD'; });
    await ready('1000PEPE');
    assert.equal(await live.read(root => root.querySelector('#panel-order').hidden), true);
    await pauseUntil(() => live.read(root => !!root.querySelector('.fund-preview')), 8000, 'discovered market news');
    assert.equal(queries.at(-1).asset, '1000PEPE');
    assert.equal(new URL(newsRequests.at(-1)).searchParams.get('public_id'), 'cg:pepe-contract');
    const consent = await live.openDetail('Get AI review', '.fund-submit');
    const approved = JSON.parse(await consent.locator('pre').textContent());
    assert.equal(approved.asset, '1000PEPE');
    assert.equal(models.length, 2);
    assert.deepEqual(approved.review, {kind:'market'});
    await consent.locator('.fund-enable').click();
    await live.waitForClose(consent);
    await pauseUntil(() => live.read(root => !!root.querySelector('.fund-reading')), 8000, 'inline review');
    assert.deepEqual(models[2], approved);
    assert.ok(await live.read(root => root.querySelector('.fund-card')?.checkVisibility() &&
      !root.querySelector('.fund-preview,#market-view')), 'sources and review stay in Market');
    assert.ok(await live.read(root => {
      const headline = root.querySelector('.fund-news article a').getBoundingClientRect();
      return headline.top >= root.querySelector('.panel-head').getBoundingClientRect().bottom &&
        headline.bottom <= root.querySelector('.card').getBoundingClientRect().bottom;
    }), 'the first report is visible without scrolling');
    await live.click('Related news (1) ↓');
    assert.equal(await live.read(root => root.activeElement?.textContent), 'Related news');
    fundamentalsEnv.COINGECKO_DEMO_API_KEY = 'market-fixture';
    await screen.locator('#historical').click();
    await pauseUntil(() => live.read(root => !!root.querySelector('#imported-metrics .fund-reading')), 8000, 'historical trade');
    const trade = models[3];
    assert.deepEqual(trade.review, {kind:'trade', side:'long', action:'close'});
    assert.deepEqual(trade.coinGecko, comparison);
    assert.equal(trade.market.end, base);
    assert.equal(trade.asset, 'SOL');
    assert.equal(trade.articles.length, 1);
    assert.equal(await live.read(root => root.querySelectorAll('.fund-later article').length), 1);
    assert.ok(!JSON.stringify(trade).includes(String(base + 60123)));
    await live.click('Turn off auto review');
    delete fundamentalsEnv.COINGECKO_DEMO_API_KEY;
    await live.click('#panel-review');
    const verifyPlans = async symbol => {
      const plans = await live.openDetail('#review-plans');
      assert.equal(new URL(plans.url()).hash, '#plans');
      assert.equal(new URL(plans.url()).searchParams.get('symbol'), symbol);
      await plans.locator('#plans:visible').waitFor();
      assert.equal(await plans.locator('#asset').inputValue(), symbol ?? '');
      await live.closeDetail(plans);
    };
    await verifyPlans('1000PEPE');
    await live.click('#panel-market');
    await ready('1000PEPE');
    await screen.locator('body > h1').evaluate(node => node.after(Object.assign(document.createElement('h1'), {textContent:'BTC-USD'})));
    await pauseUntil(() => live.read(root => root.querySelector('#panel-market').hidden &&
      !root.querySelector('.fund-preview') && !root.querySelector('#market-view')), 8000, 'ambiguous selection');
    await verifyPlans(null);
    await screen.close();
    await page.goto(extension + '/dashboard.html?venue=bulk&symbol=1000PEPE');
    await page.locator('#save:enabled').waitFor();
    const fresh = await preview();
    assert.equal(fresh.asset, '1000PEPE');
    assert.equal(fresh.market.pool, 'gt:1000PEPE:eth:sample');
    assert.deepEqual(fresh.articles.map(a => a.headline), ['Payments provider adds 1000PEPE support']);
    await box.locator('.fund-submit').click();
    await box.locator('.fund-reading').waitFor();
    assert.deepEqual(models[4], fresh);
    assert.equal(await box.locator('.fund-reading').innerText(), synthesis.summary);
    // A fabricated article reference must withhold the review and keep the originals.
    await page.goto(extension + '/dashboard.html?venue=bulk&symbol=SOL&bar=' + encodeURIComponent(JSON.stringify(bar)));
    await page.locator('#save:enabled').waitFor();
    fundamentalsEnv.COINGECKO_DEMO_API_KEY = 'market-fixture';
    assert.deepEqual(await preview(), minute);
    contradict = true;
    await box.locator('.fund-submit').click();
    await box.locator('.fund-error').waitFor();
    assert.match(await box.locator('.fund-error').innerText(), /Withheld.*1 standard use/);
    assert.equal(await box.locator('article').count(), 2);
    assert.equal(await box.locator('.fund-submit,.fund-reading').count(), 0);
    assert.equal(models.length, 6);
    assert.ok(newsRequests.length >= 8);
    assert.ok(queries.every(q => q.reviewVersion === 1));
    assert.deepEqual(errors, []);
    console.log('PASS installed fundamentals, independent pairing, matching preview, 1m selection and 5m reselection');
  } catch (error) {
    console.error('models', models.map(m=>m.review), 'queries', queries.length);
    if (page) console.error(await page.locator('#status,#fundamentals,#fundamentals-settings,#ai-settings,.review-detail .fund-host').allTextContents(), errors);
    throw error;
  } finally {
    await browser.close();
    server?.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
