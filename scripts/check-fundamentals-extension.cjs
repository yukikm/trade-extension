// Installed MV3 → loopback API → synthetic Responses API. A 1-minute rise
// and the opposite 5-minute simulation price must never become interchangeable.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomBytes } = require('node:crypto');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

(async () => {
  const { createMarketServer } = await import('../server/market-api.js');
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
  const errors = [], models = [], queries = [];
  let server, page;
  try {
    const { worker, manifest } = await workerInfo(browser, 'en');
    const extension = 'chrome-extension://' + manifest.id;
    const pairingCode = randomBytes(32).toString('base64url');
    const searchCode = randomBytes(32).toString('base64url');
    const hour = 3600000, base = Math.floor(Date.now() / hour) * hour - hour;
    const bar = { exchange: 'BULK', symbol: 'SOL-USD', start: base + 120000,
      minutes: 1, open: 100, high: 101, low: 99, close: 101 };
    const article = (id, time) => {
      const iso = new Date(time).toISOString();
      return { source: 'benzinga', articleId: id, symbols: ['SOLUSD'], versionHash: id.repeat(64),
        headline: 'Solana adoption', summary: 'A provider adopted Solana for payments.',
        createdAt: iso, updatedAt: iso, observedAt: iso, versionAvailableAt: iso, availabilityBasis: 'observed',
        url: 'https://www.benzinga.com/fiction/' + id };
    };
    server = createMarketServer({ pairingCode, explanationsEnabled: true, modelKey: 'fixture',
      fundamentalsEnv: {
        FUNDAMENTALS_EXTENSION_ORIGIN: extension, FUNDAMENTALS_PAIRING_CODE: searchCode,
        FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
        FUNDAMENTALS_LICENSE: JSON.stringify({ scope:'local', id:'test', holder:'test', verifiedAt:1,
          expiresAt:Date.now() + hour, rights:['fetch','process','store','cache','display','externalAI','translate','derivatives','retention'],
          deliveryVerified:true, correctionsVerified:true, deletionsVerified:true, delayMs:0,
          retentionMs:48*hour, deletionMs:60000, requestsPerDay:7200, requestMicros:1, dailyMicros:7200, searchLimit:12 }),
      },
      fundamentalsCollector: {
        search(query) {
          queries.push(query);
          const to = query.bucketEnd, from = to - 25 * hour;
          return { version:1, asset:'SOL', window:{ from, to }, fetchedAt:Date.now(),
            coveredIntervals:[{ from, to:to + 1, reason:'observed' }], gaps:[], exclusions:[],
            versions:[article('1', base - 600000), ...(to > base ? [article('2', bar.start)] : [])] };
        }, close() {},
      },
      fetcher: async (url, init) => {
        assert.equal(url, 'https://api.openai.com/v1/responses');
        const input = JSON.parse(JSON.parse(init.body).input);
        models.push(input);
        const events = input.articles.map(({ ref }) => ({ ref, summary:'A provider added Solana payments.',
          channel:'demand', stage:'active', effect:'positive', uncertainty:'none' }));
        return Response.json({ status:'completed', output:[{ type:'message', role:'assistant', status:'completed',
          content:[{ type:'output_text', text:JSON.stringify({ events, focus:'price' }) }] }] });
      },
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    await worker.evaluate(port => {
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
        const minute = spot ? params.get('aggregate') === '1' : params.get('interval') === '1m';
        const end = spot ? (+params.get('before_timestamp') + 1) * 1000 : +params.get('endTime') + 1;
        const bars = Array.from({length:80}, (_, i) => [
          (end - (80 - i) * (minute ? 60000 : 300000)) / (spot ? 1000 : 1), 100, 101, 99, minute ? 101 : 99, 10,
        ]);
        return Response.json(spot ? {data:{attributes:{ohlcv_list:bars}}} : bars);
      };
    }, server.address().port);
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
      await box.locator('.fund-host > summary').click();
      await box.locator('.fund-search').click();
      await box.locator('.fund-preview').click();
      return JSON.parse(await box.locator('pre').innerText());
    }
    const minute = await preview();
    assert.equal(minute.market.start, bar.start);
    assert.equal(minute.market.price, '1');
    assert.deepEqual(minute.articles.map(a => a.relation), ['before','inside']);
    assert.equal(models.length, 0);
    await box.locator('.fund-submit').click();
    await box.locator('.fund-analysis').waitFor();
    assert.deepEqual(models, [minute]);
    const chart = page.locator('#chart [role=slider]');
    await page.locator('#dailyPnl').evaluate(el => { el.closest('details').open = true; });
    await page.locator('#dailyPnl').fill('12');
    await chart.press('End');
    assert.equal(await page.locator('#dailyPnl').inputValue(), '');
    await chart.press('ArrowLeft');
    await chart.press('End');
    assert.equal(await box.locator('.fund-analysis').count(), 0);
    const five = await preview();
    assert.equal(five.market.end, base);
    assert.equal(five.market.price, '-1');
    assert.equal(five.articles.length, 1);
    assert.deepEqual(queries.map(q => q.bucketEnd), [base + hour, base]);
    await chart.press('ArrowLeft');
    assert.equal(await box.locator('.fund-submit').count(), 0);
    assert.equal(models.length, 1);
    // Both fills share the same remote bucket. The later story, the exact
    // fill times and the private ledger identity must stay out of entry input.
    const account = 'fixture-private-wallet';
    const events = ['buy','sell'].map((side, i) => ({
      type:'fill', venue:'bulk', account, id:account + i, symbol:'SOL-USD',
      time:base + (i ? 660123 : 60123), side, quantity:'1', fee:'0.01', price:'100',
    }));
    await require('./history-fixture.cjs').replaceJournal(page, { version:1, startsFlat:true, events });
    await page.locator('[data-page="journal"]').click();
    await page.locator('#review-body tr button[aria-expanded=false]').last().click();
    const selected = page.locator('#review-body .review-detail .fund-host');
    await selected.locator(':scope > summary').click();
    for (const phase of ['open','close']) {
      if (phase === 'close') {
        await selected.locator('[value=close]').click();
        assert.equal(await selected.locator('pre').count(), 0);
      }
      await selected.locator('.fund-search').click();
      await selected.locator('.fund-preview').click();
      const input = JSON.parse(await selected.locator('pre').innerText());
      assert.equal(input.articles.length, phase === 'open' ? 1 : 2);
      assert.equal(input.market.end, base + (phase === 'open' ? 0 : 600000));
      assert.ok(!JSON.stringify(input).includes(account));
      assert.deepEqual(queries.at(-1), { version:1, asset:'SOL', hours:25, bucketEnd:base + hour });
    }
    await page.evaluate(async account => {
      const { previewErasure, confirmErasure } = await import('./account-erasure.js');
      const scope = { venue:'bulk', account };
      await confirmErasure(scope, await previewErasure(scope), []);
    }, account);
    await selected.waitFor({state:'detached'});
    assert.equal(models.length, 1);

    // The source selection continues to own the preview in the new tab.
    const tab = await browser.newPage();
    const exchange = 'https://app.bulk.trade/trade/SOL-USD';
    await tab.route(/^https?:/, route => route.request().url() === exchange ?
      route.fulfill({contentType:'text/html',body:'<h1 style="margin-left:410px">SOL-USD</h1>'}) : route.abort());
    await tab.goto(exchange);
    await tab.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(tab);
    await tab.locator('h1').click();
    await panel.click('Search English news');
    await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-preview')), 8000, 'panel news');
    const [handoff] = await Promise.all([browser.waitForEvent('page', {timeout:8000}),
      panel.click('Preview evidence for AI ↗')]);
    await handoff.locator('.fund-submit').waitFor({timeout:8000});
    assert.match(handoff.url(), /\/fundamentals\.html#[a-f0-9-]{36}$/);
    await tab.close();
    await handoff.locator('.fund-submit').waitFor({state:'detached', timeout:8000});
    assert.equal(models.length, 1);
    assert.deepEqual(errors, []);
    console.log('PASS installed fundamentals, independent pairing, matching preview, 1m selection and 5m reselection');
  } catch (error) {
    if (page) console.error(await page.locator('#status,#fundamentals,#fundamentals-settings,#ai-settings,.review-detail .fund-host').allTextContents(), errors);
    throw error;
  } finally {
    await browser.close();
    server?.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
