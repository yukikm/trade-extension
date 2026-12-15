// Installed MV3 extension, synthetic exchange and public feeds, disposable profile.
const assert = require('node:assert/strict');
const path = require('node:path');
const { launchInstalled, workerInfo, pauseUntil, panelDriver } = require('./extension-browser.cjs');

const origin = 'https://app.bulk.trade';
const start = Date.UTC(2026, 11, 2, 12), minute = 60_000;
const browserTimeout = 8000;
const fill = { type:'fill', venue:'bulk', symbol:'SOL-USD', account:'fixture-wallet', fee:'0.1', quantity:'2' };
const ledger = { version:1, startsFlat:true, events:[
  { ...fill, id:'first-leg', orderId:'fixture-A', side:'buy', price:'101', time:start },
  { ...fill, id:'next-candle', orderId:'fixture-B', side:'sell', price:'107', time:start + 5 * minute },
] };
const exchange = `<!doctype html><meta charset="utf-8">
<style>body{padding-left:400px;color:#eee;background:#131c1e;font:16px system-ui}
iframe{display:block;width:680px;height:360px;border:0;margin-top:18px}</style>
<h1 id="market">SOL-USD</h1>
<label>Order size in SOL <input type="number" id="quantity" value="2"></label>
<iframe id="tradingview_fixture" src="/widget"></iframe>`;

// Present only the chart methods used by the real MAIN-world script. Track
// listener readiness via activeChart() so mouse clicks need no arbitrary wait.
const widget = `<!doctype html><meta charset="utf-8">
<div data-name="pane-widget-chart-gui-wrapper" style="width:640px">
  <span data-name="legend-series-item"></span><canvas width="640" height="320"></canvas>
</div><script>
window.reads = 0;
window.selection = { start:${start}, minutes:5, close:103 };
window.clicks = [];
document.querySelector('canvas').onclick = e => clicks.push([e.isTrusted, e.defaultPrevented]);
const chart = {
  chartType: () => 1, symbol: () => parent.document.getElementById('market').textContent, symbolExt: () => ({ exchange:'BULK' }),
  resolution: () => String(selection.minutes),
  getTimeScale: () => ({ width: () => 640, coordinateToTime: x => x >= 0 && x <= 640 ? selection.start / 1000 : null }),
  exportData: async ({ from, to }) => {
    window.exportsStarted = (window.exportsStarted || 0) + 1;
    if (window.holdExport) await window.holdExport.promise;
    return {
      schema: [{ type:'time' }, ...['open','high','low','close'].map(plotTitle => ({ sourceType:'series', plotTitle }))],
      data: from === to && from === selection.start / 1000 ? [[from,100,selection.high,99,selection.close]] : [],
    };
  },
};
window.tradingViewApi = { activeChart: () => { window.reads++; return chart; } };
</script>`;

