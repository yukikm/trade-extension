// A synthetic BULK tab with real order binding, projection and rule evaluation.
// All browser traffic is intercepted. No wallet, exchange, or account API is used.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, panelDriver, pauseUntil, launchInstalled, workerInfo } = require('./extension-browser.cjs');

const account = '11111111111111111111111111111111';
const venue = 'https://app.bulk.trade/trade/SOL-USD';

async function checkDisclosure(panel, language) {
  const text = await pauseUntil(() => panel.read(root => {
    const rules = root.getElementById('bulk-daily-only').closest('details');
    return rules.open && [...rules.querySelectorAll('p')].filter(p => p.checkVisibility())
      .map(p => p.textContent).join('\n');
  }), 5000, 'visible BULK safeguard settings');
  const required = language === 'ja'
    ? ['観察のみで、注文は止まりません', '5社とも注文操作を自動記録しません', '取引所の公開APIにアドレスを送信',
      '鮮度期限を実測・設定した経路', '口座・操作時刻・数量', '照合できた試算をこの端末に保存',
      '注文種別と連携した指値', '注文IDと成立状況', '履歴の取込時に照合']
    : ['observation only. Orders go through', 'does not automatically record order clicks', 'sends your address',
      'measured and configured freshness limit', 'account, time, size', 'matching estimate on this device',
      'order type and any linked limit price', 'order ID and execution details', 'matching on import'];
  for (const item of required) assert.ok(text.includes(item), 'Missing visible BULK disclosure: ' + item);
}

