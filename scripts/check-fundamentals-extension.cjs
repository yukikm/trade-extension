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
      summary:'Payment adoption could support demand. CoinGecko prices and the spot pool both rose over different periods.',
      detail:{
        market:'Higher daily volume indicates more trading activity but does not identify the buyers.',
        news:'A payments provider added settlement options for merchants. This may make the asset easier to use.',
        risks:'The report does not establish how many merchants will use the service or explain the price move.',
      } };
    const tradeComment = {
      open:'A long entry had some support from rising spot prices and payment adoption. Next time, did the volume increase extend beyond the announcement?',
      close:'The case for closing the long was mixed because a payment announcement gave little evidence of actual use. Next time, was adoption confirmed by merchants?',
    };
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
            .concat([[base + hour, ({priceUsd:99,marketCapUsd:990000,volume24hUsd:72000})[key]]]);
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
    let contradict = false, holdSearch;
    const firstReview = Promise.withResolvers();
    server = createMarketServer({ pairingCode, explanationsEnabled: true, modelKey: 'fixture', fundamentalsEnv,
      fundamentalsCollector: {
        async search(query) {
          queries.push(query);
          if (holdSearch) await holdSearch.promise;
          return collection.search(query);
        }, close: collection.close,
      },
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        const request = JSON.parse(init.body);
        const input = JSON.parse(request.input);
        models.push(input);
        assert.ok(input.review);
        assert.ok(request.text.format.schema.properties.synthesis.required.includes('detail'));
        if (models.length === 1) await firstReview.promise;
        const output = { synthesis:{ ...synthesis, ...(contradict && {refs:['F9']}) } };
        if (input.review.kind === 'trade') {
          assert.match(request.instructions, /Next time/);
          output.synthesis.summary = tradeComment[input.review.action];
        } else assert.doesNotMatch(request.instructions, /Next time/);
        if (input.retrospective) {
          assert.equal(input.review.kind, 'trade');
          assert.ok(request.text.format.schema.properties.synthesis.required.includes('retrospective'));
          output.synthesis.retrospective = {
            summary:'Withdrawal restrictions added uncertainty. Spot prices subsequently fell, but the report alone cannot explain the decline.',
            refs:input.retrospective.articles.map(row => row.ref),
          };
        }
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
    const preferences = page.locator('.utilities > details.ai-consent');
    const dashboardAuto = preferences.getByRole('checkbox', {name:'Auto review'});
    await preferences.locator('summary').click();
    await preferences.locator('input:enabled').waitFor();
    assert.equal(await dashboardAuto.isChecked(), true);
    assert.match(await preferences.innerText(), /OpenAI/);
    await preferences.locator('summary').click();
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
    async function openSources() {
      if (!await box.locator('.fund-host[open]').count()) await box.locator('.fund-host > summary').click();
    }
    async function reviewed(host, count) {
      await host.locator('.fund-reading').waitFor();
      assert.equal(models.length, count);
      assert.equal(await host.locator('.fund-preview,.fund-submit,.fund-enable').count(), 0);
      assert.equal(await host.locator('.fund-overview').innerText(), models.at(-1).review.kind === 'trade'
        ? 'Decision at the fill' : 'Overview');
      const {review:target} = models.at(-1);
      assert.equal(await host.locator('.fund-reading').innerText(), target.kind === 'trade' ? tradeComment[target.action] : synthesis.summary);
      assert.equal(await host.locator('.fund-auto input').isChecked(), true);
      const review = await host.locator('.fund-brief > section:first-child').innerText();
      assert.doesNotMatch(review, /Auto review sends|no extra requests/);
      assert.match(review, /Fetched .* UTC/);
      assert.equal(await host.locator('.fund-search').innerText(), 'Refresh');
      return models.at(-1);
    }
    // A newer sample inside the rounded search bucket must stay out of
    // both the reviewed data and the request sent for this specific candle.
    fundamentalsEnv.COINGECKO_DEMO_API_KEY = 'market-fixture';
    await openSources();
    await pauseUntil(() => models.length, 8000, 'first automatic submission');
    // Reading an article while the review is in flight must be possible.
    const article = box.locator('.fund-card details').last();
    await article.locator('summary').click();
    firstReview.resolve();
    const minute = await reviewed(box, 1);
    assert.ok(await article.locator('p').isVisible(), 'the result does not collapse an open article');
    const more = box.locator('details.fund-review-detail');
    assert.equal(await more.locator('summary').innerText(), 'Details');
    assert.equal(await more.evaluate(el => el.open), false);
    await more.locator('summary').click();
    assert.deepEqual(await more.locator('p:visible').allInnerTexts(), Object.values(synthesis.detail));
    await more.locator('summary').press('Enter');
    assert.equal(await more.evaluate(el => el.open), false);
    assert.equal(queries.length, 1);
    assert.equal(models.length, 1);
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
    await openSources();
    const five = await reviewed(box, 2);
    assert.ok(!Object.hasOwn(five, 'coinGecko'));
    assert.equal(five.market.end, base);
    assert.equal(five.market.price, '-1');
    assert.equal(five.articles.length, 1);
    assert.equal(queries.at(-1).bucketEnd, base);
    assert.equal(await box.locator('.fund-later article').count(), 1);
    await box.locator('.fund-host > summary').click();
    await box.locator('.fund-brief').waitFor({state:'detached'});
    assert.equal(models.length, 2);
    // Both fills share the same remote bucket. A report in the entry's
    // uncertain five-minute interval is excluded. A subsequent update can
    // enter the follow-up at entry and the prior evidence at close.
    const update = { id:4, headline:'Solana withdrawal restrictions extended',
      summary:'An exchange extended the maintenance window on Solana withdrawals.' };
    news.set(base + 420000, update);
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
    for (const phase of ['close','open']) {
      if (phase === 'open') await selected.locator('[value=open]').click();
      const input = await reviewed(selected, phase === 'close' ? 3 : 4);
      assert.equal(await selected.locator('pre').count(), 0);
      assert.deepEqual(input.review, {kind:'trade', action:phase, side:'long'});
      assert.equal(await selected.locator('.fund-later article').count(), phase === 'open' ? 1 : 0);
      assert.equal(input.articles.length, phase === 'open' ? 1 : 3);
      if (phase === 'open') {
        assert.deepEqual(input.retrospective.articles.map(a => a.headline), [update.headline]);
        assert.match(await selected.locator('.fund-later').innerText(), /Cited in follow-up/);
        await selected.locator(':scope > summary').click();
        await selected.locator(':scope > summary').click();
        assert.ok(await selected.locator('.fund-outcome').isVisible());
        assert.equal(models.length, 4);
      } else {
        assert.equal(input.retrospective, undefined);
        assert.match(await selected.locator('.fund-hindsight').innerText(), /No later observations/);
      }
      assert.equal(input.market.end, base + (phase === 'open' ? 0 : 600000));
      assert.doesNotMatch(JSON.stringify(input), /fixture-private-wallet|quantity|fee|pnl/i);
      for (const fill of events) assert.ok(!JSON.stringify(input).includes(String(fill.time)));
      assert.deepEqual(queries.at(-1), { version:1, reviewVersion:1, asset:'SOL', hours:25, bucketEnd:base + hour });
    }
    await page.evaluate(async account => {
      const { previewErasure, confirmErasure } = await import('./account-erasure.js');
      const scope = { venue:'bulk', account };
      await confirmErasure(scope, await previewErasure(scope), []);
    }, account);
    await selected.waitFor({state:'detached'});
    assert.equal(models.length, 4);
    news.delete(base + 420000);

    // A market search can finish while the panel is collapsed. Only
    // reopening the panel should send it to the model, exactly once.
    const tab = await browser.newPage();
    const exchange = 'https://app.bulk.trade/trade/SOL-USD';
    await tab.route(/^https?:/, route => route.request().url() === exchange ?
      route.fulfill({contentType:'text/html',body:'<h1 style="margin-left:410px">SOL-USD</h1>'}) : route.abort());
    await tab.goto(exchange);
    await tab.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(tab);
    holdSearch = Promise.withResolvers();
    const searches = queries.length;
    await tab.locator('h1').click();
    await pauseUntil(() => queries.length > searches, 8000, 'market search');
    await panel.click('#toggle');
    holdSearch.resolve();
    holdSearch = null;
    await pauseUntil(() => panel.read(root => !!root.querySelector('.compact .fund-card')), 8000, 'collapsed panel news');
    assert.equal(models.length, 4);
    await panel.click('#toggle');
    await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-reading')), 8000, 'visible market review');
    assert.equal(models.length, 5);
    assert.equal(queries.length, searches + 1);
    // A headline opens the original only on click. The summary stays in the
    // exchange panel, and the publisher gets neither an opener nor a referrer.
    const articleVisits = [], tabCount = browser.pages().length;
    await browser.route('https://cryptobriefing.com/**', route => {
      const request = route.request();
      if (request.isNavigationRequest()) articleVisits.push([request.url(), request.headers().referer]);
      return route.fulfill({contentType:'text/html', body:'<h1>Fixture article</h1>'});
    });
    await panel.read(root => root.querySelector('.fund-news article details > summary').focus());
    await tab.keyboard.press('Enter');
    const summaryOpen = () => panel.read(root => root.querySelector('.fund-news article details').open);
    assert.ok(await summaryOpen());
    assert.equal(browser.pages().length, tabCount);
    const [original] = await Promise.all([
      browser.waitForEvent('page', {timeout:5000}),
      panel.click('Exchange pauses Solana withdrawals'),
    ]);
    await original.locator('h1').filter({hasText:'Fixture article'}).waitFor({timeout:5000});
    assert.equal(browser.pages().length, tabCount + 1);
    assert.deepEqual(articleVisits, [['https://cryptobriefing.com/fixture/2', undefined]]);
    assert.ok(await original.evaluate(() => window.opener === null && document.referrer === ''));
    await original.close();
    await tab.bringToFront();
    assert.equal(tab.url(), exchange);
    assert.ok(await summaryOpen());
    assert.ok(await panel.read(root => !!root.querySelector('.fund-reading') && !root.querySelector('.panel-source')));
    await panel.read(root => root.querySelector('.fund-news article details > summary').focus());
    await tab.keyboard.press('Enter');
    assert.equal(await summaryOpen(), false);
    assert.equal(articleVisits.length, 1);
    assert.equal(queries.length, searches + 1);
    await tab.evaluate(() => history.pushState(null, '', '/trade/ETH-USD'));
    await pauseUntil(() => panel.read(root => !root.querySelector('.fund-reading')), 8000, 'stale route cleared');
    await tab.close();
    assert.equal(models.length, 5);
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
    await pauseUntil(() => live.read(root => !!root.querySelector('.fund-reading')), 8000, 'discovered market review');
    assert.equal(queries.at(-1).asset, '1000PEPE');
    assert.equal(new URL(newsRequests.at(-1)).searchParams.get('public_id'), 'cg:pepe-contract');
    assert.equal(models.length, 6);
    assert.equal(models.at(-1).asset, '1000PEPE');
    assert.deepEqual(models.at(-1).review, {kind:'market'});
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
    news.set(base + 420000, update);
    await screen.locator('#historical').click();
    await pauseUntil(() => live.read(root => !!root.querySelector('#imported-metrics .fund-reading')), 8000, 'historical trade');
    assert.equal(models.length, 7);
    const trade = models.at(-1);
    assert.deepEqual(trade.review, {kind:'trade', side:'long', action:'close'});
    assert.equal(await live.read(root => root.querySelector('#imported-metrics .fund-reading').innerText), tradeComment.close);
    assert.doesNotMatch(await live.read(root => root.querySelector('#imported-metrics .fund-brief').innerText),
      /Auto review sends|no extra requests|Data provided by/);
    assert.deepEqual(trade.coinGecko, comparison);
    assert.equal(trade.market.end, base);
    assert.equal(trade.asset, 'SOL');
    assert.equal(trade.articles.length, 1);
    assert.deepEqual(trade.retrospective.articles.map(a => a.headline), [update.headline]);
    assert.deepEqual(trade.retrospective.coinGecko.map(p => p.priceUsd), [99]);
    assert.ok(await live.read(root => {
      const review = root.querySelector('#imported-metrics');
      return review.querySelector('.fund-outcome')?.innerText.includes('Withdrawal restrictions') &&
        review.querySelector('.fund-follow-prices')?.innerText.includes('-2.94%') &&
        review.querySelector('.fund-later')?.innerText.includes('Cited in follow-up') &&
        review.scrollWidth <= review.clientWidth + 1;
    }), 'the retrospective, post-fill prices and later citations are visible in the same panel');
    if (process.env.PANEL_SCREENSHOTS)
      await screen.locator('aside[aria-label="Perp Atlas"]').screenshot({path:require('node:path').join(process.env.PANEL_SCREENSHOTS, 'trade-en.png')});
    assert.equal(await live.read(root => root.querySelectorAll('.fund-later article').length), 1);
    assert.ok(!JSON.stringify(trade).includes(String(base + 60123)));
    news.delete(base + 420000);
    const toggle = await live.read(root => {
      const input = root.querySelector('.fund-auto input:checked:enabled');
      input.scrollIntoView({block:'center'});
      const rect = input.getBoundingClientRect();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    });
    await screen.mouse.click(...toggle);
    await pauseUntil(() => live.read(root => !root.querySelector('.fund-auto input').checked), 5000, 'auto review disabled');
    await preferences.locator('input:not(:checked)').waitFor({state:'attached'});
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
    await pauseUntil(() => live.read(root => !!root.querySelector('.fund-card')), 8000, 'news without auto review');
    assert.ok(await live.read(root => !root.querySelector('.fund-auto input:checked,.fund-reading,.fund-preview')));
    // The global preference updates other visible controls but must not
    // submit a selection the user read while automatic reviews were off.
    await page.bringToFront();
    await preferences.locator('summary').click();
    await dashboardAuto.check();
    await pauseUntil(() => live.read(root => root.querySelector('.fund-auto input')?.checked),
      5000, 'dashboard opt-in reflected in exchange panel');
    await screen.bringToFront();
    await pauseUntil(() => live.read(root => root.querySelector('.fund-brief')?.innerText.includes('next selection')),
      5000, 'uncharged prior selection');
    await page.bringToFront();
    await dashboardAuto.uncheck();
    await pauseUntil(() => live.read(root => !root.querySelector('.fund-auto input').checked),
      5000, 'dashboard opt-out reflected in exchange panel');
    await screen.bringToFront();
    assert.equal(models.length, 7);
    await screen.locator('body > h1').evaluate(node => node.after(Object.assign(document.createElement('h1'), {textContent:'BTC-USD'})));
    await pauseUntil(() => live.read(root => root.querySelector('#panel-market').hidden &&
      !root.querySelector('.fund-preview') && !root.querySelector('#market-view')), 8000, 'ambiguous selection');
    await verifyPlans(null);
    await screen.close();
    await page.goto(extension + '/dashboard.html?venue=bulk&symbol=1000PEPE');
    await page.locator('#save:enabled').waitFor();
    // A different tab opened after the prior one closes must honor opt-out.
    await openSources();
    await box.locator('.fund-card').first().waitFor();
    const auto = box.getByRole('checkbox', {name:'Auto review'});
    assert.equal(await auto.isChecked(), false);
    assert.equal(models.length, 7);
    const existingQueries = queries.length;
    await auto.check();
    const fresh = await reviewed(box, 8);
    assert.ok(await preferences.locator('input').isChecked());
    assert.equal(queries.length, existingQueries, 're-enabling uses the unconsumed selection');
    assert.equal(fresh.asset, '1000PEPE');
    assert.equal(fresh.market.pool, 'gt:1000PEPE:eth:sample');
    assert.deepEqual(fresh.articles.map(a => a.headline), ['Payments provider adds 1000PEPE support']);
    // A fabricated article reference must withhold the review and keep the originals.
    await page.goto(extension + '/dashboard.html?venue=bulk&symbol=SOL&bar=' + encodeURIComponent(JSON.stringify(bar)));
    await page.locator('#save:enabled').waitFor();
    fundamentalsEnv.COINGECKO_DEMO_API_KEY = 'market-fixture';
    contradict = true;
    await openSources();
    await box.locator('.fund-error').waitFor();
    assert.deepEqual(models.at(-1), minute);
    assert.match(await box.locator('.fund-error').innerText(), /Withheld.*1 standard use/);
    assert.equal(await box.locator('article').count(), 2);
    assert.equal(await box.locator('.fund-submit,.fund-reading,.fund-review-detail').count(), 0);
    assert.equal(models.length, 9);
    assert.ok(newsRequests.length >= 8);
    assert.ok(queries.every(q => q.reviewVersion === 1));
    assert.deepEqual(errors, []);
    console.log('PASS installed fundamentals, paired automatic reviews, single-request details, isolated article tab, opt-out, candle and trade cutoffs');
  } catch (error) {
    console.error('models', models.map(m=>m.review), 'queries', queries.length);
    if (page) console.error(await page.locator('#status,#fundamentals,#fundamentals-settings,#ai-settings,.review-detail .fund-host').allTextContents(), errors);
    throw error;
  } finally {
    await browser.close();
    server?.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
