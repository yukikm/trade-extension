// The real chart picker, content scripts and background handler run against a
// synthetic exchange in Chromium. Only the Chrome API bridge and feeds are fixtures.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions, extension, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const scripts = require('../extension/manifest.json').content_scripts[0].js;
const origin = 'https://app.bulk.trade';
const minute = 60_000;
const start = Date.UTC(2026, 11, 2, 12);
const end = start + minute;

function chromeFixture({ language, clock }) {
  if (window !== top) return;
  window.fixtureTime = clock;
  Date.now = () => window.fixtureTime;
  window.messages = [];
  window.replies = [];
  const listeners = [];
  const runtime = {
    id: 'forming-candle-test', getURL: file => location.origin + '/extension/' + file,
    onMessage: { addListener: fn => listeners.push(fn), removeListener() {} },
    sendMessage(message) {
      window.messages.push({ type: message.type, at: Date.now(), bar: message.bar });
      const sender = { id: runtime.id, tab: { id: 1, url: location.href }, url: location.href,
        frameId: 0, documentId: 'test-document' };
      return new Promise(resolve => {
        const respond = reply => { window.replies.push(message.type); resolve(reply); };
        if (!listeners.some(fn => fn(message, sender, respond) === true)) resolve();
      });
    },
  };
  const storage = { 'perp-atlas/language': language };
  const area = {
    get: async key => structuredClone(key == null ? storage : { [key]:storage[key] }),
    set: async items => Object.assign(storage, structuredClone(items)),
    remove: async key => { delete storage[key]; },
  };
  Object.assign(window.chrome, { runtime, i18n: { getMessage: () => language }, storage: { local: area, session: area },
    tabs: { get: async () => ({ url: location.href }) }, permissions: { contains: async () => false },
    scripting: { executeScript: async ({ func, args }) => [{ documentId: 'test-document', result: await func(...args) }] },
    action: { onClicked: { addListener() {} } } });
}

const widget = `<!doctype html><meta charset="utf-8"><style>body{height:800px;margin:0}</style>
<div data-name="pane-widget-chart-gui-wrapper" style="width:640px"><span data-name="legend-series-item"></span>
<canvas width="640" height="300"></canvas></div><script>
window.reads = 0; window.exportsSeen = [];
const time = ${start / 1000}; window.visibleStart = time;
const chart = { chartType: () => 1, resolution: () => '1', symbol: () => 'SOL-USD', symbolExt: () => ({exchange:'BULK'}),
  getTimeScale: () => ({ width: () => 640, coordinateToTime: () => window.visibleStart }),
  getVisibleRange: () => ({ from: visibleStart - 3600, to: visibleStart + 60 }),
  exportData: async ({ from, to }) => {
    exportsSeen.push(from);
    if (window.holdClose && top.fixtureTime >= ${end}) await window.holdClose.promise;
    const closed = top.fixtureTime >= ${end};
    return { schema: [{type:'time'}, ...['open','high','low','close'].map(plotTitle => ({sourceType:'series', plotTitle}))],
      data: from === to && from === time ? [[window.wrongTime && closed ? time + 60 : time, 101, closed ? 116 : 110, 98, closed ? 114 : 107]] : [] };
  } };
window.tradingViewApi = { activeChart: () => { window.reads++; return chart; } };
</script>`;
const exchange = `<!doctype html><meta charset="utf-8"><style>body{padding-left:420px}iframe{width:660px;height:335px;border:0}</style>
<h1>SOL-USD</h1><label>Order size in SOL <input type="number" id="quantity" value="2"></label>
<iframe src="/widget" id="tradingview_fixture"></iframe><script type="module">
${['background.js', ...scripts].map(file => `await import('/extension/${file}');`).join('\n')}
</script>`;

async function routeFeed(route) {
  const url = new URL(route.request().url());
  if (url.origin === origin) {
    if (/^\/extension\/[\w-]+\.js$/.test(url.pathname)) {
      return route.fulfill({ contentType: 'text/javascript', body: await fs.readFile(path.join(extension, path.basename(url.pathname))) });
    }
    return route.fulfill({ contentType: 'text/html', body: url.pathname === '/widget' ? widget : exchange });
  }
  const spot = url.hostname === 'api.geckoterminal.com';
  const headers = { 'Access-Control-Allow-Origin': '*' };
  if (url.pathname.endsWith('/ticker/SOL-USD')) return route.fulfill({ headers,
    json: { symbol: 'SOL-USD', lastPrice: '107', timestamp: String(BigInt(start) * 1_000_000n) } });
  if (!spot && !url.pathname.endsWith('/klines')) return route.abort();
  const q = url.searchParams;
  const until = spot ? (Number(q.get('before_timestamp')) + 1) * 1000 : Number(q.get('endTime')) + 1;
  const interval = parseInt(q.get(spot ? 'aggregate' : 'interval'), 10) * minute;
  const count = Number(q.get('limit'));
  const rows = Array.from({ length: count }, (_, i) => {
    const time = until - (count - i) * interval;
    return [spot ? time / 1000 : time, 101, 116, 98, spot ? 111 : 114, 100];
  });
  return route.fulfill({ headers, json: spot ? { data: { attributes: { ohlcv_list: rows } } } : rows });
}

