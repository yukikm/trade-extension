// Public candles only. A fresh extension profile imports a fictitious ledger.
// Compare the UI's zero-cost long exits with the original OHLC response.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');

const day = Date.UTC(2026, 11, 4), minute = 60_000;
const starts = Array.from({ length: 12 }, (_, i) => day + 120 * minute * i);
const holds = [15, 30, 60];
const venues = {
  bulk: ['mainnet-api1.bulk.trade', '/api/v1/klines', 'startTime'],
  pacifica: ['api.pacifica.fi', '/api/v1/kline', 'start_time'],
  phoenix: ['perp-api.phoenix.trade', '/v1/candles_v2/SOL', 'from'],
};
function fixture(venue) {
  const base = { venue, account: 'fixture-only', symbol: 'SOL', type: 'fill', quantity: 1, fee: 0 };
  return { version: 1, startsFlat: true, events: starts.flatMap(time => [
    { ...base, id: 'entry-' + time, time, side: 'buy', price: '60' },
    { ...base, id: 'close-' + time, time: time + 10 * minute, side: 'sell', price: '61' },
  ]) };
}

async function check(page, dashboard, venue) {
  const [host, path, key] = venues[venue];
  await page.goto(dashboard + '?venue=' + venue + '&symbol=SOL#journal');
  await page.getByLabel('正規化済みの履歴JSON').setInputFiles({
    name: 'fixture.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(fixture(venue))),
  });
  const panel = page.locator('details.exit-comparison');
  await panel.locator(':scope > summary').click();
  for (const name of ['fee', 'slip']) await panel.locator('[name=exit-' + name + ']').fill('0');
  const [response] = await Promise.all([
    page.waitForResponse(res => {
      const url = new URL(res.url());
      return url.hostname === host && url.pathname === path && Number(url.searchParams.get(key)) === day;
    }),
    panel.getByRole('button', { name: /不足する先物足を取得/ }).click(),
  ]);
  assert.equal(response.status(), 200, venue + ' HTTP ' + response.status());
  const json = await response.json();
  const bars = new Map();
  for (const row of json.bars ?? json.data ?? json) {
    if (venue === 'phoenix' && (!row.isFinal || row.externalSource != null || row.tradeCount === 0)) continue;
    const volume = row.volume ?? row.v ?? row[5];
    if (Number(volume) > 0) bars.set(Number(row.time ?? row.t ?? row[0]), Number(row.open ?? row.o ?? row[1]));
  }
  const shared = starts.filter(t => holds.every(m => bars.has(t + m * minute)));
  assert.ok(shared.length, venue + ' returned no comparable exits');
  await panel.locator('[data-exit-coverage]').filter({ hasText: '共通 ' + shared.length + '件 ／ 対象 12件' }).waitFor();
  const totals = await panel.locator('[data-exit-stats] tbody tr td:nth-child(2)').allTextContents();
  const sum = holds.map(m => shared.reduce((n, t) => n + bars.get(t + m * minute) - 60, 0));
  assert.equal(totals.length, 4);
  [shared.length, ...sum].forEach((target, index) => {
    const value = Number(totals[index].replace(/[$,<]/g, ''));
    assert.ok(Math.abs(value - target) <= (totals[index].includes('<') ? .01 : .00500001), venue + ' ' + totals[index]);
  });
  console.log('PASS', venue, '2026-12-04 UTC', shared.length + '/12', totals.join(' '));
}

(async () => {
  const context = await chromium.launchPersistentContext('', launchOptions(true));
  try {
    const { manifest } = await workerInfo(context);
    const page = await context.newPage(), errors = [];
    page.setDefaultTimeout(20000);
    page.on('pageerror', error => errors.push(error.message));
    // Exercise only the requested day read, even when the normal market is unavailable.
    await context.route(/^https?:/, route => {
      const req = route.request(), url = new URL(req.url());
      const allowed = Object.values(venues).some(([host, path, key]) =>
        url.hostname === host && url.pathname === path && Number(url.searchParams.get(key)) === day);
      if (url.href.includes('fixture-only')) errors.push('account sent to market endpoint');
      return allowed && req.method() === 'GET' && !errors.length ? route.continue() : route.abort();
    });
    for (const venue of Object.keys(venues))
      await check(page, 'chrome-extension://' + manifest.id + '/dashboard.html', venue);
    assert.deepEqual(errors, []);
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
