// Installed extension and an offline exchange. The selected BTC trade is
// older than the default window, in another market and a non-default account.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const start = Date.UTC(2025, 5, 1);
// Opening this trade now also loads the dashboard's *current* BTC market.
// Only a verified exit comparison may request the historical UTC trading day.
const isTradeDay = href => {
  const params = new URL(href).searchParams;
  return params.get('symbol') === 'BTC-USD' && params.get('startTime') === String(start);
};
const exchange = 'https://app.bulk.trade/trade/SOL-USD';
const pageBody = `<!doctype html><meta charset="utf-8">
<style>body{margin:20px 10px 20px 410px;font:14px system-ui}td,th{padding:8px}</style>
<h1>SOL-USD</h1>
<table aria-label="Trade History"><thead><tr><th>Market</th><th>Side</th><th>Quantity</th>
<th>Entry price</th><th>Exit price</th><th>Order ID</th></tr></thead>
<tbody><tr><td>BTC-USD</td><td>Long</td><td>2 BTC</td><td>100</td>
<td id="target">105</td><td>native-exit-0</td></tr></tbody></table>`;

function ledger(account = 'target-wallet') {
  const events = [];
  for (let i = -1; i <= 105; i++) {
    const time = start + i * 60_000;
    const leg = { type:'fill', venue:'bulk', fee:'0.10', quantity:'2',
      account:i < 0 ? 'default-wallet' : account, subaccount:'alpha', symbol:i < 0 ? 'SOL-USD' : 'BTC-USD' };
    events.push({ ...leg, id:'entry-' + i, time, side:'buy', price:'100' },
      { ...leg, id:'exit-' + i, orderId:'native-exit-' + i, time:time + 10_000, side:'sell', price:'105' });
  }
  return { version:1, startsFlat:true, events };
}