// The worker still builds and rechecks the real candle receipt. Only the
// loopback service is simulated, with observations on both sides of close.
async function connectedCandle(worker, panel, page, locale) {
  const headline = 'Solana added to payment network';
  const summary = locale === 'ja-JP' ? '決済への採用と現物の上昇が重なりました。' :
    'Payment adoption coincided with a rise in spot prices.';
  const revised = locale === 'ja-JP' ? '決済網の発表後も利用状況は不明です。' :
    'Merchant usage remains unclear after the announcement.';
  const detail = locale === 'ja-JP' ? {
    market:'先物と現物がともに上昇し、現物の出来高も通常を上回りました。',
    news:'決済網の対応でソラナの利用機会が広がる可能性があります。',
    risks:'実際の利用が広がったかはまだ分かりません。',
  } : {
    market:'Spot and perpetual prices rose together as spot volume exceeded its recent median.',
    news:'The payment network could give more merchants access to Solana.',
    risks:'The announcement gives no evidence of actual merchant usage.',
  };
  const { searchWindow, canonicalHash, modelInput } = await import('../extension/fundamentals.js');
  const query = { version:1, asset:'SOL', bucketEnd:start + 60 * minute, hours:25, reviewVersion:1 };
  const window = searchWindow(query);
  await worker.evaluate(async ({start, headline, summary, revised, detail, window}) => {
    const origin = 'http://127.0.0.1:8787';
    const original = fetch, permitted = chrome.permissions.contains;
    const calls = globalThis.candleCalls = [];
    const sessions = {
      'perp-atlas/fundamentals-session':{origin, expiresAt:Date.now() + 300000, token:'s'.repeat(43)},
      'perp-atlas/explanation-session':{origin, expiresAt:Date.now() + 300000, token:'a'.repeat(43)},
    };
    await chrome.storage.session.set(sessions);
    chrome.permissions.contains = async request => request.origins?.[0] === 'http://127.0.0.1/*' || permitted(request);
    globalThis.restoreCandleSession = async () => {
      globalThis.fetch = original;
      chrome.permissions.contains = permitted;
      await chrome.storage.session.remove(Object.keys(sessions));
      return calls;
    };
    globalThis.fetch = async (url, init) => {
      if (!String(url).startsWith(origin + '/v2/')) return original(url, init);
      const route = String(url).split('/').at(-1);
      calls.push({route, body:init.body && JSON.parse(init.body)});
      const fetchedAt = Date.now();
      const remaining = { standard:2 - calls.filter(call => call.route === 'analyze').length, detail:0 };
      if (route === 'quota') return Response.json({remaining});
      if (route === 'analyze') return Response.json({remaining,
        analysis:{synthesis:{refs:['F1'], summary:remaining.standard ? summary : revised, detail}}});
      const versions = [start, start + 300001].map((time, i) => {
        const when = new Date(time).toISOString();
        return {articleId:String(i + 1), versionHash:String(i + 1).repeat(64), symbols:['SOLUSD'], source:'benzinga',
          headline:i ? 'Solana outage reported' : headline, summary:'The payment network added Solana.',
          url:'https://www.benzinga.com/fixture/' + i, createdAt:when, updatedAt:when, versionAvailableAt:when,
          observedAt:new Date(fetchedAt).toISOString(), availabilityBasis:'reported'};
      });
      const coinGecko = [start, start + 300001].map((at, i) =>
        ({at, priceUsd:i ? 999 : 101, marketCapUsd:1010000, volume24hUsd:50000}));
      const number = calls.filter(call => call.route === 'search').length;
      // Shorten only this fixture's search lifetime. Pairing remains valid.
      const expiresAt = globalThis.candleExpiry = fetchedAt + 2000;
      return Response.json({version:1, reviewVersion:1, reviewDetail:true, asset:'SOL', model:'gpt-6.1-terra', window,
        snapshotId:'P'.repeat(42) + number, fetchedAt, expiresAt, searchMode:'on_demand',
        versions, coinGecko, coveredIntervals:[], gaps:[], exclusions:[], cursor:null,
        ...(number >= 5 && {versions:[], gaps:[{...window,to:window.to+1,reason:'archive_limit'}],
          archiveNews:[{title:'Earlier Solana report', source:'crypto.news', publishedAt:start,
            url:'https://crypto.news/earlier-solana-report/'},
          {title:'Later Solana report', source:'crypto.news', publishedAt:start + 300001,
            url:'https://crypto.news/later-solana-report/'}].slice(number - 5)})});
    };
  }, {start, headline, summary, revised, detail, window});
  await panel.click('#last-candle');
  const reviewed = expected => pauseUntil(() => panel.read((root, expected) =>
    root.querySelector('.fund-reading')?.textContent === expected, expected), 5000, 'candle review');
  await reviewed(summary);
  const first = await worker.evaluate(() => globalThis.candleCalls);
  assert.deepEqual(first.map(c => c.route), ['search','quota','analyze']);
  assert.deepEqual(first[0].body, query);
  const body = first[2].body;
  assert.equal(body.detail, true);
  assert.deepEqual(body.review, {kind:'candle'});
  assert.equal(body.market.end, start + 5 * minute);
  assert.equal(body.market.price, '2');
  // Verify the actual submitted hash. Neither the later story nor the
  // post-close price can enter the model input, even within this bucket.
  assert.deepEqual(body.refs, [{ref:'F1', articleId:'1', versionHash:'1'.repeat(64), relation:'inside'}]);
  const input = modelInput('SOL', locale.slice(0, 2), body.market, [{
    ref:'F1', source:'benzinga', headline, summary:'The payment network added Solana.',
    versionAvailableAt:new Date(start).toISOString(), availabilityBasis:'reported', relation:'inside',
  }], {current:{at:start, priceUsd:101, marketCapUsd:1010000, volume24hUsd:50000}, previous:null}, body.review);
  assert.equal(body.inputHash, await canonicalHash(input));
  assert.doesNotMatch(await panel.read(root => root.querySelector('.fund-brief').innerText), /999|outage|OpenAI|Data provided by/);
  const compact = await panel.read(root => {
    const review = root.querySelector('.fund-brief > section');
    const market = root.querySelector('.fund-market-summary');
    return {
      review:review.innerText, source:market.querySelector('h3 a')?.href,
      time:market.querySelector(':scope > .note')?.innerText, links:market.querySelectorAll('a').length,
    };
  });
  assert.match(compact.review, locale === 'ja-JP' ? /取得 .* UTC/ : /Fetched .* UTC/);
  assert.equal(compact.source, 'https://www.coingecko.com/');
  assert.match(compact.time, / UTC$/);
  assert.equal(compact.links, 1);
  async function click(selector, label = '') {
    const point = await panel.read((root, selector, label) => {
      const control = root.querySelector(selector);
      if (!control?.checkVisibility() || (label && control.textContent !== label)) return null;
      control.scrollIntoView({block:'center'});
      const rect = control.getBoundingClientRect();
      return [rect.x + rect.width / 2, rect.y + rect.height / 2];
    }, selector, label);
    assert.ok(point, selector + ' ' + label);
    await page.mouse.click(...point);
  }
  async function keepThroughExpiry() {
    const expiresAt = await worker.evaluate(() => globalThis.candleExpiry);
    const displayed = () => panel.read(root => ({
      summary:root.querySelector('.fund-reading')?.textContent,
      detail:root.querySelector('.fund-review-detail[open]')?.innerText,
      prices:root.querySelector('.fund-prices')?.innerText,
      news:root.querySelector('.fund-card')?.innerText,
      articleOpen:root.querySelector('.fund-card details')?.open,
    }));
    const before = await displayed();
    assert.ok(before.prices && before.news?.includes(headline));
    assert.ok(Date.now() < expiresAt, 'the selection must be rendered before the snapshot expires');
    await pauseUntil(() => Date.now() > expiresAt + 200, 4000, 'natural expiry of the search snapshot');
    assert.deepEqual(await displayed(), before, 'expiry preserves the selection and disclosure state');
  }
  assert.ok(await panel.read(root => !root.querySelector('.fund-preview,.fund-submit,.fund-enable')));
  await click('.fund-review-detail:not([open]) > summary', locale === 'ja-JP' ? '詳細' : 'Details');
  assert.deepEqual(await panel.read(root =>
    Array.from(root.querySelectorAll('details.fund-review-detail[open] p'), p => p.innerText)), Object.values(detail));
  await keepThroughExpiry();
  await page.keyboard.press('Enter');
  assert.equal(await panel.read(root => root.querySelector('details.fund-review-detail').open), false);
  assert.deepEqual(await worker.evaluate(() => globalThis.candleCalls), first);
  await click('.fund-search:enabled', locale === 'ja-JP' ? '更新' : 'Refresh');
  await reviewed(revised);
  const refreshed = await worker.evaluate(() => globalThis.candleCalls);
  assert.deepEqual(refreshed.map(c => c.route), ['search','quota','analyze','search','quota','analyze']);
  assert.deepEqual(refreshed[3].body, query);
  assert.notEqual(refreshed[5].body.snapshotId, first[2].body.snapshotId);
  await panel.click('#last-candle');
  await pauseUntil(() => panel.read(root => root.querySelector('.fund-error')?.innerText.includes('quota_exceeded')),
    5000, 'no allowance left');
  assert.ok(await panel.read(root => !root.querySelector('.fund-reading,.fund-review-detail') &&
    !!root.querySelector('.fund-prices')?.innerText && !!root.querySelector('.fund-news .fund-card')));
  await click('.fund-auto input:checked:enabled');
  await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-auto input:enabled:not(:checked)')),
    5000, 'automatic reviews off');
  await panel.click('#last-candle');
  await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-news .fund-card') &&
    !root.querySelector('.fund-reading,.fund-error,.fund-auto input:checked')), 5000, 'news only');
  await click('.fund-card details > summary');
  assert.ok(await panel.read(root => root.querySelector('.fund-card details').open));
  await keepThroughExpiry();
  await panel.click('#last-candle');
  await pauseUntil(() => panel.read(root => root.querySelector('.fund-news a.news-original')?.href ===
    'https://crypto.news/earlier-solana-report/'), 5000, 'archived articles for a past candle');
  assert.ok(await panel.read(root => root.querySelector('.fund-later:not([open]) a')?.href ===
    'https://crypto.news/later-solana-report/' && !root.querySelector('.fund-error')));
  assert.doesNotMatch(await panel.read(root => root.querySelector('.fund-news').innerText),
    /配信プラン|Outside the provider|Later Solana report/);
  await panel.click('#last-candle');
  await pauseUntil(() => panel.read(root => !!root.querySelector('.fund-later[open] a.news-original') &&
    root.querySelector('.fund-news').innerText.includes('Later Solana report')), 5000, 'later reports visible alone');
  const calls = await worker.evaluate(() => globalThis.restoreCandleSession());
  await pauseUntil(() => panel.read(root => !root.querySelector('.fund-card,.fund-reading,.fund-review-detail')),
    5000, 'revoking the session clears retained news');
  assert.deepEqual(calls.map(c => c.route), ['search','quota','analyze','search','quota','analyze','search','quota','search','search','search']);
  assert.doesNotMatch(JSON.stringify(calls), /fixture-wallet|fixture-A|fixture-B|first-leg|next-candle/);
}

