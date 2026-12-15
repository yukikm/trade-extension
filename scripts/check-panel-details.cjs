// The exchange and APIs are fixtures. Chrome owns the frames, permissions,
// extension ports, navigation history and trusted user gestures.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const ticket = '<h1 data-market-selector>SOL-USD</h1><form><input id="quantity" type="number" value="2.75"></form>';

async function checkDetailRecovery(context, locale) {
  const { worker } = await workerInfo(context, locale);
  const page = await context.newPage();
  const tabs = context.pages().length;
  try {
    await page.goto(venue);
    const panel = await panelDriver(page);
    await panel.click('#panel-review');
    // Fail one delivery on either side of the MV3 handshake. The real
    // controller must bind every attempt, including the retry, to the same
    // document. Use a synthetic order receipt to exercise #journal offline.
    await worker.evaluate(async locale => {
      const send = chrome.tabs.sendMessage;
      const token = crypto.randomUUID();
      await chrome.storage.session.set({['perp-atlas/order-view/' + token]:{
        venue:'bulk', symbol:'SOL', similar:true, until:Date.now() + 60000,
        values:{side:'short', notional:210, compareNotional:105, signalMode:'similar'},
      }});
      const fault = globalThis.detailFault = {
        drop:locale === 'ja' ? 'attach' : 'ready', documents:[], block:false,
        restore() { chrome.tabs.sendMessage = send; delete globalThis.detailFault; },
      };
      chrome.tabs.sendMessage = async (tabId, message, ...args) => {
        if (message.type !== 'panel-detail') return send(tabId, message, ...args);
        if (message.op === 'attach') fault.documents.push(message.documentId);
        if (message.op === fault.drop) {
          fault.drop = null;
          if (message.op === 'attach') await send(tabId, message, ...args);
          throw Error('Transient delivery failure');
        }
        const response = await send(tabId, message, ...args);
        if (message.op === 'attach' && response?.view === 'dashboard') {
          if (fault.block) return {...response, href:chrome.runtime.getURL('panel.html')};
          const route = new URL(response.href);
          route.searchParams.set('order',token);
          return {...response, href:route.href};
        }
        return response;
      };
    }, locale);
    const frame = await panel.openDetail('#dashboard', '#review-body button:last-child');
    await pauseUntil(() => worker.evaluate(() => globalThis.detailFault.documents.length >= 2));
    const documents = await worker.evaluate(() => globalThis.detailFault.documents);
    assert.equal(documents.length, 2);
    assert.equal(new Set(documents).size, 1, 'reattach the original document');
    await pauseUntil(() => panel.read(root => root.getElementById('detail-loading').textContent === ''));
    const retry = frame.getByRole('button',{name:/相場を再取得|Reload market data/});
    await retry.click();
    await retry.waitFor();
    assert.equal(await frame.locator('#notional').inputValue(),'210');
    await frame.getByRole('button',{name:/全履歴を表示|Show full history/}).click();
    await frame.getByText(/この取引所の履歴はまだありません|No history for this exchange yet/).first().waitFor();
    await panel.closeDetail(frame);
    // An invalid route must never render. Two consecutive bootstrap failures
    // leave an explicit recovery action in place, without an automatic loop.
    await worker.evaluate(() => { globalThis.detailFault.block = true; });
    await panel.click('#dashboard');
    await pauseUntil(() => panel.read(root => root.getElementById('detail-retry')?.checkVisibility()));
    assert.equal(await worker.evaluate(() => globalThis.detailFault.documents.length), 4);
    assert.equal(await panel.read(root => root.querySelector('#panel-detail iframe') !== null), false);
    await worker.evaluate(() => { globalThis.detailFault.block = false; });
    const reopened = await panel.openDetail('#detail-retry', '#review-body button:last-child');
    assert.equal(new URL(reopened.url()).hash, '#journal');
    await panel.closeDetail(reopened);
    assert.equal(await panel.read(root => root.activeElement?.id), 'dashboard');
    assert.equal(await page.locator('#quantity').inputValue(), '2.75');
    assert.equal(context.pages().length,tabs);
  } finally {
    await worker.evaluate(() => globalThis.detailFault?.restore());
    await page.close();
  }
}