async function fixture(page) {
  await page.route('**/*', route => {
    const url = new URL(route.request().url());
    if (url.href === venue) return route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `<main id="orderForm" style="margin:100px 0 0 50vw">
        <label>Order size in SOL <input type="number" id="size" value="2"></label>
        <label>Limit price in USD <input type="text" id="price" value="99.25"></label>
        <button id="buy">Buy / Long</button><button id="sell">Sell / Short</button>
      </main>`,
    });
    if (url.origin !== new URL(venue).origin || !/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
    return route.fulfill({ path: path.join(extension, url.pathname.slice(1)) });
  });
  await page.clock.install({ time: new Date('2026-12-07T12:02:00Z') });
  await page.goto(venue);
  await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
  await page.evaluate(async account => {
    const { createLiveService } = await import('/live-worker.js');
    const { demoMarket } = await import('/market.js');
    const { createGuardService } = await import('/guard-evidence.js');
    const state = window.fixture = { calls: [], orders: [], saved: [], mode: 'verified' };
    const live = createLiveService({
      fetcher: async () => Response.json({ symbol: 'SOL-USD', lastPrice: '100', timestamp: Date.now() * 1e6 }),
      savePlan: async plan => { state.saved.push(plan); },
      load: async () => {
        const data = demoMarket();
        const until = Math.floor(Date.now() / 300000) * 300000;
        const past = bar => bar.time < until && bar.time >= until - 3 * 86400000;
        return { ...data, until, spot: data.spot.filter(past), perp: data.perp.filter(past) };
      },
    });
    // Only the synthetic source in this page has a measured freshness budget.
    const source = () => ({sourceAt:Date.now(),sequence:String(Date.now()),verified:true});
    const guard = createGuardService({
      freshnessPolicies:{bulk:{route:'fixture',calibration:'loopback-bulk-daily',ttlMs:30_000}},
      readPosition: async () => ({position:'2',stateSource:source()}),
      readHistory: async () => {
        const now = Date.now();
        if (state.mode === 'unknown')
          return { historySource:source(), dailyComplete: false, dailyReason: '取得範囲が不完全です。', cashflows: [] };
        const cashflows = [{ time: now - 2000, amount: '-127.450000000000000001' }];
        if (state.mode === 'recovered') cashflows.push({ time: now - 1000, amount: '100' });
        if (state.mode === 'delayed') await new Promise(resolve => { state.release = resolve; });
        return { dailyComplete: true, cashflows, historySource:source() };
      },
    });
    const channel = crypto.randomUUID();
    const wallet = 'perp-atlas-bulk-wallet-' + channel;
    window.addEventListener(wallet, event => {
      event.preventDefault();
      if (event.detail) window.dispatchEvent(new CustomEvent(wallet + '-type', { detail: 'limit' }));
    });
    for (const id of ['buy', 'sell']) {
      document.getElementById(id).onclick = () => state.orders.push(id);
    }
    const listeners = new Set();
    state.storageChange = (...args) => { for (const fn of listeners) fn(...args); };
    chrome.storage = { onChanged: { addListener: fn => listeners.add(fn), removeListener: fn => listeners.delete(fn) } };
    chrome.runtime = {connect:window.fixtureGuardConnect,
      sendMessage: async msg => {
        if (msg.type === 'read-venue') return { available: true, context: { venue: 'bulk', symbol: 'SOL' } };
        if (msg.type === 'live-market') return live.refresh('bulk', 'tab');
        if (msg.type === 'live-estimate') return live.estimate('bulk', 'tab', msg.draft);
        if (msg.type === 'live-save') return live.save('tab', msg.id);
        if (msg.type === 'live-guard-settings' && msg.operation === 'read') return { ok: true, record: null };
        if (msg.type === 'live-guard-invalidate') {
          guard.invalidate('bulk', msg);
          return { ok: true };
        }
        if (msg.type === 'live-entry-prepare') {
          live.prepareConfirmation('bulk','tab',msg.action);
          return {ok:true};
        }
        if (msg.type === 'live-entry-save') {
          const action = {...msg.action,documentId:'fixture-document'};
          return live.capture('bulk','tab',action,undefined,live.confirmationDraft('tab',action));
        }
        if (msg.type !== 'live-guard' || msg.account !== account) throw Error('Unexpected request ' + msg.type);
        state.calls.push(msg);
        return { ...await guard('bulk', msg), ruleRevision: msg.ruleRevision, identityChannel: channel };
      },
    };
    await import('/history-market.js');
    await import('/live-binding.js');
    await import('/bulk-guard-form.js');
    await import('/guard-settings-ui.js');
    await import('/live-guard-ui.js');
    await import('/panel-layout.js');
    await import('/content.js');
  }, account);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.setUnit('SOL');
  await panel.select('side', 'long');
  await panel.click('#pick-size');
  await page.locator('#size').click();
  await pauseUntil(async () => (await panel.observation())?.ready, 5000, 'initial estimate');
  return panel;
}

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(5000);
    const panel = await fixture(page);
    function field(label, value) {
      return panel.read((root, label, value) => {
        const input = [...root.querySelectorAll('label')].find(l => l.textContent === label)?.querySelector('input');
        if (!input?.checkVisibility()) throw Error('Field unavailable: ' + label);
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }, label, value);
    }
    const values = () => panel.read(root => {
      const value = id => root.querySelector('#' + id + ' .private-amount')?.getAttribute('aria-label') ?? null;
      return {
        net: value('bulk-daily-status'), baseline: value('daily-status'),
        status: root.getElementById('bulk-daily-status').textContent,
        projection: root.getElementById('daily-status').textContent,
        totals: ['d1', 'd2'].map(value),
        tails: ['l1', 'l2'].map(id => root.getElementById(id).textContent),
      };
    });
    const waitForNet = amount => pauseUntil(async () => {
      const result = await values();
      return result.net === amount && result.baseline === amount && result;
    }, 5000, 'BULK net and projection ' + amount);
    const mode = value => page.evaluate(value => { fixture.mode = value; }, value);
    const orders = () => page.evaluate(() => fixture.orders);
    const address = '取引口座の公開アドレス';

    await panel.read(root => { root.getElementById('daily').open = true; });
    await panel.click('#bulk-daily-settings');
    assert.ok(await panel.read(root => {
      const notice = root.getElementById('bulk-daily-only').previousElementSibling;
      return notice.checkVisibility() && notice.textContent.includes('前日以前');
    }), 'disclose earlier history before tracking starts');
    await checkDisclosure(panel, 'ja');
    await field(address, account);
    assert.equal(await page.evaluate(() => fixture.calls.length), 0, 'requires explicit consent');
    await panel.click('#bulk-daily-only');
    const result = await waitForNet('-$127.45');
    assert.match(result.status, /Asia\/Tokyo/);
    assert.match(result.projection, /BULK/);
    assert.doesNotMatch(result.projection, /自己申告/);
    assert.equal(await page.evaluate(() => fixture.calls[0].dailyOnly), true);
    // Tracking alone is not consent for recording. Keep the disclosure
    // visible before enabling a rule, including on the calibrated fixture.
    await checkDisclosure(panel, 'ja');
    await panel.click('このタブで有効にする');
    await page.clock.fastForward(2000);
    await checkDisclosure(panel, 'ja');
    assert.ok(await panel.read(root => root.textContent.includes('使用する損失条件を入力してください。')));
    await field('日次損失上限（USD）', '100');
    assert.ok(await panel.read(root => !root.textContent.includes('使用する損失条件を入力してください。')));
    assert.equal(await page.evaluate(() => fixture.calls.length), 1);
    assert.deepEqual(result.totals,['—','—']);
    assert.match(result.projection,/独立評価/);
    assert.equal(await page.evaluate(() => window.find('127.45', false, false, true)), false);
    await panel.click('#save');
    await page.waitForFunction(() => fixture.saved.length === 1);
    const saved = await page.evaluate(() => fixture.saved[0].dailyProjection);
    assert.equal(saved.source, 'bulk');
    assert.equal(saved.baseline, -127.45);
    assert.equal(saved.baselineExact, '-127.450000000000000001');
    assert.equal(saved.timeZone, 'Asia/Tokyo');
    assert.equal(saved.validUntil - saved.enteredAt, 30000);

    // A refresh stalled beyond the history expiry must not keep the old net.
    await mode('delayed');
    await page.clock.fastForward(31000);
    await page.waitForFunction(() => !!fixture.release);
    assert.deepEqual((await waitForNet(null)).totals, [null, null]);
    await field(address, '11111111111111111111111111111112');
    await page.evaluate(() => fixture.release());
    await page.clock.fastForward(1000);
    assert.equal((await values()).net, null, 'a late reply for the previous account must be ignored');

    // Let the first account's worker-side history cache age out.
    await page.clock.fastForward(30000);
    await field(address, account);
    await field('日次損失上限（USD）', '100');
    await mode('recovered');
    await panel.click('このタブで有効にする');
    await waitForNet('-$27.45');
    await page.locator('#buy').click();
    assert.deepEqual(await orders(), [], 'an earlier breach must still pause an increase after recovery');
    await page.locator('#sell').click();
    assert.deepEqual(await orders(), ['sell'], 'closing the position must always pass');
    await waitForNet(null);

    await mode('unknown');
    await page.clock.fastForward(5000);
    await pauseUntil(async () => (await values()).status.includes('取得範囲が不完全'), 5000, 'coverage reason');
    await waitForNet(null);
    // A verified buy may differ from the preview. Preserve the bound limit
    // independently of the estimate, including a last-moment field edit.
    await panel.select('side', 'short');
    await panel.select('source', 'field');
    await panel.click('#pick-price');
    await page.locator('#price').click();
    await page.locator('#price').evaluate(input => { input.value = '98.75'; });
    const beforeBuy = await page.evaluate(() => fixture.saved.length);
    await page.locator('#buy').click();
    assert.deepEqual(await orders(), ['sell', 'buy'], 'incomplete history must allow the order');
    await page.waitForFunction(n => fixture.saved.length === n + 1 && fixture.saved.at(-1)?.side === 'long', beforeBuy);
    const click = await page.evaluate(() => fixture.saved.at(-1));
    assert.equal(click.status, 'no-estimate');
    assert.equal(click.capture.orderType, 'limit');
    assert.equal(click.capture.limitPrice, '98.75');
    await panel.select('side', 'long');
    await panel.select('source', 'market');
    await mode('verified');
    await page.clock.fastForward(5000);
    await waitForNet('-$127.45');
    await panel.click('解除');
    await waitForNet(null);
    // The old limit is still in the form. Neither that draft nor an update
    // from another tab can turn tracking alone into permission to pause.
    await panel.click('#bulk-daily-only');
    await waitForNet('-$127.45');
    await page.evaluate(account => {
      const key = 'perp-atlas/guard-settings/' + JSON.stringify(['bulk', account, 0, 0]);
      const config = { account, dailyLimit: '100', lossThreshold: '', cooldownMs: 0,
        timeZone: 'Asia/Tokyo', pdaIndex: 0, subaccount: 0 };
      fixture.storageChange({ [key]: { newValue: { venue: 'bulk', config, revision: 'other-tab', version: 2 } } }, 'local');
    }, account);
    const planCount = await page.evaluate(() => fixture.saved.length);
    await page.locator('#buy').click();
    assert.deepEqual(await orders(), ['sell', 'buy', 'buy']);
    assert.equal(await page.evaluate(() => fixture.saved.length), planCount);
    assert.equal(await page.evaluate(() => fixture.calls.at(-1).dailyOnly), true);
    await waitForNet(null);

    // Deletion stops all lookups for this account, including tracking-only
    // tabs. A reply already in flight must not restore the deleted scope.
    await page.evaluate(() => { fixture.mode = 'delayed'; fixture.release = null; });
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => !!fixture.release);
    const reads = await page.evaluate(account => {
      const key = 'perp-atlas/guard-settings/' + JSON.stringify(['bulk', account, 0, 0]);
      fixture.storageChange({ [key]: { oldValue: { revision: 'other-tab' } } }, 'local');
      fixture.release();
      fixture.mode = 'verified';
      return fixture.calls.length;
    }, account);
    await page.clock.fastForward(31000);
    assert.equal(await page.evaluate(() => fixture.calls.length), reads);
    assert.ok(await panel.read(root => root.getElementById('bulk-daily-only').checkVisibility() &&
      root.textContent.includes('照会を終了しました')));
    assert.equal((await values()).net, null);

    // The next local day can begin before the position observation expires.
    // No entry from the previous day may keep pausing an order past midnight.
    const midnight = Date.parse('2026-12-08T00:00:00+09:00');
    await page.clock.fastForward(midnight - 2500 - await page.evaluate(() => Date.now()));
    await panel.click('このタブで有効にする');
    const beforeMidnight = await waitForNet('-$127.45');
    assert.deepEqual(beforeMidnight.totals, ['—', '—'], 'a 15-minute projection would cross midnight');
    await page.locator('#buy').click();
    assert.equal((await orders()).length, 3);
    await mode('delayed');
    await page.clock.fastForward(2600);
    await waitForNet(null);
    await page.locator('#buy').click();
    assert.equal((await orders()).length, 4, 'the daily limit ends at midnight in the configured zone');
    assert.deepEqual(errors, []);
    console.log('PASS BULK daily P&L, projections, expiry, account changes, daily limit, close and midnight reset.');
  } finally {
    await browser.close();
  }
}