async function check(locale) {
  const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND']);
  const errors = [], requests = [];
  const resume = Promise.withResolvers();
  try {
    browser.setDefaultTimeout(8000);
    browser.on('weberror', event => errors.push(event.error().message));
    await browser.route(/^https?:/, async route => {
      const url = route.request().url();
      if (url === exchange) return route.fulfill({ contentType:'text/html', body:pageBody });
      requests.push(url);
      if (isTradeDay(url)) {
        await resume.promise;
        return route.fulfill({ json:[3, 6, 12].map(i => [start + i * 300_000, 102, 105, 100, 101, 4]) });
      }
      return route.abort();
    });
    const { manifest } = await workerInfo(browser, locale);
    const base = 'chrome-extension://' + manifest.id + '/dashboard.html';
    const store = await browser.newPage();
    await store.goto(base + '?mode=demo');
    await store.locator('#save:enabled').waitFor();
    const write = data => store.evaluate(async file => {
      const { writeReviewHistory } = await import('./click-history.js');
      const { parseHistory } = await import('./review.js');
      // Match the normalized JSON import before publishing the click index.
      const events = file.events.map(row => ({ ...row, importSource:'file' }));
      await writeReviewHistory(parseHistory({ ...file, events }, { stored:true }));
    }, data);
    await write(ledger());
    const page = await browser.newPage();
    await page.goto(exchange);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    const open = locale.startsWith('ja') ? 'この建玉の詳細' : 'Position details';
    const select = async () => {
      await page.locator('#target').click();
      await pauseUntil(() => panel.read(root => root.querySelector('#imported-metrics .open-position-review')?.textContent),
        5000, 'matched imported trade');
    };
    const expired = async tab => {
      await tab.locator('.review-status').filter({ hasText:/trade link expired|リンクが期限切れ/ }).waitFor();
      assert.equal(await tab.locator('.review-detail').count(), 0);
      assert.equal(await tab.locator('.review-tools select').first().inputValue(), '', 'no fallback account');
      assert.equal(new URL(tab.url()).searchParams.has('review'), false);
    };

    await select();
    const review = await panel.openDetail(open);
    const details = review.locator('.review-detail');
    await details.waitFor();
    await details.locator('.fund-host[open] .fund-brief').waitFor();
    const url = new URL(review.url());
    assert.equal(url.hash, '#journal');
    assert.deepEqual(Object.fromEntries(url.searchParams), { venue:'bulk', symbol:'BTC', openedTrade:'1' });
    assert.equal(await review.locator('#mode').inputValue(), 'live');
    const content = await details.innerText();
    for (const expected of ['BTC-USD', 'target-wallet / alpha', 'entry-0', 'native-exit-0', '+$9.80'])
      assert.ok(content.includes(expected), expected);
    assert.equal(await review.locator('.review-tools select').nth(1).inputValue(), 'all');
    assert.equal(await review.locator('.review-tools select').nth(2).inputValue(), 'BTC-USD');
    assert.equal(await review.evaluate(async () => Object.keys(await chrome.storage.session.get(null))
      .some(k => k.startsWith('perp-atlas/review-view/'))), false);
    // Simulate a saved-plan update in another tab. The second read waits
    // behind the focus handler's pending IndexedDB read.
    await store.evaluate(async () => (await import('./storage.js')).addPlan({
      id:'unrelated', venue:'pacifica', mode:'demo',
    }));
    assert.equal(await review.evaluate(async () => {
      const { allPlans } = await import('./storage.js');
      window.dispatchEvent(new Event('focus'));
      await allPlans();
      return document.activeElement === document.querySelector('.review-detail');
    }), true, 'async refresh retains focus on linked details');
    // A market refresh is independent of the one-use link. It must not
    // silently select the first account, even after a failed link lookup.
    await review.locator('.panel-settings > summary').click();
    for (const trigger of ['#reload', '[data-page="journal"]']) {
      await review.locator(trigger).click();
      assert.equal(await details.count(), 1);
      assert.ok((await details.innerText()).includes('native-exit-0'));
      assert.equal(await review.locator('.review-tools select').first().inputValue(),
        JSON.stringify(['bulk', 'target-wallet', 'alpha', 'file']));
    }
    await panel.closeDetail(review);
    // A copied, already-consumed route must remain expired in the standalone viewer.
    const replay = await browser.newPage();
    await replay.goto(base + url.search + url.hash);
    await expired(replay);
    await replay.locator('#reload').click();
    await expired(replay);
    await replay.close();

    // Reuse every fill, order ID, price and timestamp under a different wallet.
    // Neither details nor the public candle request may accept the stale key.
    await page.bringToFront();
    await select();
    await write(ledger('replacement-wallet'));
    const tabs = browser.pages().length;
    await panel.click(open);
    await pauseUntil(() => panel.read(root => /Could not verify|取込履歴を確認できません/.test(root.getElementById('insight').innerText)));
    assert.equal(browser.pages().length, tabs);
    await panel.click('#compare-exits');
    await pauseUntil(() => panel.read(root => /No verified match|照合できる取引がありません/.test(root.getElementById('insight').innerText)));
    assert.ok(!requests.some(isTradeDay));

    // Simulate a revision between worker verification and journal load.
    const delayed = await store.evaluate(async () => {
      const { clickHistory, clickReviewTarget } = await import('./click-history.js');
      const evidence = { idKind:'order', id:'native-exit-0' };
      const { matchKey } = await clickHistory('bulk', 'BTC', evidence);
      const target = await clickReviewTarget('bulk', { symbol:'BTC', evidence, matchKey });
      if (!target) throw Error('missing verified position');
      const token = crypto.randomUUID();
      await chrome.storage.session.set({ ['perp-atlas/review-view/' + token]:{ ...target, until:Date.now() + 60_000 } });
      return token;
    });
    await write(ledger());
    const changed = await browser.newPage();
    await changed.goto(base + '?venue=bulk&symbol=BTC&review=' + delayed + '#journal');
    await expired(changed);
    await changed.close();

    // Even a successful public candle response cannot revive a deleted trade.
    await page.bringToFront();
    await select();
    await panel.click('#compare-exits');
    await pauseUntil(() => requests.some(isTradeDay), 6000, 'public exit request');
    await write({ version:1, startsFlat:true, events:[] });
    resume.resolve();
    await pauseUntil(() => panel.read(root => /No verified match|照合できる取引がありません/.test(root.getElementById('insight').innerText)));
    assert.equal(await panel.read(root => root.querySelectorAll('#insight .results tbody tr').length), 0);
    assert.ok(!requests.some(url => /wallet|native-exit|entry-0|review=/.test(url)));
    assert.deepEqual(errors, []);
    console.log('PASS', locale, 'native history → exact older trade, one-time link, account substitution and stale exits');
  } finally { resume.resolve(); await browser.close(); }
}

(async () => { for (const locale of ['en-US', 'ja-JP']) await check(locale); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
