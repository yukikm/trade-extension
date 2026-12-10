// Runs the same dashboard in a disposable installed or localhost browser profile.
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { launchInstalled, launchOptions, workerInfo, pauseUntil } = require('./extension-browser.cjs');
const { readJournal } = require('./history-fixture.cjs');

const owner = '11111111111111111111111111111111';
const baseTime = Date.UTC(2026, 11, 1);
const fundingCount = 30_001;
const pageSize = 200;
const expected = { events: fundingCount + 3, openQuantity: '1', closedNet: '301.99' };

// One long earns $2 before fees, receives 30,001 payments of $0.01,
// and costs $0.02. A subsequent long stays open with one base unit.
function fixtures(context, state) {
  return context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    if (url.origin !== 'https://api.pacifica.fi') return route.abort();
    const data = rows => route.fulfill({ json: { success: true, data: rows, has_more: false } });
    if (url.pathname.endsWith('/info')) return data([{ symbol: 'SOL', instrument_type: 'perpetual' }]);
    if (!url.searchParams.has('account')) return route.abort(); // unrelated public chart request
    assert.equal(url.searchParams.get('account'), owner);
    if (url.pathname.endsWith('/positions')) return data([{ symbol: 'SOL', amount: '1', side: 'bid', updated_at: baseTime + fundingCount + 3 }]);
    if (url.pathname.endsWith('/trades/history')) return data([
      [1, 'open_long', '10', 0], [2, 'close_long', '12', fundingCount + 1], [3, 'open_long', '11', fundingCount + 2],
    ].map(([id, side, price, offset]) => ({ symbol: 'SOL', history_id: id, order_id: id, side, price,
      fee: '0.01', amount: '1', created_at: baseTime + offset })));
    assert.ok(url.pathname.endsWith('/funding/history'), url.pathname);
    const offset = Number(url.searchParams.get('cursor') || '0');
    state.reads.push(offset);
    if (offset === state.throttle) return route.fulfill({ status: 429, headers: { 'Retry-After': '0' } });
    if (offset === state.pauseAt) {
      await state.release.promise;
      if (route.request().frame().page().isClosed()) return;
    }
    // Include the preceding page's last item at the boundary once.
    const start = offset === pageSize ? offset - 1 : offset;
    const next = Math.min(fundingCount, start + pageSize);
    const rows = Array.from({ length: next - start }, (_, i) => {
      const id = fundingCount - (start + i);
      return { symbol: 'SOL', side: 'bid', history_id: id, payout: '0.01', amount: '1', created_at: baseTime + id };
    });
    return route.fulfill({ json: { success: true, data: rows, has_more: next < fundingCount,
      next_cursor: next < fundingCount ? String(next) : null } });
  });
}

async function seedLegacy(page, origin) {
  await page.goto(origin.startsWith('http:') ? origin + '/install.html' : origin + '/manifest.json');
  return page.evaluate(async time => {
    const { parseHistory, reconstructPositions } = await import('./review.js');
    const { confirmPlanOrder, orderIndex } = await import('./plan-link.js');
    const plan = { id: 'legacy-plan', account: 'old-account', venue: 'bulk', symbol: 'ETH', side: 'long',
      mode: 'live', dataMode: 'live-order', time: time - 2000, savedAt: time - 2000 };
    // Create the actual v1 DB before the new extension first opens it.
    await new Promise((resolve, reject) => {
      const request = indexedDB.open('perp-atlas', 1);
      request.onupgradeneeded = () => request.result.createObjectStore('plans', { keyPath: 'id' });
      request.onerror = () => reject(request.error);
      request.onsuccess = () => {
        const db = request.result;
        const tx = db.transaction('plans', 'readwrite');
        tx.objectStore('plans').add(plan);
        tx.oncomplete = () => { db.close(); resolve(); };
        tx.onabort = () => reject(tx.error);
      };
    });
    const history = parseHistory({ version: 1, startsFlat: true, events: ['buy', 'sell'].map((side, i) => ({
      side, type: 'fill', id: 'fill-' + i, orderId: 'legacy-' + i, account: plan.account, venue: 'bulk',
      symbol: 'ETH', quantity: '1', price: '25', fee: '0', time: time - 1000 + i,
    })) });
    const positions = reconstructPositions(history);
    history.orderLinks = [confirmPlanOrder(plan, positions.closed[0], 'legacy-0', orderIndex(positions), history, [])];
    const { withNativeReferences } = await import('./native-plan-link.js');
    const nativePlan = { ...plan, id: 'legacy-native-plan', venue: 'jupiter', symbol: 'SOL' };
    const positionId = 'jupiter-position', nativeId = JSON.stringify([positionId, time]);
    const native = { native: true, venue: 'jupiter', account: plan.account, subaccount: null, symbol: 'SOL', side: 'long',
      positionId, nativeId, id: JSON.stringify(['native', 'jupiter', plan.account, null, nativeId]),
      openedAt: time, closedAt: time + 1, gross: 2, grossExact: '2', cost: 0.5, costExact: '0.5', net: 1.5, netExact: '1.5',
      feesExact: '0.5', fundingExact: '0', borrowExact: '0', events: ['新規', '決済'].map((action, i) => ({
        type: 'usdFill', id: 'jupiter-tx-' + i, time: time + i, action, sizeUsd: '100', price: '50', fee: '0.25', borrow: '0',
      })) };
    history.nativePositions = [native];
    const refs = withNativeReferences({ closed: [native], open: [] }), position = refs.closed[0];
    history.orderLinks.push(confirmPlanOrder(nativePlan, position, position.events[0].id, orderIndex(refs), history, history.orderLinks));
    const { addPlan } = await import('./storage.js');
    await addPlan(nativePlan);
    history.revision = 'legacy-revision';
    localStorage.setItem('perp-review.history.v1', JSON.stringify(history));
    return { plan, events: history.events, links: JSON.parse(localStorage.getItem('perp-review.history.v1')).orderLinks };
  }, baseTime);
}

