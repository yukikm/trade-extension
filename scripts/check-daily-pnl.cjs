// Exercise the installed editor with a local venue, then freeze the clock in
// a transport fixture for the midnight, chart selection and IndexedDB checks.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, workerInfo, panelDriver, pauseUntil, openDailyEditor } = require('./extension-browser.cjs');

async function checkHistoryReturn(page, origin) {
  await page.goto(new URL('dashboard.html?mode=demo', origin).href);
  await page.locator('#save:enabled').waitFor();
  await page.locator('#venue').selectOption('phoenix');
  await page.locator('#notional').fill('7777');
  await page.locator('#holdMinutes').selectOption('5');
  await page.locator('details').filter({ has: page.locator('#dailyPnl') }).locator('summary').click();
  await page.locator('#dailyZone').selectOption('UTC');
  await page.locator('#dailyPnl').fill('86.60');
  // Chromium can restore controls after the initial calculation without input
  // events. Save immediately on return, before any edit could hide a mismatch.
  await page.goto('about:blank');
  await page.goBack();
  await page.locator('#save:enabled').click();
  await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
  const plan = await page.evaluate(async () => {
    const { allPlans } = await import('./storage.js');
    return (await allPlans()).find(item => item.mode === 'demo');
  });
  assert.equal(await page.locator('#venue').inputValue(), plan.venue);
  assert.match(await page.locator('#contract').textContent(), /BULK/);
  assert.equal(plan.venue, 'bulk');
  assert.equal(await page.locator('#notional').inputValue(), String(plan.notional));
  assert.equal(await page.locator('#holdMinutes').inputValue(), String(plan.holdMinutes));
  assert.equal(await page.locator('#dailyZone').inputValue(), 'Asia/Tokyo');
  assert.match(await page.locator('#dailyAt').textContent(), /Asia\/Tokyo/);
  assert.equal(await page.locator('#dailyPnl').inputValue(), '');
  assert.equal(plan.dailyProjection, null);
  console.log('PASS installed dashboard: browser Back keeps market, draft, daily time and saved plan consistent');
}