// Exercise the packaged worker and English UI together, mocking only HTTP.
// Choose a zone safely away from midnight regardless of when this runs.
async function installed() {
  const context = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const calls = [], at = Date.now() - 10000;
    const hour = new Date(at).getUTCHours();
    const zone = hour < 6 || hour >= 18 ? 'Asia/Tokyo' : 'UTC';
    const fill = (slot, price, fee) => ({slot, sequence:1, symbol:'SOL-USD', iso:false, taker:account, reasonCode:0,
      timestamp:String(BigInt(at + slot) * 1000000n), isBuy:slot === 1, amount:1, price, fee});
    const fills = [fill(1, 120, -0.1), fill(2, 100, -0.2)];
    const positions = [{owner:account, symbol:'SOL-USD', iso:false, openTime:fills[0].timestamp,
      closeTime:fills[1].timestamp, closeSlot:2, sequence:1, quantity:1, totalVolume:2,
      avgOpenPrice:120, avgClosePrice:100, realizedPnl:-20, fees:-0.3, funding:0, closeReason:'normal'}];
    let delaySnapshot = false, releaseSnapshot;
    await context.route(/^https?:/, async route => {
      const req = route.request(), url = new URL(req.url());
      if (req.url() === venue) return route.fulfill({contentType:'text/html', body:'<main id="orderForm">BULK</main>'});
      if (url.host !== 'mainnet-api1.bulk.trade') return route.abort();
      if (url.pathname === '/api/v1/exchangeInfo')
        return route.fulfill({json:[{symbol:'SOL-USD', sizeDecimals:3, sizeIncrement:0.001}]});
      if (url.pathname !== '/api/v1/account') return route.abort();
      const {user,type} = req.postDataJSON();
      assert.equal(user,account);
      calls.push(type);
      if (type === 'fullAccount') {
        const current = [];
        if (delaySnapshot) {
          delaySnapshot = false;
          await new Promise(resolve => { releaseSnapshot = resolve; });
          current.push({symbol:'BTC-USD', price:100, size:1});
        }
        return route.fulfill({json:[{fullAccount:{owner:account,kind:'MasterEOA',positions:current,openOrders:[]}}]});
      }
      const data = {fills, positions, fundingHistory:[]}[type];
      assert.ok(data);
      return route.fulfill({json:{data,page:{coverage:'complete',startSlot:0,endSlot:3,asOfSlot:3,hasMore:false,nextCursor:null}}});
    });
    await workerInfo(context, 'en');
    async function openPanel() {
      const page = await context.newPage();
      await page.goto(venue);
      await page.locator('aside[aria-label="Perp Atlas"]').waitFor({timeout:8000});
      const panel = await panelDriver(page);
      await panel.read(root => { root.getElementById('daily').open = true; });
      await panel.click('#bulk-daily-settings');
      await panel.read((root, account, zone) => {
        const set = (text, value) => {
          const field = [...root.querySelectorAll('label')].find(l => l.textContent === text).querySelector('input');
          field.value = value;
          field.dispatchEvent(new Event('input', {bubbles:true}));
        };
        set('Public trading account address', account);
        set('Time zone for daily limits', zone);
        set('Daily loss limit (USD)', '20');
      }, account, zone);
      return panel;
    }
    async function track(panel) {
      await panel.click('Track daily P&L only');
      await pauseUntil(() => panel.read(root =>
        root.querySelector('#bulk-daily-status .private-amount')?.getAttribute('aria-label') === '-$20.30' &&
        root.textContent.includes('Tracking only')), 8000, 'installed automatic P&L');
    }
    const panel = await openPanel();
    assert.deepEqual(calls, []);
    await checkDisclosure(panel, 'en');
    await track(panel);
    await checkDisclosure(panel, 'en');
    assert.equal(calls.filter(t=>t==='fills').length, 1);
    assert.equal(calls.filter(t=>t==='fullAccount').length, 2);
    await panel.click('Enable in this tab');
    await pauseUntil(() => panel.read(root => root.textContent.includes('This route has no measured freshness limit.') &&
      root.textContent.includes('Orders can proceed.') && !root.textContent.includes('Pause triggered')),
      8000, 'daily limit with unverified native identity');
    // Tracking reads posted cash flows. The default safeguard has a separate
    // accounting basis, so it must read and cache its own ledger once.
    assert.equal(calls.filter(t=>t==='fills').length, 2);

    // The poller can switch to tracking before its position request finishes.
    // Both tracking tabs must discard the shared total immediately, even though
    // neither will poll positions itself and the original response is obsolete.
    await panel.click('Disable');
    await track(panel);
    const peer = await openPanel();
    delaySnapshot = true;
    await peer.click('Enable in this tab');
    await pauseUntil(() => releaseSnapshot, 5000, 'pending BULK snapshot');
    await peer.click('Disable');
    await track(peer);
    releaseSnapshot();
    for (const tab of [panel, peer]) {
      await pauseUntil(() => tab.read(root => root.textContent.includes('Tracking only') &&
        !root.querySelector('#bulk-daily-status .private-amount')), 3000, 'cross-tab BULK invalidation');
    }
    assert.equal(calls.filter(t=>t==='fills').length, 2);
    console.log('PASS installed BULK daily P&L, English panel and cross-tab snapshot invalidation.');
  } finally {
    await context.close();
  }
}

main().then(installed).catch(error => { console.error(error); process.exitCode = 1; });
