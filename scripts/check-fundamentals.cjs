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

async function checkCoinGeckoView(page, locale) {
  const ja = locale.startsWith('ja');
  const coinGecko = {
    previous: { at: Date.parse('2026-09-17T10:22:10Z'), priceUsd: 0.00000031, marketCapUsd: 1234567, volume24hUsd: 0 },
    current: { at: Date.parse('2026-09-18T10:24:30Z'), priceUsd: 0.00000039, marketCapUsd: 1500000, volume24hUsd: 4567.89 },
  };
  const summary = ja ? '決済の採用は需要を支えうる。CoinGeckoの集計価格と現物プールの動きは異なる。' :
    'Payment adoption could support demand. CoinGecko prices and the spot pool moved in different directions.';
  await page.evaluate(async ({ coinGecko, summary }) => {
    const { example } = await import('./fundamentals-demo.js');
    const { canonicalHash } = await import('./fundamentals.js');
    const { context, openPort } = example('SOL', 'candle');
    for (const available of [true, false]) {
      const host = document.createElement('div');
      host.id = available ? 'market-lookup' : 'missing-lookup';
      host.style.maxWidth = '310px';
      document.body.append(host);
      PerpAtlasFundamentals.mount(host, { context, openPort() {
        const port = openPort();
        return { ...port, onMessage: { addListener(fn) {
          port.onMessage.addListener(async reply => {
            if (reply.op === 'articles') {
              if (available) reply.selection.coinGecko = coinGecko;
              else reply.selection.reason = 'coin_gecko';
            } else if (reply.op === 'preview') {
              reply.input = { ...reply.input, coinGecko };
              reply.inputHash = await canonicalHash(reply.input);
            } else if (reply.op === 'result') reply.output.synthesis = { summary, refs: ['F1'] };
            fn({ ...reply, model: 'example', remaining: { standard: 8 } });
          });
        } } };
      } });
    }
  }, { coinGecko, summary });

  const host = page.locator('#market-lookup');
  await host.locator('.fund-search').click();
  const market = host.locator('[data-evidence="M4"]');
  const evidence = await market.innerText();
  assert.match(evidence, ja ? /CoinGecko 複数市場の集計（USD）/ : /CoinGecko across markets \(USD\)/);
  assert.match(evidence, /2026-09-17 10:22:10 UTC/);
  assert.match(evidence, /2026-09-18 10:24:30 UTC/);
  assert.deepEqual(await market.locator('dd').allInnerTexts(),
    ['0.00000031', '1,234,567', '0', '0.00000039', '1,500,000', '4,567.89']);
  assert.ok(await market.evaluate(node => node.scrollWidth <= node.clientWidth));
  await host.locator('.fund-preview').click();
  assert.match(await host.innerText(), ja ? /2時点の価格・時価総額・24時間出来高/ : /two CoinGecko timestamps/);
  assert.deepEqual(JSON.parse(await host.locator('pre').innerText()).coinGecko, coinGecko);
  await host.locator('.fund-submit').click();
  const output = host.locator('.fund-analysis');
  assert.equal(await output.locator('.fund-reading').innerText(), summary);
  assert.match(await output.innerText(), ja ? /現物との照合（端末で判定）/ : /Spot comparison \(calculated locally\)/);
  const references = output.locator('.fund-reading + p .fund-ref');
  assert.deepEqual(await references.allInnerTexts(), ['[F1]', '[M1]', '[M4]']);
  await references.last().press('Enter');
  assert.ok(await market.evaluate(node => node === document.activeElement));
  await host.locator('.fund-return').press('Enter');
  assert.ok(await references.last().evaluate(node => node === document.activeElement));

  const unavailable = page.locator('#missing-lookup');
  await unavailable.locator('.fund-search').click();
  await unavailable.locator('article').first().waitFor();
  assert.match(await unavailable.innerText(), ja ? /2時点分確認できません/ : /Two verified CoinGecko observations are unavailable/);
  assert.equal(await unavailable.locator('.fund-preview, [data-evidence="M4"]').count(), 0);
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
    await page.locator('#add-asset').click();
    await page.locator('#asset-code').fill('1000pepe');
    await page.locator('#asset-code').press('Enter');
    await page.locator('#save:enabled').waitFor();
    for (const venue of ['bulk', 'pacifica', 'jupiter', 'gmtrade', 'phoenix']) {
      await page.selectOption('#venue', venue);
      for (const asset of ['SOL', 'BTC', 'ETH', '1000PEPE']) {
        const [view, price, verdict] = cases[index++ % cases.length];
        await page.selectOption('#asset', asset);
        await page.locator('#save:enabled').waitFor();
        await root.locator('.fund-host > summary').press('Enter');
        await root.locator('[value="' + view + '"]').click();
        await root.locator('.fund-search').press('Enter');
        const articles = root.locator('article');
        assert.equal(await articles.count(), view === 'open' ? 1 : 2);
        const timing = await root.locator('.fund-timing').innerText();
        assert.deepEqual(timing.match(/\d+/g), [view === 'open' || view === 'candle' ? '1' : '2',
          view === 'candle' ? '1' : '0', '0']);
        assert.equal(await root.locator('a').count(), 0);
        if (view === 'close') assert.match(await root.innerText(), /配信元の更新日時が新規後|Reported update after opening/);
        assert.match(await root.innerText(), /今回取得した記事による参考分析|Reference analysis uses articles retrieved now/);
        assert.doesNotMatch(await root.innerText(), /対象期間の収録を確認|Window covered|publisher-certified/);
        await root.locator('.fund-preview').click();
        assert.doesNotMatch(await root.innerText(), /OpenAI|通常枠1回|1 standard use/);
        const input = JSON.parse(await root.locator('pre').innerText());
        assert.equal(input.market.price, price);
        assert.equal(input.locale, locale.slice(0, 2));
        assert.equal(input.asset, asset);
        assert.equal(input.evidenceBasis, 'reported_dates');
        assert.equal(input.articles.at(-1).relation, view === 'candle' ? 'inside' : 'before');
        assert.doesNotMatch(JSON.stringify(input), /owner|url|versionHash|openedAt|articleId/);
        await root.locator('.fund-submit').press('Enter');
        const output = root.locator('.fund-analysis');
        assert.match(await output.locator('h3').innerText(), /架空例|Fictional analysis/);
        assert.match(await output.innerText(), verdict);
        const summary = await output.locator('.fund-synthesis').innerText();
        assert.match(summary, /需要が増える|demand could rise/);
        assert.ok(summary.includes(price.replace('-', '') + '%'));
        if (view === 'candle') {
          assert.match(await output.innerText(), /順序は不明|timing within/);
          assert.doesNotMatch(summary, /F2|資金移動|liquidity/);
          assert.doesNotMatch(await output.innerText(), /下落圧力|downward pressure/);
        }
        if (view === 'close') assert.match(summary, /資金移動が制限される|liquidity could deteriorate/);
        for (const ref of ['F1', 'M1']) {
          const cite = output.getByText('[' + ref + ']', { exact: true }).first();
          await cite.press('Enter');
          assert.equal(await page.evaluate(() => document.activeElement.dataset.evidence), ref);
          await root.locator('.fund-return').press('Enter');
          assert.ok(await cite.evaluate(node => node === document.activeElement));
        }
      }
    }
    await root.locator('[value="open"]').click();
    assert.equal(await root.locator('.fund-analysis').count(), 0);
    await root.locator('.fund-partial').click();
    assert.match(await root.innerText(), /判断保留|Withheld/);
    assert.equal(await root.locator('.fund-preview').count(), 0);
    await root.locator('[value="candle"]').click();
    await root.locator('.fund-pending').press('Enter');
    await root.locator('.fund-preview').press('Enter');
    const pending = JSON.parse(await root.locator('pre').innerText());
    assert.equal(pending.articles.length, 1);
    assert.equal(pending.articles[0].relation, 'before');
    await root.locator('.fund-submit').press('Enter');
    const held = root.locator('.fund-analysis');
    assert.match(await held.locator('h3').innerText(), /判断保留|Withheld/);
    assert.match(await held.innerText(), /規制 · 申請 · 未確認|Regulation · Filed · Unconfirmed/);
    assert.doesNotMatch(await held.innerText(), /上昇圧力|下落圧力|upward pressure|downward pressure/);
    await held.locator('summary').press('Enter');
    assert.equal(await held.locator('[lang=en]').innerText(),
      pending.articles[0].headline + ' — ' + pending.articles[0].summary);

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
    await checkCoinGeckoView(page, locale);
    await checkRetainedPosition(page);
    assert.deepEqual(errors, []);
  } finally { await page.close(); }
}
(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const locale of ['ja-JP', 'en-US']) await exercise(browser, locale);
    console.log('PASS offline fundamentals · JA/EN · 5 venues × 4 assets · evidence, consent and invalidation');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