async function check(locale) {
  const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND'], {offline:true});
  const errors = [], requests = [];
  const slowEnd = start + 15 * minute;
  const release = Promise.withResolvers();
  let rateLimited = false, failReplay = false;
  try {
    browser.setDefaultTimeout(browserTimeout);
    browser.on('weberror', event => errors.push(event.error().message));
    await browser.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.origin === origin)
        return route.fulfill({ contentType:'text/html', body:url.pathname === '/widget' ? widget : exchange });
      requests.push(url.href);
      const spot = url.hostname === 'api.geckoterminal.com';
      if (spot && url.pathname.endsWith('/search/pools')) return route.fulfill({ json:{ data:[], included:[] } });
      if (url.hostname === 'mainnet-api1.bulk.trade' && url.pathname === '/api/v1/ticker/SOL-USD')
        return route.fulfill({ json:{symbol:'SOL-USD',lastPrice:'103',timestamp:Date.now() * 1_000_000} });
      if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
        return route.abort();
      const query = url.searchParams;
      const until = spot ? (Number(query.get('before_timestamp')) + 1) * 1000 : Number(query.get('endTime')) + 1;
      if (spot && rateLimited) return route.fulfill({ status:429, body:'' });
      if (spot && failReplay && query.get('limit') === '864') return route.fulfill({ status:503, body:'' });
      if (!spot && until === slowEnd) await release.promise;
      const step = parseInt(query.get(spot ? 'aggregate' : 'interval'), 10) * minute;
      const count = Number(query.get('limit'));
      const rows = Array.from({ length:count }, (_, i) => {
        const time = until - (count - i) * step;
        const high = !spot && time === start + 5 * minute ? 108 : 104;
        const volume = time === start ? 2500 : time === start + minute ? 995 : 1000;
        return [time / (spot ? 1000 : 1), 100, high, 99, spot ? 102 : 103, volume];
      });
      return route.fulfill({ json:spot ? { data:{ attributes:{ ohlcv_list:rows } } } : rows });
    });

    const { manifest, worker } = await workerInfo(browser, locale);
    const dashboard = await browser.newPage();
    await dashboard.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await dashboard.locator('#save:enabled').waitFor();
    const write = events => dashboard.evaluate(async file => {
      const { writeReviewHistory } = await import('./click-history.js');
      const { parseHistory } = await import('./review.js');
      // Match the normalized JSON import before publishing the click index.
      const events = file.events.map(row => ({ ...row, importSource:'file' }));
      await writeReviewHistory(parseHistory({ ...file, events }, { stored:true }));
    }, { ...ledger, events });
    // Even a complete ledger cannot expose a later close at the as-of cutoff.
    // Use a sub-millisecond close just after the boundary as well as the exact
    // next-open fill exercised in the installed UI below.
    const asOf = await dashboard.evaluate(async file => {
      const { candleActivity, keyedClickHistory } = await import('./click-history.js');
      const { parseHistory } = await import('./review.js');
      const [open, close] = file.events;
      const history = parseHistory({ ...file, events:[open, { ...close, subMs:'1' }] });
      const rows = (await keyedClickHistory(history)).get('bulk/SOL');
      return candleActivity(rows, open.time, close.time, close.time);
    }, ledger);
    assert.deepEqual(asOf, { count:1, closes:0, net:null,
      items:[{ time:start, action:'新規', side:'long', price:101, quantity:2 }] });
    await write(ledger.events.slice(0, 1));
    const page = await browser.newPage();
    await page.goto(origin + '/trade/SOL-USD');
    const card = page.locator('aside[aria-label="Perp Atlas"]');
    await card.waitFor();
    const panel = await panelDriver(page);
    const frame = page.frame({ url:origin + '/widget' });
    const canvas = frame.locator('canvas');
    const tabs = browser.pages().length;
    const display = () => panel.read(root => {
      const area = root.getElementById('insight');
      const trades = root.getElementById('candle-trades');
      return {
        metrics: root.getElementById('candle-metrics')?.textContent || '',
        replay: !!root.querySelector('#candle-replay-output .replay-table')?.checkVisibility(),
        replayValues: [...root.querySelectorAll('#candle-replay-output tbody [aria-label]')].map(el => el.getAttribute('aria-label')),
        trades: [...trades?.querySelectorAll('[aria-label]') || []].map(n => n.getAttribute('aria-label')).join(' '),
        review: trades?.querySelector('.open-position-review')?.textContent.trim(),
        labels: area.innerText, order: area.hidden, overflow: area.scrollWidth - area.clientWidth,
      };
    });
    const until = async (predicate, label) => {
      try {
        return await pauseUntil(async () => { const s = await display(); return s && predicate(s) && s; }, 6000, label);
      } catch (error) { console.error(await display(), errors); throw error; }
    };
    const checkPicker = async active => {
      const labels = locale === 'ja-JP' ? ['足を選択', '足を選択中'] : ['Pick candle', 'Picking candle'];
      const picker = await panel.read(root => {
        const button = root.getElementById('inspect-candle');
        return {label:button.textContent.trim(), pressed:button.getAttribute('aria-pressed'),
          orange:getComputedStyle(button).backgroundColor === 'rgb(255, 146, 95)',
          visible:button.checkVisibility(), disabled:button.disabled, duplicate:!!root.getElementById('inspect-market-candle')};
      });
      assert.deepEqual(picker, {
        label:labels[Number(active)], pressed:String(active), orange:active, visible:true, disabled:false, duplicate:false,
      });
    };
    const arm = async (button, change = {}) => {
      const before = await frame.evaluate(values => {
        window.selection = values;
        return window.reads;
      }, { start, minutes:5, high:104, close:103, ...change });
      await panel.click(button);
      await frame.waitForFunction(reads => window.reads > reads, before);
      await checkPicker(true);
    };
    const select = async (button, change) => {
      await arm(button, change);
      await canvas.click();
    };
    const verifyDashboard = async notional => {
      assert.equal(browser.pages().length, tabs, 'candle detail stays in the trading tab');
      const opened = await panel.openDetail('#candle-dashboard');
      await opened.waitForURL(url => url.hostname === manifest.id && url.searchParams.has('bar'));
      assert.deepEqual(JSON.parse(new URL(opened.url()).searchParams.get('bar')),
        { exchange:'BULK', symbol:'SOL-USD', start, minutes:5, open:100, high:104, low:99, close:103 });
      try {
        await opened.locator('#venue-candle').filter({ hasText:/OHLC matches public data|公開履歴と四本値が一致/ }).waitFor();
      } catch (error) {
        const url = new URL(opened.url()), token = url.searchParams.get('order');
        if (token) url.searchParams.set('order','redacted');
        const receiptUntil = token && await worker.evaluate(async token => {
          const key = 'perp-atlas/order-view/' + token;
          return (await chrome.storage.session.get(key))[key]?.until ?? null;
        },token);
        console.error('Candle verification', {locale, url:url.href, receiptUntil, ...await opened.evaluate(() => ({
          time:Date.now(), status:document.getElementById('status')?.textContent,
          candle:document.getElementById('venue-candle')?.textContent,
        }))});
        throw error;
      }
      assert.equal(new URL(opened.url()).searchParams.has('order'), notional != null);
      if (notional == null) assert.equal(await opened.locator('#signalMode').inputValue(), 'similar');
      // The exchange chart remains primary. Show the linked candle's comparison
      // directly from the matched closes (103 perp, 102 spot), without a chart.
      await opened.locator('#spot-spread').filter({hasText:/^\+0\.98%$/}).waitFor();
      assert.ok(await opened.locator('#comparison-chart:not([open]) > summary').isVisible());
      assert.equal(await opened.locator('#chart [role=slider]').count(), 0);
      if (notional != null) {
        await opened.waitForFunction(value => document.querySelector('#notional').valueAsNumber === value, notional);
        assert.equal(await opened.locator('#draft input[name=side]:checked').inputValue(), 'short');
      }
      await panel.closeDetail(opened);
    };
    await checkPicker(false);
    await canvas.click();
    assert.equal(await frame.evaluate(() => window.reads), 0, 'normal chart interaction must not inspect the chart');
    // Queue the real script until after a cancellation, as with a cold worker.
    await worker.evaluate(() => {
      const execute = chrome.scripting.executeScript.bind(chrome.scripting);
      const gate = Promise.withResolvers();
      globalThis.resumeInjection = gate.resolve;
      chrome.scripting.executeScript = async options => {
        chrome.scripting.executeScript = execute;
        globalThis.injectionQueued = true;
        await gate.promise;
        const result = await execute(options);
        globalThis.injectionFinished = true;
        return result;
      };
    });
    await panel.click('#inspect-candle');
    await checkPicker(true);
    assert.match(await panel.read(root => root.getElementById('inspect-status').innerText), /market and news|市況と関連記事/);
    await pauseUntil(() => worker.evaluate(() => globalThis.injectionQueued), 3000, 'queued chart picker');
    await canvas.click(); // Escape now goes to the iframe, before MAIN-world injection.
    await page.keyboard.press('Escape');
    await checkPicker(false);
    // Start again while the old worker call is still blocked. Its late
    // response must neither pick a candle nor overwrite the current prompt.
    await arm('#inspect-candle');
    await worker.evaluate(() => globalThis.resumeInjection());
    await pauseUntil(() => worker.evaluate(() => globalThis.injectionFinished), 3000, 'discard canceled injection');
    assert.equal(await frame.evaluate(() => window.reads), 1, 'only the current injection may read the chart');
    await checkPicker(true);
    assert.match(await panel.read(root => root.getElementById('inspect-status').innerText), /30/);
    await panel.click('#inspect-candle');
    await checkPicker(false);
    await canvas.click();
    assert.equal(await frame.evaluate(() => window.exportsStarted || 0), 0, 'clicking the picker again releases the chart');

    // A chart pick supersedes either order picker without changing the
    // selected source, size unit or the exchange's actual input.
    await panel.click('#link-mode');
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    assert.match(await panel.read(root => root.getElementById('field-info').textContent), /Click the|クリックしてください/);
    await arm('#inspect-candle');
    assert.match(await panel.read(root => root.getElementById('field-info').textContent), /selection canceled|選択を取り消し/);
    assert.equal((await panel.observation()).entrySource, 'field');
    await panel.click('#inspect-candle');
    await checkPicker(false);
    await panel.select('source', 'market');
    await panel.setUnit('SOL');
    await panel.click('#pick-size');
    assert.ok(await panel.read(root => root.getElementById('size-line').checkVisibility()));
    await arm('#inspect-candle');
    assert.ok(await panel.read(root => root.getElementById('size-line').hidden && root.getElementById('unit').value === 'SOL'));
    assert.equal(await page.locator('#quantity').inputValue(), '2');
    await canvas.click();
    await until(s => s.metrics.includes('2.50×'), 'first selection opens in the panel');
    await checkPicker(false);
    // Starting another pick must leave the previous verified candle intact.
    await arm('#inspect-candle', { start:start + 5 * minute, high:108 });
    assert.equal(await panel.read(root => root.querySelector('#candle-again:enabled[aria-pressed="true"]')?.textContent),
      locale === 'ja-JP' ? '選択を解除' : 'Cancel selection');
    await panel.click('#inspect-candle');
    await checkPicker(false);
    assert.ok((await display()).metrics.includes('2.50×'));
    await panel.click('#panel-order');
    await panel.click('#last-candle');
    await until(s => s.metrics.includes('2.50×') && s.labels.includes('12:00'), 'previous candle after canceled reselection');
    assert.deepEqual(await panel.read(root => [...root.querySelectorAll('.fund-brief > section > h3')].map(h => h.innerText)),
      locale === 'ja-JP' ? ['AIの講評','CoinGecko','関連記事'] : ['AI review','CoinGecko','Related news']);
    await connectedCandle(worker, panel, page, locale);
    await verifyDashboard();
    const exportsBefore = await frame.evaluate(() => {
      window.holdExport = Promise.withResolvers();
      return window.exportsStarted;
    });
    await select('#candle-again');
    await frame.waitForFunction(n => window.exportsStarted > n, exportsBefore);
    await canvas.click();
    await page.keyboard.press('Escape');
    await pauseUntil(() => panel.read(root => /selection ended|選択を終了/.test(root.getElementById('inspect-status').textContent)),
      3000, 'Escape while exporting chart data');
    await checkPicker(false);
    assert.ok((await display()).metrics.includes('2.50×'), 'Escape during a new export keeps the selected candle');
    assert.equal(await frame.evaluate(() => { window.holdExport.resolve(); return window.exportsStarted; }), exportsBefore + 1);
    await panel.click('#panel-order');
    await arm('#inspect-candle');
    await panel.click('#panel-review');
    await pauseUntil(() => panel.read(root => root.getElementById('dashboard')?.checkVisibility()), 5000, 'inline review');
    assert.equal(browser.pages().length, tabs, 'opening review stays in the panel');
    await checkPicker(false);
    await canvas.click();
    assert.equal(await frame.evaluate(() => window.exportsStarted), exportsBefore + 1, 'opening review cancels the pick');
    const journal = await panel.openDetail('#dashboard');
    await journal.waitForURL(url => url.hostname === manifest.id && url.hash === '#journal');
    await panel.closeDetail(journal);
    await page.bringToFront();
    await panel.click('#panel-order');
    // Switching to Market releases the picker. Clicking a venue input
    // cancels a new selection started from the market view as well.
    await arm('#inspect-candle');
    await panel.click(locale === 'en-US' ? 'Market' : '銘柄');
    await checkPicker(false);
    await arm('#inspect-candle');
    await page.locator('#quantity').click();
    await until(s => s.order, 'order field cancels pending selection');
    await checkPicker(false);
    await arm('#inspect-candle');
    await canvas.evaluate(node => node.click());
    await page.keyboard.press('Escape');
    await pauseUntil(() => panel.read(root => /selection ended|選択を終了/.test(root.getElementById('inspect-status').textContent)),
      5000, 'cancel picker after an untrusted script click');
    assert.ok((await display()).order);
    await select('#inspect-candle');
    const result = await until(s => s.metrics.includes('2.50×') && s.trades.includes('101'), 'verified candle and imported fill');
    assert.ok(result.overflow <= 1);
    assert.match(result.labels, /(?:先物|Perp) \+3\.00%/);
    assert.match(result.labels, /(?:現物|Spot) \+2\.00%/);
    assert.match(result.metrics, /\+0\.98%/);
    for (const price of ['100','104','99','103']) assert.ok(result.metrics.includes(price), 'OHLC ' + price);
    assert.match(result.labels, /2026-12-02 12:00/);
    assert.ok(!result.trades.includes('107'), 'a fill at the next open must not be shown');
    assert.ok(!result.review && !result.trades.includes('11.80'), 'future position results must stay hidden');
    assert.equal(browser.pages().length, tabs, 'inline analysis must not open a dashboard tab');
    assert.ok(await panel.read(root => !root.getElementById('candle-news') &&
      !root.getElementById('candle-metrics').closest('details').open),
      'verified candles have a single fundamentals panel and secondary price details are folded');
    if (locale === 'en-US' && process.env.PANEL_SCREENSHOTS)
      await card.screenshot({ path:path.join(process.env.PANEL_SCREENSHOTS, 'candle.png') });
    failReplay = true;
    await panel.click('#candle-replay');
    await until(s => /Retry backtest|バックテストを再試行/.test(s.labels) && /503/.test(s.labels) &&
      s.trades.includes('101') && !s.replay, 'failed backtest retains the candle and offers retry');
    failReplay = false;
    await panel.click('#candle-replay');
    const replay = await until(s => s.replay && s.trades.includes('101'), 'inline replay alongside the selected candle');
    assert.ok(replay.overflow <= 1);
    assert.match(replay.labels, /Simulated net P&L|費用込みの仮想損益/);
    assert.match(replay.replayValues[0], /^-\$1\.10$/, 'mean result includes round-trip simulated costs');
    assert.match(replay.replayValues.at(-1), /^0 \/ [1-9]\d*$/, 'wins and sample size are visible even when all setups lost money');
    await verifyDashboard();

    // The next candle's close is now known. Its position link may become
    // available on the entry leg, but its price and P&L still belong only to
    // the next candle. A spot error must not change that attribution.
    await write(ledger.events);
    await page.locator('#quantity').click();
    await until(s => s.order, 'return to native order');
    rateLimited = true;
    await panel.click('#last-candle');
    const partial = await until(s => s.metrics.includes('429') && s.trades.includes('101'), 'spot rate limit retains verified fills');
    assert.ok(!partial.metrics.includes('2.50×'));
    assert.ok(partial.review && !partial.trades.includes('107') && !partial.trades.includes('11.80'));
    rateLimited = false;
    await panel.click('#last-candle');
    const reopened = await until(s => s.metrics.includes('2.50×') && s.trades.includes('101'), 'reopen candle');
    assert.ok(reopened.review && !reopened.trades.includes('107') && !reopened.trades.includes('11.80'));
    await select('#candle-again', { close:102 });
    const mismatch = await until(s => /do not match|does not match|一致しません/.test(s.labels), 'reject conflicting public prices');
    assert.ok(!mismatch.trades && !mismatch.metrics.includes('2.50×'));

    await page.locator('#market').click();
    await checkPicker(false);
    await select('#inspect-candle', { start:start + minute, minutes:1 });
    const single = await until(s => s.metrics.includes('<1.00×'), 'a 0.995 ratio must stay below the median');
    assert.match(single.labels, /12:01/);
    assert.equal(single.trades, '', 'an empty fills section is omitted');
    assert.ok(!single.trades.includes('101') && !single.trades.includes('107'));
    assert.ok(requests.some(url => url.includes('interval=1m')));
    assert.ok(requests.some(url => url.includes('aggregate=1')));

    await select('#candle-again', { start:start + 5 * minute, high:108 });
    const closed = await until(s => s.review && s.trades.includes('107'), 'close on the next candle');
    assert.ok(!closed.trades.includes('101') && closed.trades.includes('11.80'));
    const review = await panel.openDetail(closed.review);
    await review.waitForURL(url => url.hostname === manifest.id && url.hash === '#journal');
    const detail = review.locator('.review-detail');
    await detail.waitFor();
    assert.equal(await review.locator('[data-review-accounts]').inputValue(),
      JSON.stringify(['bulk', 'fixture-wallet', null, 'file']));
    for (const expected of ['fixture-wallet', 'first-leg', 'next-candle', '+$11.80'])
      assert.ok((await detail.innerText()).includes(expected), expected);
    const clean = new URL(review.url());
    assert.equal(clean.searchParams.get('venue'), 'bulk');
    assert.equal(clean.searchParams.get('symbol'), 'SOL');
    assert.doesNotMatch(clean.href, /fixture|first-leg|next-candle|[a-f0-9]{8}-[a-f0-9-]{27}/);
    await panel.closeDetail(review);
    const replayed = await browser.newPage();
    clean.pathname = '/dashboard.html';
    await replayed.goto(clean.href);
    await replayed.getByText(/trade link expired|取引リンクが期限切れ/).waitFor();
    assert.equal(await replayed.locator('.review-detail').count(), 0, 'a consumed link must not open a default position');
    await replayed.close();

    // Switching back to the native input must win against a late chart response.
    const delayed = req => new URL(req.url()).searchParams.get('endTime') === String(slowEnd - 1);
    const settled = Promise.race(['requestfinished', 'requestfailed'].map(event => browser.waitForEvent(event, delayed)));
    const [slow] = await Promise.all([browser.waitForEvent('request', delayed), select('#candle-again', { start:slowEnd - 5 * minute })]);
    await page.locator('#quantity').click();
    await until(s => s.order, 'return to order while the candle loads');
    release.resolve();
    assert.equal(await settled, slow);
    if (slow.failure()) assert.match(slow.failure().errorText, /ERR_ABORTED/);
    else assert.equal((await slow.response()).status(), 200);
    await page.locator('#quantity').fill('3');
    assert.ok((await display()).order);
    assert.equal(browser.pages().length, tabs);
    // The linked order is valid only through the next five-minute close. Start the
    // handoff with enough time to bind the native input and verify the new dashboard.
    // Four panel clicks (10 s each), seven browser waits (8 s each), bind (5 s),
    // two content updates (6 s each), plus 20 s for browser/worker scheduling.
    const handoffWindow = 4 * 10_000 + 7 * browserTimeout + 5000 + 2 * 6000 + 20_000;
    const nextClose = (Math.floor(Date.now() / (5 * minute)) + 1) * 5 * minute;
    if (nextClose - Date.now() < handoffWindow)
      await pauseUntil(() => Date.now() >= nextClose, handoffWindow + 1000, 'next live order window');
    await panel.setUnit('SOL');
    await panel.select('side', 'short');
    await panel.click('#pick-size');
    await page.locator('#quantity').click();
    await pauseUntil(async () => (await panel.observation())?.notional === 309, 5000, 'bound short');
    await panel.click('#last-candle');
    await until(s => /Backtest with order settings|注文条件でバックテスト/.test(s.labels), 'linked order');
    await select('#candle-again');
    await until(s => s.metrics.includes('2.50×') && s.trades.includes('101'), 'same candle with a short order');
    // The public ticker can expire sooner than the candle window. Inspect the
    // actual bound estimate immediately before the click, even after a slow render.
    const [venueTab] = await worker.evaluate(url => chrome.tabs.query({url}), page.url());
    const pendingKey = 'perp-atlas/live/' + venueTab.id + '/pending';
    const shortReceipt = () => worker.evaluate(async key => {
      const r = (await chrome.storage.session.get(key))[key];
      if (!r) return null;
      if (!Number.isSafeInteger(r.validUntil)) throw Error('Missing pending estimate expiry');
      const {id, venue, symbol, side, notional} = r.value;
      return {id, venue, symbol, side, notional, until:r.validUntil};
    }, pendingKey);
    // Click (10 s), then frame authentication and OHLC (8 s each).
    const minimumRemaining = 10_000 + 2 * browserTimeout + 4000;
    let receipt = await shortReceipt();
    for (let renewal = 0; !receipt || receipt.until - Date.now() < minimumRemaining; renewal++) {
      assert.ok(renewal < 2, 'Could not obtain a current public quote for the candle handoff');
      const previous = receipt;
      if (previous) await pauseUntil(() => Date.now() >= previous.until, minimumRemaining + 1000, 'quote expiry');
      await page.locator('#quantity').click();
      await panel.click('#refresh');
      await pauseUntil(async () => {
        const next = await shortReceipt();
        return next && next.id !== previous?.id && next.until - Date.now() >= minimumRemaining;
      },browserTimeout,'renewed live estimate');
      await panel.click('#last-candle');
      await until(s => s.metrics.includes('2.50×') && s.trades.includes('101') &&
        /Backtest with order settings|注文条件でバックテスト/.test(s.labels), 'same candle and renewed order');
      receipt = await shortReceipt();
    }
    assert.deepEqual([receipt.venue, receipt.symbol, receipt.side, receipt.notional], ['bulk','SOL','short',309]);
    await verifyDashboard(309);
    await page.bringToFront();
    // A venue can update its form without a trusted user click.
    await page.locator('#quantity').evaluate(input => {
      input.value = '4';
      input.dispatchEvent(new Event('input', { bubbles:true }));
    });
    await panel.click('#candle-dashboard');
    await until(s => /estimate changed|注文試算が変わりました/.test(s.labels), 'reject stale order');
    assert.equal(browser.pages().length, tabs);
    const clicks = await frame.evaluate(() => window.clicks);
    assert.equal(clicks.filter(([trusted]) => trusted).length, 13);
    assert.equal(clicks.length, 14);
    assert.ok(clicks.every(([, prevented]) => !prevented));
    // The chart and heading agree on a ticker absent from the route.
    // Neither the previous order nor the previous market's fills may follow it.
    await page.evaluate(() => {
      document.getElementById('market').textContent = 'NEW.V2-USD';
      history.pushState({}, '', '/trade');
    });
    await pauseUntil(() => panel.read(root => root.querySelector('.bar .symbol')?.textContent === 'NEW.V2' &&
      root.getElementById('panel-order')?.hidden), 5000, 'market from heading only');
    await select('#inspect-candle');
    const screen = await until(s => s.metrics.includes('104'), 'screen-only ticker with a verified candle');
    assert.ok(!screen.trades.includes('101'));
    const chart = await panel.openDetail('#candle-dashboard');
    await chart.waitForURL(url => url.hostname === manifest.id && url.searchParams.has('bar'));
    const params = new URL(chart.url()).searchParams;
    assert.equal(params.get('symbol'), 'NEW.V2');
    assert.equal(JSON.parse(params.get('bar')).symbol, 'NEW.V2-USD');
    assert.equal(params.has('order'), false);
    await panel.closeDetail(chart);
    await page.bringToFront();
    await page.locator('#market').evaluate(title => { title.textContent = '1000PEPE-USD'; });
    await pauseUntil(() => panel.read(root => root.querySelector('.bar .symbol')?.textContent === '1000PEPE' &&
      root.getElementById('last-candle')?.hidden && !root.getElementById('candle-dashboard')),
      5000, 'discard the candle on a same-URL market change');
    assert.ok(requests.every(url => !/fixture-wallet|fixture-A|fixture-B|first-leg|next-candle/.test(url)));
    assert.deepEqual(errors, []);
    console.log('PASS ' + locale + ' inline candle, fill boundaries, dashboard, mismatch and view changes');
  } finally {
    release.resolve();
    await browser.close();
  }
}
(async () => { for (const locale of ['en-US', 'ja-JP']) await check(locale); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