// Keep both languages and actual trusted clicks on the same mounted panel.
async function checkPanel(page, panel, language) {
  async function screen(name) {
    assert.ok(await panel.read(root => {
      const card = root.querySelector('.card');
      return card.scrollWidth <= card.clientWidth + 1;
    }), name + ' fits the panel');
    if (process.env.PANEL_SCREENSHOTS)
      await page.locator('aside[aria-label="Perp Atlas"]').screenshot({
        path:path.join(process.env.PANEL_SCREENSHOTS, language + '-' + name + '.png'),
      });
  }
  const cardScroll = () => panel.read(root => root.querySelector('.card').scrollTop);
  await screen('candle');
  await panel.click('#candle-replay');
  await pauseUntil(() => panel.read(root => root.querySelector('#candle-replay-output :is(.replay-table,.no-setups)')?.checkVisibility()),
    6000, 'inline replay');
  await screen('candle-replay');
  await panel.click('#candle-replay');
  assert.ok(await panel.read(root => root.getElementById('candle-replay-output').hidden));
  await panel.click('#panel-order');
  await page.evaluate(async start => {
    const { writeReviewHistory } = await import('/extension/click-history.js');
    const entry = { type:'fill', account:'fixture-wallet', venue:'bulk', symbol:'SOL-USD',
      quantity:'2', fee:'0.10', side:'buy', price:'100', time:start - 3600000, id:'entry-id' };
    await writeReviewHistory({ version:1, startsFlat:true, events:[entry,
      { ...entry, id:'exit-id', time:start - 1800000, side:'sell', price:'105' }] });
  }, start);
  await panel.setUnit('SOL');
  // This fixture checks the fixed-time exit independently of the default target/stop replay.
  await panel.manage();
  await panel.read(root => {
    root.getElementById('order-rules').open = true;
    root.getElementById('timing-test').open = true;
  });
  await panel.select('exit-mode', 'time');
  await panel.simulator();
  await panel.select('side', 'long');
  await panel.click('#pick-size');
  await page.locator('#quantity').click();
  await pauseUntil(async () => (await panel.observation())?.ready, 5000, 'linked estimate');
  await panel.manage();
  await panel.select('signal-mode', 'similar');
  await pauseUntil(async () => (await panel.observation())?.ready, 5000, 'similar replay');
  const viewport = page.viewportSize();
  await page.setViewportSize({width:330, height:520});
  await screen('narrow-order');
  await page.setViewportSize(viewport);
  await screen('order');
  await panel.manage();
  await panel.click('#save');
  await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)), 5000, 'saved plan');
  await panel.read(root => root.getElementById('order-analysis').scrollIntoView({ block:'center' }));
  const scroll = await cardScroll();
  await panel.manage();
  await panel.click('#order-analysis');
  assert.ok(await panel.read(root => root.querySelector('#insight .replay-table')?.checkVisibility()));
  await screen('backtest');
  await panel.click(language === 'ja' ? '自分の実績' : 'My results');
  assert.ok(await panel.read(root => root.getElementById('similar-dashboard')?.checkVisibility()));
  await panel.click(language === 'ja' ? '← 保有・計画に戻る' : '← Back to Plans');
  assert.ok(Math.abs(await cardScroll() - scroll) < 2, 'return to the same order controls');
  await panel.manage();
  await panel.click('#order-analysis');
  await panel.click(language === 'ja' ? '自分の実績' : 'My results');
  const history = await panel.read(root => {
    const view = root.getElementById('insight');
    return { text:view.textContent, amounts:[...view.querySelectorAll('[aria-label]')].map(n => n.getAttribute('aria-label')) };
  });
  assert.ok(history.amounts.includes('+$9.80'), JSON.stringify(history));
  assert.doesNotMatch(history.text, /fixture-wallet|entry-id|exit-id|9\.80/);
  await screen('similar');
  await panel.click('#panel-review');
  await pauseUntil(() => panel.read(root => /最後に保存|Last plan saved/.test(root.getElementById('insight').innerText)));
  await screen('review');
  await panel.click('#last-candle');
  await panel.click('#candle-replay');
  await pauseUntil(() => panel.read(root => root.querySelector('#candle-replay-output .replay-table')?.checkVisibility()),
    6000, 'linked candle uses the selected similar-candle condition');
  assert.deepEqual(await panel.read(root => [...root.querySelectorAll('#candle-replay-output thead [aria-label]')]
    .map(n => n.getAttribute('aria-label'))), ['$228.00', '$114.00']);
  await screen('linked-candle');
  await panel.click('#panel-order');
  assert.ok(await panel.read(root => root.getElementById('signal-mode').value === 'similar' &&
    root.getElementById('signal-mode').closest('details').open));
  assert.equal(await page.locator('#quantity').inputValue(), '2');
  assert.equal(await page.evaluate(() => window.messages.some(m => ['live-analysis','open-analysis'].includes(m.type))), false);
}

