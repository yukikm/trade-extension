// Installed MV3 extension in a disposable, offline profile. No wallet or AI calls.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const bar = 300_000;
function journal() {
  const start = Math.floor(Date.now() / bar) * bar - 30 * bar;
  const fill = { type: 'fill', venue: 'bulk', symbol: 'SOL-USD', account: 'fixture', quantity: 1, fee: '0.5' };
  // Eight wins of $3 and four losses of $3 after costs, plus an unrelated short.
  const events = Array.from({ length: 13 }, (_, i) => [
    { ...fill, id: 'open-' + i, time: start + 2 * i * bar, side: i === 12 ? 'sell' : 'buy', price: 100 },
    { ...fill, id: 'exit-' + i, time: start + (2 * i + 1) * bar, side: i === 12 ? 'buy' : 'sell', price: i < 8 ? 104 : 98 },
  ]).flat();
  return { version: 1, startsFlat: true, events };
}

(async () => {
  const context = await launchInstalled('ja-JP', [], { offline: true });
  const { explanationOrigin } = await import('../extension/explanation-endpoint.js');
  const {ZEC:spec} = (await import('../extension/spot-series.js')).knownSpotSeries;
  const unexpected = [];
  let sparse = false;
  try {
    context.setDefaultTimeout(7000);
    await context.route(/^https?:/, route => {
      const request = route.request();
      const url = new URL(request.url());
      if (request.method() !== 'GET' || url.origin === explanationOrigin) {
        unexpected.push(url.href);
        return route.abort();
      }
      if (url.href === venue.replace('SOL','ZEC')) return route.fulfill({ contentType:'text/html', body:'<h1>ZEC-USD</h1>' });
      if (url.href === venue) return route.fulfill({ contentType: 'text/html', body: '<h1>SOL-USD</h1>' });
      const spot = url.hostname === 'api.geckoterminal.com';
      if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
        return route.abort();
      const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
        : Number(url.searchParams.get('endTime')) + 1;
      const rows = Array.from({ length: 48 }, (_, i) => [(end - (48 - i) * bar) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
      if (sparse) {
        // The hourly test has enough price bars, but no valid volume
        // baseline can be established for a similar-market replay.
        const values = Array.from({length:864}, (_,i) => [(end - (864 - i) * bar) / (spot ? 1000 : 1),
          100, 101, 99, 101, spot ? 0 : 10]);
        const meta = {base:{address:spec.token,coingecko_coin_id:spec.coin},
          quote:{address:spec.counter,coingecko_coin_id:spec.counterCoin}};
        return route.fulfill({json:spot ? {meta,data:{attributes:{ohlcv_list:values}}} : values});
      }
      return route.fulfill({ json: spot ? { data: { attributes: { ohlcv_list: rows } } } : rows });
    });
    const { manifest, worker } = await workerInfo(context, 'ja');
    const page = await context.newPage();
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor();
    await replaceJournal(page, journal());
    await worker.evaluate(origin => chrome.storage.session.set({
      'perp-atlas/explanation-session': { origin, token: 'a'.repeat(43), expiresAt: Date.now() + 60000 },
    }), explanationOrigin);
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await panel.observation())?.ready);
    const stats = () => panel.read(root => [...root.querySelectorAll('#order-history-preview .private-amount')]
      .map(node => node.getAttribute('aria-label')));
    assert.deepEqual(await stats(), ['12件', '66.7%', '+$1.00']);
    assert.doesNotMatch(await panel.read(root => root.getElementById('order-history-preview').textContent), /fixture|66\.7|1\.00/);
    // Stops are triggered by the low of every candle, then filled at
    // the next open. All net losses, independent of the 12 real closes.
    assert.deepEqual(await panel.read(root => ['signal-mode','exit-mode','replay-rate','replay-count','replay-mean']
      .map(id => root.getElementById(id).value ?? root.getElementById(id).textContent)),
      ['similar','bracket','0.0%','33件中 0勝 33敗 · 同じ元本で試算','-$0.22']);
    assert.match(await panel.read(root => root.getElementById('ten-summary').innerText), /10回中4回/);
    await panel.read(root => { root.getElementById('ten-plan').open = true; root.getElementById('ten-targets').focus(); });
    await page.keyboard.press('Home');
    assert.match(await panel.read(root => root.getElementById('ten-total').textContent), /^-\$/);
    await page.keyboard.press('End');
    assert.match(await panel.read(root => root.getElementById('ten-total').textContent), /^\+\$/);
    await panel.read(root => { root.getElementById('ten-plan').open = false; });
    // Reproduce Chrome loading about:srcdoc on insertion despite the correct
    // extension src. Exercise both one-use handoffs with the actual MV3 worker.
    await panel.read(root => {
      const observer = new MutationObserver(() => {
        const frame = root.querySelector('#panel-detail iframe');
        if (!frame || frame.hasAttribute('data-empty-at-insert')) return;
        frame.setAttribute('data-empty-at-insert','');
        frame.setAttribute('srcdoc','');
      });
      observer.observe(root, { childList:true, subtree:true });
    });
    const recovered = () => panel.read(root =>
      !!root.querySelector('#panel-detail iframe[data-empty-at-insert]:not([srcdoc])'));
    const matches = await panel.openDetail('#order-history', '#save:enabled');
    assert.ok(await recovered(), 'trade details recovered from an empty srcdoc');
    await matches.locator('#similar-outcomes[open]').waitFor();
    assert.ok(await matches.locator('#similar-heading').evaluate(n => n === document.activeElement));
    assert.match(await matches.locator('#similar-trades').innerText(), /\$3\.00/);
    await panel.closeDetail(matches);
    await pauseUntil(async () => (await panel.observation())?.ready);
    const frame = await panel.openDetail('#order-ai', '#save:enabled');
    assert.ok(await recovered(), 'AI comparison recovered from an empty srcdoc');
    const question = frame.locator('#explain-history .ai-question');
    await question.waitFor();
    assert.ok(await question.evaluate(node => node === document.activeElement));
    assert.equal(await question.getAttribute('aria-expanded'), 'true');
    const preview = frame.locator('#explain-history .ai-body');
    await preview.getByRole('button', { name: '利用枠を照会する' }).waitFor();
    assert.match(await preview.innerText(), /12件.*\+\$1\.00/);
    const outgoing = await preview.locator('pre').textContent();
    assert.equal(JSON.parse(outgoing).task, 'history_compare');
    assert.doesNotMatch(outgoing, /fixture|SOL|1\.00/);
    await panel.closeDetail(frame);
    await panel.select('side', 'short');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(await stats(), ['1件', '100.0%', '+$1.00']);
    assert.match(await panel.read(root => root.getElementById('order-ai').textContent), /数量別/,
      'one personal match cannot enable a personal AI comparison');
    // If the ledger changes between the estimate and the explanation, even
    // one remaining account may belong to someone else. Require selection.
    const other = await context.newPage();
    await other.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await other.locator('#save:enabled').waitFor();
    const next = journal();
    next.events = next.events.map(event => ({ ...event, account: 'another-account' }));
    await replaceJournal(other, next);
    await other.close();
    await page.bringToFront();
    const changed = await panel.openDetail('#order-ai', '#save:enabled');
    const selector = changed.locator('#similar-account');
    await selector.waitFor();
    assert.equal(await selector.inputValue(), '');
    assert.ok(await selector.evaluate(node => document.activeElement === node));
    assert.equal(await changed.locator('#explain-history .ai-question').count(), 0);
    await panel.closeDetail(changed);
    sparse = true;
    await page.goto(venue.replace('SOL','ZEC'));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const zec = await panelDriver(page);
    await zec.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.ok(await zec.read(root => root.getElementById('hourly-test').checkVisibility() &&
      root.getElementById('replay-rule').textContent.includes('出来高') &&
      !root.getElementById('order-ai').checkVisibility() && root.getElementById('replay-stats').hidden));
    const before = await zec.observation();
    await zec.click('#hourly-test');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.deepEqual(await zec.observation(), before);
    assert.ok(await zec.read(root => root.getElementById('signal-mode').value === 'hourly' &&
      root.getElementById('replay-rule').textContent.includes('毎時00分') &&
      root.getElementById('replay-count').textContent.includes('/72件を検証') &&
      root.getElementById('replay-stats').checkVisibility() && root.getElementById('order-ai').checkVisibility()));
    const size = await zec.openDetail('#order-ai','#save:enabled');
    assert.equal(await size.locator('#signalMode').inputValue(),'hourly');
    assert.equal(await size.locator('#exitMode').inputValue(),'bracket');
    await size.locator('#explain-size .ai-body').getByRole('button',{name:'利用枠を照会する'}).waitFor();
    assert.equal(JSON.parse(await size.locator('#explain-size .ai-body pre').textContent()).task, 'size_compare');
    await zec.closeDetail(size);
    await zec.click('#hourly-test');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.ok(await zec.read(root => root.getElementById('signal-mode').value === 'similar' &&
      !root.getElementById('order-ai').checkVisibility() && root.getElementById('replay-stats').hidden));
    assert.deepEqual(unexpected, []);
    console.log('PASS sparse-market hourly fallback and AI preview, ten-trade scenario, 33 simulated outcomes, private match details, AI preview, side change and account replacement');
  } finally { await context.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