async function checkPanelLayout(context, locale) {
  const { worker } = await workerInfo(context, locale);
  const page = await context.newPage();
  try {
    // Use a separate origin so fast pointer movement can cross a process boundary.
    await page.route(venue, route => route.fulfill({contentType:'text/html',
      body:ticket + '<iframe src="https://chart.invalid/" width="1360" height="780"></iframe>'}));
    await page.route('https://chart.invalid/', route => route.fulfill({contentType:'text/html',
      body:'<canvas width="1300" height="740" onclick="this.dataset.clicked=1"></canvas>'}));
    await page.goto(venue);
    const panel = await panelDriver(page);
    const host = page.locator('aside[data-perp-atlas-panel]');
    const bounds = () => host.boundingBox();
    const center = selector => panel.read((root, selector) => {
      const { x, y, width, height } = root.querySelector(selector).getBoundingClientRect();
      return [x + width / 2, y + height / 2];
    }, selector);
    async function drag(selector, dx, dy, cancel = false) {
      const [x, y] = await center(selector);
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x + dx, y + dy, { steps: 6 });
      if (cancel) await page.keyboard.press('Escape');
      await page.mouse.up();
    }
    async function expectLayout(expected, label) {
      await pauseUntil(async () => {
        const box = await bounds();
        return box && Object.keys(expected).every(key => Math.abs(box[key] - expected[key]) < 2);
      }, 3000, label);
    }
    await host.waitFor();
    const initial = await bounds();
    await drag('#panel-resize', 120, -220);
    await expectLayout({ ...initial, width: initial.width + 120, height: initial.height - 220 }, 'resize over the chart');
    const resized = await bounds();
    await drag('#panel-move', 310, -80);
    const moved = await bounds();
    assert.ok(moved.x > resized.x && moved.y < resized.y, 'move both axes');
    const chart = page.frameLocator('iframe').locator('canvas');
    assert.equal(await chart.getAttribute('data-clicked'), null);
    await chart.click({position:{x:60, y:170}});
    assert.equal(await chart.getAttribute('data-clicked'), '1', 'the exposed chart remains interactive');
    await panel.click('#toggle');
    assert.ok((await bounds()).height < moved.height);
    assert.equal(await panel.read(root => root.getElementById('panel-resize').checkVisibility()), false);
    await panel.click('#toggle');
    await expectLayout(moved, 'expand with the chosen layout');
    await page.reload();
    await expectLayout(moved, 'restore after reload');
    const viewport = page.viewportSize();
    await page.setViewportSize({ width: 375, height: 440 });
    await pauseUntil(() => panel.read(root => {
      const { x, y, right, bottom } = root.host.getBoundingClientRect();
      return x >= 0 && y >= 0 && right <= innerWidth && bottom <= innerHeight;
    }), 3000, 'fit the smaller viewport');
    await page.setViewportSize(viewport);
    await expectLayout(moved, 'restore after viewport expansion');
    await panel.read(root => root.getElementById('panel-move').focus());
    await page.keyboard.press('ArrowLeft');
    assert.ok((await bounds()).x < moved.x, 'move with the keyboard');
    await panel.read(root => root.getElementById('panel-resize').focus());
    await page.keyboard.press('ArrowDown');
    assert.ok((await bounds()).height > moved.height, 'resize with the keyboard');
    await panel.click('#panel-review');
    const detail = await panel.openDetail('#dashboard');
    const before = await bounds();
    await drag('#panel-move', 110, 0);
    assert.ok((await bounds()).x > before.x && !detail.isDetached(), 'move without replacing the detail frame');
    const placed = await bounds();
    await drag('#panel-resize-nw', 60, 60, true);
    await expectLayout(placed, 'Escape cancels the resize and keeps the detail open');
    await drag('#panel-resize', -250, -120);
    const narrow = await bounds();
    assert.ok(narrow.width < before.width && narrow.height < before.height && !detail.isDetached());
    assert.ok(await panel.read(root => {
      const card = root.querySelector('.card');
      return card.scrollWidth <= card.clientWidth && root.querySelector('#dismiss').getBoundingClientRect().right <= card.getBoundingClientRect().right;
    }), 'detail frame and header tools fit at minimum width');
    assert.ok(await detail.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await panel.click('#detail-resize');
    assert.ok((await bounds()).width > narrow.width);
    await panel.click('#detail-resize');
    await expectLayout(narrow, 'Narrow restores the manually chosen width');
    await panel.closeDetail(detail);
    await panel.click('#panel-order');
    await page.mouse.dblclick(...await center('.brand'));
    await expectLayout(initial, 'reset the position and size');
    await page.reload();
    await expectLayout(initial, 'reset survives reload');
    assert.equal(await page.locator('#quantity').inputValue(), '2.75');
  } finally {
    await page.close();
    await worker.evaluate(() => chrome.storage.local.remove('perp-atlas/panel-layout/bulk'));
  }
}