async function check(language, scenario) {
  const browser = await chromium.launchPersistentContext('', launchOptions(false, true, language === 'ja' ? 'ja-JP' : 'en-US'));
  try {
    await browser.addInitScript(chromeFixture, { language, clock: end - 2500 });
    let failPublicClose = scenario === 'retry', limitedReads = 0;
    await browser.route(/^https?:/, route => {
      const url = new URL(route.request().url());
      if (scenario === 'scroll-during-retry' && url.pathname.endsWith('/klines') && url.searchParams.get('interval') === '1m') {
        limitedReads++;
        return route.fulfill({ status: 429, headers: { 'Access-Control-Allow-Origin': '*', 'Retry-After': '1' }, json: {} });
      }
      if (failPublicClose && url.pathname.endsWith('/klines') && url.searchParams.get('interval') === '1m')
        return route.fulfill({ status: 503, headers: { 'Access-Control-Allow-Origin': '*' }, json: {} });
      return routeFeed(route);
    });
    const page = await browser.newPage();
    await page.goto(origin + '/trade/SOL-USD');
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    const frame = page.frame({ url: origin + '/widget' });
    await panel.click('#inspect-candle');
    await frame.waitForFunction(() => window.reads > 0);
    await frame.locator('canvas').click();
    const status = () => panel.read(root => ({ text: root.getElementById('insight').innerText,
      analysis: !!root.getElementById('candle-dashboard')?.checkVisibility(),
      replay: !!root.getElementById('candle-replay')?.checkVisibility(),
      selected: root.getElementById('last-candle').checkVisibility(),
      metrics: root.getElementById('candle-metrics')?.textContent || '' }));
    const forming = language === 'ja' ? /形成中/ : /forming/i;
    const preview = await pauseUntil(async () => { const s = await status(); return forming.test(s.text) && s.text.includes('107') && s; }, 3500, 'provisional candle');
    assert.match(preview.text, /SOL/);
    for (const price of [101, 110, 98, 107]) assert.ok(preview.text.includes(String(price)), 'provisional price ' + price);
    assert.match(preview.text, /12:00/);
    assert.match(preview.text, /12:01/);
    assert.match(preview.text, /12:00:57/);
    assert.match(preview.text, /UTC/);
    assert.equal(preview.analysis, false);
    assert.equal(preview.replay, false);
    const count = type => page.evaluate(kind => window.messages.filter(m => m.type === kind).length, type);
    assert.equal(await count('live-candle'), 0, 'before close the selection cannot reach public verification or analysis');
    if (scenario === 'scroll') {
      // A scroll in the exchange frame invalidates the selected pixel/time anchor.
      await frame.evaluate(() => { window.visibleStart += 60; });
      await page.mouse.wheel(0, 80);
      await pauseUntil(async () => !(await status()).text.includes('107'), 3500, 'discard scrolled candle');
    }
    if (scenario === 'switch-market') {
      await page.evaluate(() => {
        history.pushState({}, '', '/trade/BTC-USD');
        document.querySelector('h1').textContent = 'BTC-USD';
      });
      await pauseUntil(async () => { const s = await status(); return s && s.text.includes('BTC') && !s.text.includes('107'); },
        5000, 'new market discards the old candle');
    }
    if (scenario === 'late' || scenario === 'range-before') await frame.evaluate(() => { window.holdClose = Promise.withResolvers(); });
    if (scenario === 'wrong-time') await frame.evaluate(() => { window.wrongTime = true; });
    await page.evaluate(value => { window.fixtureTime = value; }, end);
    if (scenario === 'closed' || scenario === 'range-after') {
      // Auto-follow shifts the pointer onto the next bar, keeping the selected
      // candle visible without changing its market or timeframe.
      await frame.evaluate(() => { window.visibleStart += 60; });
      await pauseUntil(async () => (await status()).analysis, 6000, 'verified closed candle');
      const result = await status();
      assert.equal(result.replay, true);
      assert.match(result.metrics, /114/);
      assert.match(result.metrics, /116/);
      assert.doesNotMatch(result.metrics, /107/);
      const verification = await page.evaluate(() => window.messages.filter(m => m.type === 'live-candle'));
      assert.equal(verification.length, 1);
      assert.equal(verification[0].at, end);
      assert.equal(verification[0].bar.close, 114);
      assert.equal(verification[0].bar.provisional, undefined);
      assert.deepEqual(await frame.evaluate(() => window.exportsSeen), [start / 1000, start / 1000]);
      if (scenario === 'closed') await checkPanel(page, panel, language);
      if (scenario === 'range-after') {
        await frame.evaluate(() => { window.visibleStart += 86400; });
        await pauseUntil(async () => !(await status()).selected, 3500, 'discard verified candle after chart API scroll');
        assert.equal((await status()).analysis, false);
        assert.doesNotMatch((await status()).text, /107|114/);
      }
    } else if (scenario === 'retry') {
      await page.waitForFunction(() => window.replies.includes('live-candle'));
      const failed = await status();
      assert.equal(failed.selected, true);
      assert.equal(failed.analysis, false);
      failPublicClose = false;
      await panel.click('#last-candle');
      await pauseUntil(async () => (await status()).analysis, 6000, 'retry closed candle from the selected tab');
      assert.equal(await count('live-chart-close'), 2);
      assert.equal(await count('live-candle'), 2);
      assert.match((await status()).metrics, /114/);
    } else if (scenario === 'scroll-during-retry') {
      await pauseUntil(() => limitedReads === 1, 6000, 'rate-limited close verification');
      const before = await count('live-public-stop');
      await frame.evaluate(() => { window.visibleStart += 86400; });
      await page.mouse.wheel(0, 80);
      await pauseUntil(async () => await count('live-public-stop') > before, 1500, 'cancel the discarded close verification');
      await page.waitForFunction(() => window.replies.includes('live-candle'));
      assert.equal(limitedReads, 1);
      assert.equal((await status()).analysis, false);
      assert.equal((await status()).selected, false);
    } else if (scenario === 'range-before') {
      await frame.waitForFunction(() => window.exportsSeen.length === 2);
      // The chart API can change the visible range without a DOM scroll or wheel.
      await frame.evaluate(() => { window.visibleStart += 86400; window.holdClose.resolve(); });
      await pauseUntil(async () => !(await status()).selected, 3500, 'discard out-of-view candle during close export');
      assert.equal((await status()).analysis, false);
      assert.doesNotMatch((await status()).text, /107|114/);
      assert.equal(await count('live-candle'), 0);
    } else if (scenario === 'late') {
      await frame.waitForFunction(() => window.exportsSeen.length === 2);
      await page.locator('#quantity').click();
      await frame.evaluate(() => window.holdClose.resolve());
      await page.waitForFunction(() => window.replies.includes('live-chart-close'));
      await page.evaluate(() => new Promise(resolve => requestAnimationFrame(resolve)));
      const result = await status();
      assert.equal(result.analysis, false);
      assert.equal(result.text.includes('107'), false);
      assert.equal(await count('live-candle'), 0);
    } else if (scenario === 'wrong-time') {
      await page.waitForFunction(() => window.replies.includes('live-chart-close'));
      await pauseUntil(async () => /Cannot identify the candle for this time/.test((await status()).text), 3500, 'wrong timestamp');
      assert.doesNotMatch((await status()).text, /107|114/);
      assert.equal(await count('live-candle'), 0);
    } else {
      assert.equal((await status()).analysis, false);
      assert.equal(await count('live-candle'), 0);
    }
    console.log('PASS', language, scenario);
  } finally { await browser.close(); }
}
(async () => {
  for (const language of ['ja', 'en']) await check(language, 'closed');
  for (const scenario of ['scroll', 'late', 'wrong-time', 'switch-market', 'range-before', 'range-after', 'retry', 'scroll-during-retry']) await check('en', scenario);
})().catch(error => { console.error(error); process.exitCode = 1; });
