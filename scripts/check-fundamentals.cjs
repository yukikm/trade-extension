// Offline dashboard walkthrough and delayed replies on a simulated extension port.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

async function checkRetainedPosition(page) {
  const events = ['wallet-A', 'wallet-B'].flatMap(account => ['buy', 'sell'].map((side, i) => ({
    type: 'fill', venue: 'bulk', account, id: account + '-' + side, symbol: 'SOL-USD',
    time: Date.parse('2026-09-18T' + (i ? '11:15:20Z' : '10:03:42Z')), side, quantity: '1', fee: '0.01', price: '100',
  })));
  await replaceJournal(page, { version: 1, startsFlat: true, events });
  await page.evaluate(async () => {
    const { renderReview } = await import('./review-ui.js');
    const { refreshStoredHistory, reviewPositions } = await import('./review-history.js');
    const { accountKey } = await import('./similar-trades.js');
    const { example } = await import('./fundamentals-demo.js');
    const file = await refreshStoredHistory();
    const position = reviewPositions(file).closed.find(p => p.account === 'wallet-A');
    const root = document.createElement('div');
    root.id = 'review-fixture';
    document.body.append(root);
    renderReview(root, { venue: 'bulk', selection: { group: accountKey(position), positionId: position.id } });
    window.journal = { selections: [], disconnects: 0, detail: root.querySelector('.review-detail') };
    chrome.runtime = { connect() {
      const port = example('SOL', 'close').openPort();
      return { ...port,
        onMessage: { addListener(fn) {
          port.onMessage.addListener(reply => fn({ ...reply, model: 'example', remaining: { standard: 8 } }));
        } },
        postMessage(request) {
          if (request.op === 'search') journal.selections.push(request.context.owner);
          port.postMessage(request);
        },
        disconnect() { journal.disconnects++; port.disconnect(); },
      };
    } };
  });
  const host = page.locator('#review-fixture .review-detail .fund-host');
  await host.locator('summary').click();
  await host.locator('[value="close"]').click();
  const before = await host.locator('.fund-intro').innerText();
  assert.match(before, /GeckoTerminal.*25/);
  assert.match(before, /SOL-USD.*(?:UTC日|UTC day).*2026-09-18/);
  assert.deepEqual(await page.evaluate(() => journal.selections), []);
  await host.locator('.fund-search').click();
  await host.locator('.fund-preview').click();
  await host.locator('.fund-submit').waitFor();
  const revision = await page.evaluate(async () => {
    const { previewErasure, confirmErasure } = await import('./account-erasure.js');
    const { storedHistory } = await import('./review-history.js');
    const scope = { venue: 'bulk', account: 'wallet-B' };
    await confirmErasure(scope, await previewErasure(scope), []);
    return storedHistory().revision;
  });
  assert.match(revision, /^erased\//);
  assert.ok(await page.evaluate(() => journal.detail.isConnected));
  assert.equal(await page.evaluate(() => journal.disconnects), 1);
  assert.equal(await host.locator('.fund-submit, article').count(), 0);
  await host.locator('.fund-search').click();
  await host.locator('.fund-preview').waitFor();
  const [first, next] = await page.evaluate(() => journal.selections);
  assert.equal(first.phase, 'close');
  assert.equal(first.account, 'wallet-A');
  assert.notEqual(first.history, revision);
  assert.deepEqual(next, { ...first, history: revision });
}

async function exercise(browser, locale) {
  const page = await browser.newPage({ locale, offline: true });
  const errors = [];
  page.setDefaultTimeout(6000);
  page.on('pageerror', error => errors.push(error.message));
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    const type = { js: 'application/javascript', html: 'text/html', css: 'text/css' }[url.pathname.split('.').pop()];
    if (url.origin === 'http://localhost:9311' && type && /^\/[a-z0-9-]+\.\w+$/.test(url.pathname))
      return route.fulfill({ contentType: type, path: path.join(extension, url.pathname.slice(1)) });
    errors.push(url.href);
    return route.abort();
  });
  try {
    await page.goto('http://localhost:9311/dashboard.html?mode=demo');
    const root = page.locator('#fundamentals');
    const cases = [
      ['open', '0.42', /Aligned|整合/], ['candle', '-0.74', /Divergent|逆行/],
      ['close', '-0.16', /Mixed|混在/], ['overview', '0.08', /Mixed|混在/],
    ];
    let index = 0;
    for (const venue of ['bulk', 'pacifica', 'jupiter', 'gmtrade', 'phoenix']) {
      await page.selectOption('#venue', venue);
      for (const asset of ['SOL', 'BTC', 'ETH']) {
        const [view, price, verdict] = cases[index++ % cases.length];
        await page.selectOption('#asset', asset);
        await page.locator('#save:enabled').waitFor();
        await root.locator('.fund-host > summary').press('Enter');
        await root.locator('[value="' + view + '"]').click();
        await root.locator('.fund-search').press('Enter');
        const articles = root.locator('article');
        assert.equal(await articles.count(), view === 'open' ? 1 : 2);
        assert.equal(await root.locator('a').count(), 0);
        if (view === 'close') assert.match(await root.innerText(), /新規後に判明|Learned after opening/);
        await root.locator('.fund-preview').click();
        const input = JSON.parse(await root.locator('pre').innerText());
        assert.equal(input.market.price, price);
        assert.equal(input.locale, locale.slice(0, 2));
        assert.equal(input.asset, asset);
        assert.equal(input.articles.at(-1).relation, view === 'candle' ? 'inside' : 'before');
        assert.doesNotMatch(JSON.stringify(input), /owner|url|versionHash|openedAt|articleId/);
        await root.locator('.fund-submit').press('Enter');
        const output = root.locator('.fund-analysis');
        assert.match(await output.innerText(), verdict);
        if (view === 'candle') assert.match(await output.innerText(), /順序は不明|timing within/);
        for (const ref of ['F1', 'M1']) {
          await output.getByText('[' + ref + ']', { exact: true }).first().press('Enter');
          assert.equal(await page.evaluate(() => document.activeElement.dataset.evidence), ref);
        }
      }
    }
    await root.locator('[value="open"]').click();
    assert.equal(await root.locator('.fund-analysis').count(), 0);
    await root.locator('.fund-partial').click();
    assert.match(await root.innerText(), /判断保留|Withheld/);
    assert.equal(await root.locator('.fund-preview').count(), 0);

    // Reuse the synthetic input but require a real confirm/verify handshake.
    // Replacing the selection before verify must prevent sending.
    await page.evaluate(async () => {
      const { example } = await import('./fundamentals-demo.js');
      const { context, openPort } = example('SOL', 'open');
      Object.assign(context, { kind: 'position', venue: 'gmtrade' });
      window.flow = { current: true, calls: [] };
      const host = document.createElement('div');
      host.id = 'port-fixture';
      document.body.append(host);
      PerpAtlasFundamentals.mount(host, { context, valid: () => flow.current, openPort() {
        const demo = openPort();
        return {
          ...demo,
          onMessage: { addListener(fn) {
            flow.reply = fn;
            demo.onMessage.addListener(reply => fn({ ...reply, model: 'example', remaining: { standard: 8 } }));
          } },
          postMessage(message) {
            flow.calls.push(message.op);
            if (message.op !== 'confirm') demo.postMessage(message);
          },
          disconnect() { demo.disconnect(); flow.disconnected = true; },
        };
      } });
    });
    const host = page.locator('#port-fixture');
    assert.match(await host.locator('.fund-intro').innerText(), /GMTrade.*(?:直近|rolling)/);
    const invalid = await page.evaluate(() => PerpAtlasFundamentals.errorText('invalid_explanation'));
    assert.match(invalid, /判断保留|Withheld/);
    assert.match(invalid, /1回|1 standard use/);
    await host.locator('.fund-search').click();
    assert.equal(await host.locator('a').first().getAttribute('rel'), 'noopener noreferrer');
    await host.locator('.fund-preview').click();
    assert.match(await host.innerText(), /30/);
    await host.locator('.fund-submit').click();
    await page.evaluate(() => { flow.current = false; flow.reply({ op: 'verify', challenge: 'example' }); });
    assert.deepEqual(await page.evaluate(() => flow.calls), ['search', 'preview', 'confirm']);
    assert.ok(await page.evaluate(() => flow.disconnected));
    assert.equal(await host.locator('article').count(), 0);
    await checkRetainedPosition(page);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const locale of ['ja-JP', 'en-US']) await exercise(browser, locale);
    console.log('PASS offline fundamentals · JA/EN · 5 venues × 3 assets · evidence, consent and invalidation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
