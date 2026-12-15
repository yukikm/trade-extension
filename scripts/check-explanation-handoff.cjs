// Disposable extension profile and synthetic market replies only. No AI server.
const assert = require('node:assert/strict');
const { launchInstalled, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
async function mockVenue(route) {
  const url = new URL(route.request().url());
  if (url.href === venue) return route.fulfill({
    contentType: 'text/html',
    body: '<main style="margin:150px 0 0 50vw"><label>Order size in SOL <input id="size" type="number" value="2"></label></main>',
  });
  const spot = url.hostname === 'api.geckoterminal.com';
  if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
    return route.abort();
  const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
    : Number(url.searchParams.get('endTime')) + 1;
  const bars = Array.from({ length: 48 }, (_, i) => [(end - (48 - i) * 300_000) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
  return route.fulfill({ json: spot ? { data: { attributes: { ohlcv_list: bars } } } : bars });
}

async function replay(context, dashboard) {
  const page = await context.newPage();
  await page.goto(dashboard + '?mode=demo');
  const size = page.locator('#explain-size');
  await page.locator('#save:enabled').waitFor();
  await page.locator('#signalMode').selectOption('similar');
  const mean = await page.locator('#top-mean').textContent();
  await size.locator('.ai-question').press('Enter');
  const result = size.locator('.ai-result');
  await result.waitFor();
  assert.match(await result.innerText(), /2,151.*-\$2\.68.*-\$1\.34/);
  await result.locator('button').click();
  assert.ok(await page.locator('#evidence [data-cost]').isVisible());
  assert.equal(await page.locator('#top-mean').textContent(), mean);
  await size.locator('.ai-question').press('Escape');
  assert.equal(await size.locator('.ai-body').isVisible(), false);
  assert.ok(await size.locator('.ai-question').evaluate(node => node === document.activeElement));
  const history = page.locator('#explain-history');
  await history.locator('.ai-question').click();
  assert.match(await history.innerText(), /9件.*\+\$0\.69/);
  assert.equal(await history.locator('.ai-result, input').count(), 0);
  await history.locator('.ai-body button').first().click();
  assert.ok(await page.locator('#similar-outcomes').evaluate(node => node.open));
  await page.locator('#explain-market .ai-question').click();
  await page.locator('#explain-market .ai-result').waitFor();
  for (const width of [375, 768, 1280]) {
    await page.setViewportSize({ width, height: 850 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  }
  await page.locator('#compareNotional').fill('225');
  assert.equal(await page.locator('.ai-result').count(), 0);
  await size.locator('.ai-question').click();
  assert.match(await result.innerText(), /225\.00/);
  assert.doesNotMatch(await result.innerText(), /500\.00/);
  assert.equal(await page.locator('#ai-settings').isVisible(), false);
  await page.close();
}

async function handoff(context, worker) {
  const page = await context.newPage();
  await page.goto(venue);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.setUnit('SOL');
  // This fixture checks the fixed-time exit independently of the default target/stop replay.
  await panel.read(root => {
    root.getElementById('order-settings').open = true;
    root.getElementById('timing-test').open = true;
  });
  await panel.select('exit-mode', 'time');
  await panel.read(root => { root.getElementById('order-settings').open = false; });
  await panel.select('side', 'long');
  await panel.click('#pick-size');
  await page.locator('#size').click();
  await pauseUntil(async () => (await panel.observation())?.ready);
  await panel.read(root => { root.getElementById('order-settings').open = true; });
  await panel.select('signal-mode', 'similar');
  await pauseUntil(() => panel.read(root => root.getElementById('signal-status').textContent.includes('31件')));
  const tabs = context.pages().length;
  await panel.click('#order-analysis');
  assert.ok(await panel.read(root => root.querySelector('#insight .replay-table')?.checkVisibility()));
  assert.equal(context.pages().length, tabs, 'viewing comparison evidence stays in the panel');
  const dashboard = await panel.openDetail('#order-explain');
  const question = dashboard.locator('#explain-size .ai-question');
  // Wait for the local assessment lookup and its final render.
  await dashboard.locator('#save:enabled').waitFor();
  await question.waitFor();
  assert.ok(await question.evaluate(node => node === document.activeElement));
  assert.equal(await question.getAttribute('aria-expanded'), 'false');
  assert.equal(await dashboard.locator('#notional').inputValue(), '202');
  assert.equal(await dashboard.locator('#signalMode').inputValue(), 'similar');
  const query = new URL(dashboard.url()).searchParams;
  assert.ok(query.has('order'));
  assert.ok([...query.keys()].every(key => ['venue', 'symbol', 'order'].includes(key)));
  const key = 'perp-atlas/order-view/' + query.get('order');
  assert.deepEqual(await worker.evaluate(key => chrome.storage.session.get(key), key), {});
  await question.click();
  await dashboard.locator('#explain-size .ai-pairing').waitFor();
  await dashboard.getByRole('button',{name:'AIの接続設定を開く'}).waitFor();
  assert.match(await dashboard.locator('#explain-size').innerText(), /31件/);
  const original = new URL(dashboard.url());
  await panel.closeDetail(dashboard);
  assert.ok(await panel.read(root => root.querySelector('#insight .replay-table')?.checkVisibility()));
  assert.equal(context.pages().length, tabs);
  // Reopening the one-use receipt in a standalone extension document must fail.
  original.pathname = '/dashboard.html';
  await page.goto(original.href);
  await page.locator('#status').filter({ hasText: '有効期限' }).waitFor();
  assert.equal(await page.locator('#explain-size .ai-question').count(), 0);
}

(async () => {
  const context = await launchInstalled('ja-JP', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const { manifest, worker } = await workerInfo(context, 'ja');
    const errors = [], external = [];
    context.setDefaultTimeout(10000);
    context.on('page', page => page.on('pageerror', e => errors.push(e.message)));
    await context.route(/^https?:/, route => {
      const request = route.request();
      if (request.method() !== 'GET' || /127\.0\.0\.1|openai\.com/.test(request.url())) external.push(request.url());
      return mockVenue(route);
    });
    await replay(context, 'chrome-extension://' + manifest.id + '/dashboard.html');
    await handoff(context, worker);
    assert.deepEqual(errors, []);
    assert.deepEqual(external, []);
    console.log('PASS offline explanations, keyboard, evidence and single-use exchange handoff');
  } finally {
    await context.close();
  }
})().catch(e => { console.error(e); process.exitCode = 1; });