async function checkComparisonChart(detail, locale) {
  const toggle = detail.locator('details#comparison-chart > summary');
  const chart = detail.locator('#comparison-chart #chart');
  const slider = chart.getByRole('slider');
  const selected = detail.locator('#selected');
  const spread = detail.locator('#spot-spread');
  const expected = await detail.evaluate(async () => {
    const { demoMarket } = await import('./market.js');
    const { spot, perp } = demoMarket('bulk', 'SOL');
    return [-1, -2].map(i => (perp.at(i).close / spot.at(i).close - 1) * 100);
  });
  async function checkMetrics(time, expectedSpread) {
    assert.ok((await selected.innerText()).includes(time));
    for (const id of ['selected', 'spot-change', 'perp-change', 'spot-spread', 'volume'])
      assert.ok(await detail.locator('#' + id).isVisible(), id + ' remains visible without the chart');
    const displayed = (await spread.innerText()).replace('−', '-');
    assert.match(displayed, /^[+-]?\d+(?:\.\d+)?%$/);
    assert.ok(Math.abs(parseFloat(displayed) - expectedSpread) <= 0.005, 'spread uses the selected spot and perp closes');
  }
  assert.equal(await toggle.innerText(), locale === 'ja' ? '比較チャートを表示' : 'Show comparison chart');
  assert.equal(await chart.isVisible(), false);
  assert.equal(await chart.locator('*').count(), 0, 'no chart rendered until requested');
  await checkMetrics('23:55 UTC', expected[0]);
  await toggle.click();
  await slider.waitFor();
  const latest = Number(await slider.getAttribute('aria-valuenow'));
  await slider.press('ArrowLeft');
  assert.equal(Number(await slider.getAttribute('aria-valuenow')), latest - 1);
  await toggle.click();
  await slider.waitFor({state:'hidden'});
  await checkMetrics('23:50 UTC', expected[1]);
  // The replay guide can jump straight to the optional chart.
  await detail.locator('.panel-settings > summary').click();
  await detail.locator('#replay-candle').click();
  await slider.waitFor();
  assert.ok(await slider.evaluate(node => node === document.activeElement));
  assert.equal(Number(await slider.getAttribute('aria-valuenow')), latest - 1, 'reopening preserves the selected candle');
  await toggle.click();
  await slider.waitFor({state:'hidden'});
  await detail.locator('.panel-settings > summary').click();
}