async function installedEditor() {
  const context = await chromium.launchPersistentContext('', { ...launchOptions(true), timezoneId: 'Asia/Tokyo' });
  try {
    context.setDefaultTimeout(8000);
    await workerInfo(context, 'ja');
    const venue = 'https://app.bulk.trade/trade/SOL-USD';
    await context.route('https://**/*', route => route.request().url() === venue
      ? route.fulfill({ contentType: 'text/html', body: `<!doctype html>
        <main style="margin:150px 0 0 50vw"><label>Order size in SOL <input id="size" type="number" value="2"></label></main>
        <script>
          window.edits = [];
          for (const type of ['keydown','beforeinput','input','paste']) {
            document.addEventListener(type, e => { if (e.isTrusted) edits.push([type, e.data ?? e.key]); }, true);
          }
        </script>` })
      : route.abort());
    const page = await context.newPage();
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL');
    await panel.select('side', 'long');
    await panel.click('#pick-size');
    await page.locator('#size').click();
    await panel.select('source', 'manual');
    await panel.read(root => {
      const price = root.getElementById('manual');
      price.value = '100';
      price.dispatchEvent(new Event('input'));
    });
    await pauseUntil(async () => (await panel.observation())?.ready);
    const editor = await openDailyEditor(page, panel);
    assert.equal(await panel.read(root => !!root.getElementById('daily-pnl')), false);
    await editor.locator('#baseline').fill('1000000001');
    await editor.getByRole('button', { name: '試算に反映' }).click();
    await editor.getByText(/10億/).waitFor();
    await editor.locator('#baseline').clear();
    await editor.locator('#baseline').pressSequentially('-127.45');
    assert.equal(await editor.locator('#baseline').inputValue(), '-127.45');
    await Promise.all([panel.waitForClose(editor), editor.locator('#baseline').press('Enter')]);
    const displayed = () => panel.read(root =>
      root.querySelector('#daily-status .private-amount')?.getAttribute('aria-label'));
    await pauseUntil(async () => (await displayed()) === '-$127.45');
    assert.deepEqual(await page.evaluate(() => window.edits), []);
    assert.equal(await page.evaluate(() => window.find('127.45', false, false, true)), false);
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    const canceled = await openDailyEditor(page, panel);
    const oldUrl = new URL(canceled.url());
    oldUrl.pathname = '/daily-editor.html';
    await Promise.all([panel.waitForClose(canceled), canceled.getByRole('button', { name: 'キャンセル' }).click()]);
    const reused = await context.newPage();
    await reused.goto(oldUrl.href);
    await reused.getByText(/開き直してください/).waitFor();
    assert.equal(await reused.locator('#baseline').inputValue(), '');
    await reused.close();
    const stale = await openDailyEditor(page, panel);
    assert.equal(await stale.locator('#baseline').inputValue(), '-127.45');
    assert.ok(!stale.url().includes('127.45'));
    // Model a zone change while its control is behind the editor.
    await panel.read(root => {
      const zone = root.getElementById('daily-zone');
      zone.value = 'UTC';
      zone.dispatchEvent(new Event('change', { bubbles: true }));
    });
    await stale.getByRole('button', { name: '試算に反映' }).click();
    await stale.getByText(/開き直してください/).waitFor();
    await panel.closeDetail(stale);
    assert.equal(await panel.read(root => root.getElementById('d1').parentElement.hidden), true);
    const fresh = await openDailyEditor(page, panel);
    assert.equal(await fresh.locator('#baseline').inputValue(), '');
    await fresh.locator('#baseline').fill('0');
    await Promise.all([panel.waitForClose(fresh), fresh.locator('#baseline').press('Enter')]);
    await pauseUntil(async () => (await displayed()) === '$0.00');
    await panel.click('#clear-daily');
    assert.equal(await panel.read(root => root.getElementById('d1').parentElement.hidden), true);
    assert.deepEqual(await page.evaluate(() => window.edits), []);
    // All API calls are blocked. A manual fallback is valid while that
    // account is on hold, but neither it nor a pending edit can follow a switch.
    await panel.click('#bulk-daily-settings');
    const address = value => panel.read((root, value) => {
      const field = [...root.querySelectorAll('label')].find(l => l.textContent === '取引口座の公開アドレス').querySelector('input');
      field.value = value;
      field.dispatchEvent(new Event('input', {bubbles:true}));
    }, value);
    await address('11111111111111111111111111111111');
    await panel.click('#bulk-daily-only');
    await pauseUntil(() => panel.read(root => root.getElementById('bulk-daily-status').textContent.includes('保留')));
    const fallback = await openDailyEditor(page, panel);
    await fallback.locator('#baseline').fill('37');
    await Promise.all([panel.waitForClose(fallback), fallback.locator('#baseline').press('Enter')]);
    await pauseUntil(async () => (await displayed())?.includes('37.00'));
    const pending = await openDailyEditor(page, panel);
    await address('So11111111111111111111111111111111111111112');
    assert.equal(await displayed(), undefined);
    await pending.getByRole('button', { name: '試算に反映' }).click();
    await pending.getByText(/開き直してください/).waitFor();
    await panel.closeDetail(pending);
    const plans = await panel.openDetail('#saved-plans');
    await plans.locator('.plan-item').filter({ hasText: /自己申告.*127\.45/ }).waitFor();
    console.log('PASS installed extension editor: no venue keystrokes, validation, save, stale editor rejection and reset');
    const url = plans.url();
    await panel.closeDetail(plans);
    await checkHistoryReturn(await context.newPage(), url);
  } finally {
    await context.close();
  }
}

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.setDefaultTimeout(8000);
    // Native input binding requires an exact venue route. All requests below
    // are still fulfilled from local fixtures or aborted.
    const origin = 'https://app.bulk.trade';
    await page.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.origin !== origin) {
        // Opening the live dashboard requests the public price series separately.
        if (!['api.geckoterminal.com', 'mainnet-api1.bulk.trade'].includes(url.hostname) ||
            /daily|Tokyo/i.test(url.href) || route.request().postData()) errors.push(url.origin);
        return route.abort();
      }
      if (url.pathname === '/trade/SOL-USD') return route.fulfill({
        contentType: 'text/html',
        body: '<main style="margin:150px 0 0 50vw"><label>Order size in SOL <input id="size" type="number" value="2"></label></main>',
      });
      if (!/^\/[a-z0-9-]+\.(js|css|html)$/.test(url.pathname)) return route.abort();
      return route.fulfill({ path: path.join(extension, url.pathname.slice(1)) });
    });
    await page.clock.setFixedTime(new Date('2026-12-07T12:02:00Z'));
    await page.goto(origin + '/trade/SOL-USD');
    await page.evaluate(async () => {
      const { createLiveService } = await import('/live-worker.js');
      const { demoMarket } = await import('/market.js');
      const live = createLiveService({
        fetcher: async () => Response.json({ symbol: 'SOL-USD', lastPrice: '100', timestamp: Date.now() * 1e6 }),
        load: async () => {
          const source = demoMarket();
          const until = Math.floor(Date.now() / 300000) * 300000;
          const past = bar => bar.time < until && bar.time >= until - 3 * 86400000;
          return { ...source, until, spot: source.spot.filter(past), perp: source.perp.filter(past) };
        },
      });
      const editorUrl = 'chrome-extension://fixture/panel.html';
      const sender = { id: 'fixture', url: editorUrl };
      // Simulate the authenticated frame transport for the fixed-clock tests.
      // installedEditor covers real Chrome sender and document identity.
      window.PerpAtlasDetails = { mount: () => ({
        request: message => chrome.runtime.sendMessage(message),
        owns: (source, view) => source === sender && view === 'daily-editor',
        close() {}, destroy() {},
      }) };
      let listener;
      chrome.runtime = { id: sender.id, getURL: () => editorUrl,
        onMessage: { addListener: fn => { listener = fn; } },
        sendMessage: async ({ type, draft, id, token }) => {
          if (type === 'live-daily-editor') {
            listener({ type: 'daily-read', token }, sender, state => {
              window.applyDaily = baseline => new Promise(resolve =>
                listener({ type: 'daily-apply', token: state.token, baseline }, sender, resolve));
            });
            return { opened: true };
          }
          if (type === 'read-venue') return { available: true, context: { venue: 'bulk', symbol: 'SOL' } };
          if (type === 'live-market') return live.refresh('bulk', 'tab');
          if (type === 'live-estimate') return live.estimate('bulk', 'tab', draft);
          if (type === 'live-save') return live.save('tab', id);
          throw Error(type);
        },
      };
      await import('/history-market.js');
      await import('/live-binding.js');
      await import('/panel-layout.js');
      await import('/content.js');
    });
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL');
    await panel.select('side', 'long');
    await panel.click('#pick-size');
    await page.locator('#size').click();
    await pauseUntil(async () => (await panel.observation())?.ready);
    const values = () => panel.read(root => {
      const field = id => root.getElementById(id);
      return {
        hidden: field('d1').parentElement.hidden, empty: field('clear-daily').hidden,
        daily: field('d1').querySelector('.private-amount')?.getAttribute('aria-label'),
      };
    });
    assert.equal((await values()).hidden, true);
    await panel.read(root => { root.getElementById('daily').open = true; });
    async function applyDaily(value) {
      await panel.manage();
      await panel.click('#edit-daily');
      assert.deepEqual(await page.evaluate(value => window.applyDaily(value), value), { ok: true });
    }
    await applyDaily(50);
    await pauseUntil(async () => !(await values()).hidden);
    const saved = await values();
    assert.equal(saved.daily,'—');
    assert.match(await panel.read(root => root.getElementById('daily-status').textContent),/独立評価/);
    assert.equal(await panel.read(root => [...root.querySelectorAll('.private-amount')].every(node =>
      getComputedStyle(node, '::after').content === JSON.stringify(node.getAttribute('aria-label')))), true);
    await panel.manage();
    await panel.click('#save');
    await pauseUntil(() => panel.read(root => /保存しました|Plan saved/.test(root.getElementById('manage-status').textContent)));
    await panel.select('daily-zone', 'UTC');
    assert.equal((await values()).empty, true);
    assert.equal((await values()).hidden, true);
    // A ticker fetched just before a five-minute boundary is still valid
    // after it. Reopening the panel must nonetheless refresh the spot window.
    await page.clock.setFixedTime(new Date('2026-12-07T12:04:45Z'));
    await panel.simulator();
    await panel.click('#refresh');
    await panel.manage();
    await panel.read(root => {
      root.getElementById('order-rules').open = true;
      root.getElementById('timing-test').open = true;
    });
    await panel.select('signal-mode', 'similar');
    const reference = () => panel.read(root => root.getElementById('signal-status').textContent);
    await pauseUntil(async () => (await reference()).includes('11:55:00 UTC'));
    await panel.click('#toggle');
    await page.clock.setFixedTime(new Date('2026-12-07T12:05:05Z'));
    await panel.click('#toggle');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.match(await reference(), /12:00:00 UTC/);
    await page.locator('#size').fill('0.0001');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.equal(await panel.read(root => root.getElementById('s1').textContent), '-<$0.01');
    await page.locator('#size').fill('2');
    await panel.manage();
    await panel.select('signal-mode', 'threshold');
    await page.clock.setFixedTime(new Date('2026-12-07T23:55:00Z'));
    await panel.simulator();
    await panel.click('#refresh');
    await applyDaily(-15);
    await pauseUntil(() => panel.read(root => root.getElementById('daily-status').textContent.includes('翌日')));
    assert.equal((await values()).daily, '—');
    await page.clock.setFixedTime(new Date('2026-12-08T00:00:00Z'));
    await panel.simulator();
    await panel.click('#refresh');
    await pauseUntil(async () => (await values()).empty && (await values()).hidden);
    await page.goto(origin + '/dashboard.html?venue=bulk#plans');
    const row = page.locator('.plan-item tr').filter({ hasText: '下振れ後の当日損益' });
    await row.waitFor();
    assert.equal((await row.locator('td').allTextContents())[1], saved.daily);
    assert.match(await page.locator('.plan-item').innerText(), /自己申告.*Asia\/Tokyo/);
    await page.goto(origin + '/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor();
    await page.locator('details').filter({ has: page.locator('#dailyPnl') }).locator('summary').click();
    const daily = page.locator('#dailyPnl');
    const zone = page.locator('#dailyZone');
    const slider = page.getByRole('slider', { name: /先物5分足/ });
    const projected = page.locator('#metrics tr').filter({ hasText: '下振れ後の当日損益' });
    const amounts = async line => (await line.locator('td').allTextContents()).slice(1);
    const dailyAmounts = () => amounts(projected);
    assert.equal(await daily.inputValue(), '');
    await daily.fill('0');
    assert.deepEqual(await dailyAmounts(), ['—','—']);
    await page.locator('#save').click();
    await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
    await slider.press('ArrowLeft');
    assert.equal(await daily.inputValue(), '');
    await page.locator('nav [data-page="plans"]').click();
    await row.waitFor();
    assert.match(await page.locator('.plan-item').innerText(), /自己申告.*0\.00/);
    await page.locator('nav [data-page="analysis"]').click();
    await daily.fill('50');
    await zone.selectOption('UTC');
    assert.equal(await daily.inputValue(), '');
    assert.equal(await projected.count(), 0);
    assert.match(await page.locator('#dailyAt').innerText(), /23:55 UTC/);
    await page.locator('#holdMinutes').selectOption('5');
    await daily.fill('50');
    assert.match(await projected.innerText(), /23:55 UTC.*翌日/);
    assert.deepEqual(await dailyAmounts(), ['—', '—']);
    await page.locator('#save').click();
    await page.locator('#save-msg').filter({ hasText: '保存しました' }).waitFor();
    await slider.press('ArrowLeft');
    assert.equal(await daily.inputValue(), '');
    assert.match(await page.locator('#dailyAt').innerText(), /23:50 UTC/);
    await daily.fill('50');
    assert.match(await projected.innerText(), /23:50 UTC/);
    assert.deepEqual(await dailyAmounts(), ['—','—']);
    await page.locator('#thresholdPct').fill('100');
    assert.match(await projected.innerText(), /独立評価/);
    assert.deepEqual(await dailyAmounts(), ['—', '—']);
    await page.locator('#thresholdPct').fill('0.5');
    await page.setViewportSize({ width: 360, height: 760 });
    await daily.fill('-1000000000');
    const noOverflow = () => page.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    assert.equal(await noOverflow(), true, 'daily amounts must not widen the viewport');
    const large = await dailyAmounts();
    // An edit before IndexedDB completes must not label the new amount as saved.
    await daily.evaluate(input => {
      // Evidence is frozen asynchronously before writing. Make the edit
      // after the plan is queued, but before its transaction can complete.
      const add = IDBObjectStore.prototype.add;
      IDBObjectStore.prototype.add = function (...args) {
        const request = add.apply(this, args);
        if (this.name === 'plans') {
          IDBObjectStore.prototype.add = add;
          input.value = '100';
          input.dispatchEvent(new Event('input', { bubbles: true }));
        }
        return request;
      };
      input.form.requestSubmit();
    });
    await page.waitForFunction(() => document.getElementById('dailyPnl').value === '100');
    await page.locator('nav [data-page="plans"]').click();
    await page.locator('#plan-count').filter({ hasText: '3 件' }).waitFor();
    await page.locator('nav [data-page="analysis"]').click();
    assert.equal(await page.locator('#save-msg').textContent(), '');
    assert.equal(await daily.inputValue(), '100');
    await page.locator('nav [data-page="plans"]').click();
    await page.reload();
    await page.locator('#plan-count').filter({ hasText: '3 件' }).waitFor();
    const baselines = await page.evaluate(async () => {
      const { allPlans } = await import('./storage.js');
      return (await allPlans()).filter(plan => plan.mode === 'demo').map(plan => plan.dailyPnl).sort((a, b) => a - b);
    });
    assert.deepEqual(baselines, [-1000000000, 0, 50]);
    const savedRow = pattern => page.locator('.plan-item').filter({ hasText: pattern })
      .locator('tr').filter({ hasText: '下振れ後の当日損益' });
    assert.deepEqual(await amounts(savedRow(/自己申告[^）]*23:50 UTC/)), large);
    assert.deepEqual(await amounts(savedRow(/自己申告[^）]*23:55 UTC.*翌日/)), ['—', '—']);
    assert.equal(await noOverflow(), true, 'saved amounts must not widen the viewport');
    await page.locator('nav [data-page="analysis"]').click();
    await page.locator('details').filter({ has: daily }).locator('summary').click();
    await daily.fill('120');
    // Delay a successful market load across a change of the selected date.
    const until = Date.parse('2026-12-09T00:00:00Z');
    await page.clock.setFixedTime(new Date(until));
    const candle = [10, 12, 10, 12, 2];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('https://api.geckoterminal.com/**', route => route.fulfill({
      json: { data: { attributes: { ohlcv_list: [[until / 1000 - 300, ...candle]] } } },
    }), { times: 1 });
    await page.route('https://mainnet-api1.bulk.trade/api/v1/klines?**', async route => {
      await gate;
      await route.fulfill({ json: [[until - 300000, ...candle]] });
    }, { times: 1 });
    try {
      await page.locator('#mode').selectOption('live');
      assert.equal(await daily.inputValue(), '');
      assert.equal(await daily.isDisabled(), true, 'declarations require a known analysis time');
    } finally { release(); }
    await page.locator('#save:enabled').waitFor();
    assert.equal(await daily.isEnabled(), true);
    assert.equal(await daily.inputValue(), '');
    assert.match(await page.locator('#dailyAt').innerText(), /2026\/12\/09/);
    assert.equal(await projected.count(), 0);
    await page.goto('about:blank');
    await page.goBack();
    await page.locator('#save:enabled').waitFor();
    assert.equal(await page.locator('#mode').inputValue(), 'demo', 'restored controls must match the replay URL');
    assert.deepEqual(errors, []);
    console.log('PASS: daily downside, independent time zone, saved plans and chart reset');
  } finally {
    await browser.close();
  }
}

installedEditor().then(main).catch(error => { console.error(error); process.exitCode = 1; });