async function selectAccount(page, url) {
  await page.goto(url);
  const summary = page.locator('summary', { hasText: 'Pacifica · Look up history' });
  await summary.click();
  await page.getByLabel('Public Solana address').fill(owner);
}

async function totals(page) {
  return page.evaluate(async owner => {
    const { loadStoredHistory } = await import('./review-history.js');
    const { reconstructPositions } = await import('./review.js');
    const file = await loadStoredHistory();
    const events = file.events.filter(row => row.venue === 'pacifica' && row.account === owner);
    const { open, closed } = reconstructPositions({ ...file, events });
    return { events: events.length, openQuantity: open[0]?.quantityExact, closedNet: closed[0]?.netExact };
  }, owner);
}

async function run() {
  const web = process.argv.includes('--web');
  const context = web ? await chromium.launchPersistentContext('', launchOptions(false, true, 'en-US')) : await launchInstalled('en-US');
  let server;
  const state = { reads: [], throttle: pageSize, pauseAt: null, release: Promise.withResolvers() };
  try {
    context.setDefaultTimeout(30000);
    let origin;
    if (web) {
      server = spawn(process.execPath, [require.resolve('./demo.js')], { env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'] });
      const [line] = await once(server.stdout, 'data');
      origin = new URL(String(line).trim().split(' ').at(-1)).origin;
    } else {
      const { manifest } = await workerInfo(context);
      origin = 'chrome-extension://' + manifest.id;
    }
    const url = origin + '/dashboard.html?venue=pacifica&symbol=SOL#journal';
    await fixtures(context, state);
    let page = await context.newPage();
    const legacy = await seedLegacy(page, origin);
    await selectAccount(page, url);
    const saved = await readJournal(page);
    assert.equal(saved.revision, 'legacy-revision');
    assert.deepEqual(saved.events, legacy.events);
    assert.deepEqual(saved.orderLinks, legacy.links);
    await page.getByRole('button', { name: 'Load history', exact: true }).click();
    await page.getByText(/HTTP 429/).waitFor();
    assert.deepEqual(state.reads, [0, pageSize]);
    assert.deepEqual((await readJournal(page)).events, legacy.events);
    await page.close();

    page = await context.newPage();
    await selectAccount(page, url);
    state.throttle = null;
    state.reads.length = 0;
    state.pauseAt = 2 * pageSize - 1;
    await page.locator('[data-history-resume]').click();
    await pauseUntil(() => state.reads.includes(state.pauseAt), 30000, 'the in-flight funding page');
    assert.deepEqual(state.reads, [pageSize, 2 * pageSize - 1]);
    await page.close();
    state.release.resolve();
    state.pauseAt = null;

    page = await context.newPage();
    await selectAccount(page, url);
    state.reads.length = 0;
    await page.locator('[data-history-resume]').click();
    const verified = page.getByRole('button', { name: 'Verify and import updates' });
    await verified.waitFor({ timeout: 120000 });
    assert.equal(state.reads[0], 2 * pageSize - 1, 'The page in flight when its tab closed must be retried');
    assert.deepEqual(await totals(page), expected);
    const durable = await page.evaluate(async () => {
      const { loadStoredHistory } = await import('./review-history.js');
      const { getPlan } = await import('./storage.js');
      const history = await loadStoredHistory();
      return { events: history.events.filter(row => row.account === 'old-account'), links: history.orderLinks,
        plan: await getPlan('legacy-plan'), oldKey: localStorage.getItem('perp-review.history.v1') };
    });
    assert.deepEqual(durable, { ...legacy, oldKey: null });
    const resumed = await totals(page);
    state.reads.length = 0;
    await page.getByRole('button', { name: 'Load history', exact: true }).click();
    await page.getByText(`Records imported · ${expected.events}`, { exact: true }).waitFor({ timeout: 120000 });
    assert.ok(state.reads.includes(0), 'Full reconciliation must start at the first page');
    assert.deepEqual(await totals(page), resumed);
    console.log('PASS legacy plan and manual link migration, HTTP 429 and closed-tab restart, duplicate boundary and full import parity for 30,004 Pacifica records');
  } finally {
    state.release.resolve();
    await context.close();
    server?.kill();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