async function check(context, locale) {
  const {worker} = await workerInfo(context, locale);
  const page = await context.newPage();
  const opened = [];
  const record = tab => opened.push(tab);
  context.on('page', record);
  try {
    await page.goto(venue);
    const panel = await panelDriver(page);
    const history = await page.evaluate(() => window.history.length);
    await panel.click('#panel-review');
    const detail = await panel.openDetail('#dashboard');
    await detail.locator('#auto-review[data-status=waiting]').waitFor();
    assert.equal(await detail.locator('#venue').inputValue(), 'bulk');
    assert.equal(await detail.locator('#asset').inputValue(), 'SOL');
    assert.equal(await detail.locator('html').getAttribute('lang'), locale);
    const width = () => detail.evaluate(() => innerWidth);
    const narrow = await width();
    await panel.click('#detail-resize');
    await pauseUntil(async () => await width() > narrow);
    await panel.click('#detail-resize');
    await pauseUntil(async () => await width() === narrow);
    await panel.click('#dock');
    assert.ok(await panel.read(root => root.host.getBoundingClientRect().left > innerWidth/2));
    await panel.click('#dock');
    // No exchange data may be persisted just by browsing details.
    assert.equal(await worker.evaluate(async () => (await chrome.storage.local.get('perp-atlas/auto-history'))['perp-atlas/auto-history']), undefined);
    await detail.locator('nav [data-page=plans]').click();
    await detail.locator('#plans').waitFor();
    await detail.locator('.plans-empty a').click();
    await detail.locator('#analysis').waitFor();
    await detail.locator('.panel-settings > summary').click();
    await detail.selectOption('#mode','demo');
    await detail.locator('#save:enabled').waitFor();
    await detail.locator('.panel-settings > summary').click();
    await checkComparisonChart(detail, locale);
    assert.equal(await page.evaluate(() => window.history.length), history);
    assert.equal(page.url(), venue);
    assert.deepEqual(opened, []);
    for (const width of [375, 768, 1280]) {
      await page.setViewportSize({width,height:720});
      assert.ok(await panel.read(root => {
        const {x,y,right,bottom} = root.host.getBoundingClientRect();
        return x >= 0 && right <= innerWidth && y >= 0 && bottom <= innerHeight;
      }));
      assert.ok(await detail.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    }
    const source = 'https://example.org/reference';
    await detail.evaluate(href => {
      const a = Object.assign(document.createElement('a'), {href, target:'_blank', id:'test-source', textContent:'Source'});
      document.getElementById('analysis').prepend(a);
    }, source);
    await detail.locator('#test-source').click();
    assert.equal(await detail.locator('.panel-source input').inputValue(),source);
    await detail.locator('.panel-source input').press('Escape');
    assert.equal(await detail.locator('.panel-source').count(),0);
    await detail.locator('#save').click();
    await detail.locator('#save-msg').filter({hasText:/保存しました|Plan saved/}).waitFor();
    assert.equal(await detail.evaluate(async () => (await (await import('./storage.js')).allPlans())[0].candleTime),
      Date.UTC(2026, 11, 7, 23, 50), 'saving while collapsed uses the chosen candle');
    await detail.locator('[data-page=plans]').click();
    const remove = detail.getByRole('button', {name:/この計画を削除|Delete plan/}).first();
    await remove.click();
    await detail.locator('dialog[open]').waitFor();
    await page.keyboard.press('Escape');
    await detail.locator('dialog').waitFor({state:'detached'});
    assert.equal(await detail.locator('.plan-item').count(),1);
    await remove.click();
    await detail.locator('dialog button').last().click();
    await detail.locator('.plans-empty').waitFor();
    await detail.locator('[data-page=journal]').click();
    await detail.locator('#journal').waitFor();
    assert.equal(await page.evaluate(() => window.history.length), history);
    await page.keyboard.press('Escape');
    await panel.waitForClose(detail);
    assert.deepEqual(await panel.read(root => [root.activeElement?.id, root.getElementById('panel-review').getAttribute('aria-pressed')]),
      ['dashboard','true']);
    const second = await panel.openDetail('#review-plans');
    await page.locator('[data-market-selector]').evaluate(node => node.textContent='BTC-USD');
    await panel.waitForClose(second);
    assert.equal(await page.locator('#quantity').inputValue(),'2.75');
    assert.equal(page.url(), venue);
    assert.deepEqual(opened, []);
  } finally {
    context.off('page',record);
    await page.close();
  }
}

(async () => {
  const context = await launchInstalled('ja-JP',['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    context.setDefaultTimeout(6500);
    const errors = [];
    context.on('weberror', e => errors.push(e.error().message));
    await context.route(/^https?:/, route => {
      const request = route.request();
      if (request.url() === venue) return route.fulfill({contentType:'text/html',
        headers:{'Content-Security-Policy':"default-src 'self'; frame-src 'none'; require-trusted-types-for 'script'"},
        body:ticket});
      if (request.url().startsWith('https://example.org/')) errors.push('Source navigation');
      return route.fulfill({status:503,body:'Offline'});
    });
    for (const locale of ['ja','en']) await checkDetailRecovery(context,locale);
    for (const locale of ['ja','en']) await checkPanelLayout(context,locale);
    for (const locale of ['ja','en']) await check(context,locale);
    assert.deepEqual(errors,[]);
    console.log('PASS panel drag, resize, restore, reset, in-panel review, optional comparison chart, spread, width, source links, cancel/delete, focus, history, market switch · JA/EN');
  } finally {await context.close();}
})().catch(e => {console.error(e); process.exitCode=1;});
