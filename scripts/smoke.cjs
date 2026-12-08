// Run with Node 22+, Playwright and Chromium. Set CHROME_PATH to select a browser.
const assert = require('node:assert/strict');
const { existsSync } = require('node:fs');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const path = require('node:path');
const { createInterface } = require('node:readline');

const ROOT = path.resolve(__dirname, '..');
const BAR = 300_000;
const text = (page, id) => page.locator(id).innerText();
const has = (page, selector, fragment) =>
  page.waitForFunction(([s, t]) => document.querySelector(s)?.textContent.includes(t), [selector, fragment]);
const amount = (raw) => Number(raw.replace(/[^0-9.-]/g, ''));
async function clickNav(page, section) {
  await page.locator(`nav [data-page="${section}"]`).click();
  await page.waitForSelector(`nav [data-page="${section}"][aria-current="page"]`);
}

async function dashboard(process) {
  const output = createInterface({ input: process.stdout });
  try {
    for await (const line of output) {
      const url = line.match(/http:\/\/127\.0\.0\.1:\d+\//)?.[0];
      if (url) return url;
    }
    throw new Error('Dashboard server stopped before it reported an address');
  } finally {
    output.close();
  }
}

async function demo(page) {
  await page.waitForSelector('#save:enabled');
  const slider = page.getByRole('slider', { name: /先物5分足/ });
  const before = await slider.getAttribute('aria-valuenow');
  const time = await text(page, '#selected');
  const entry = await text(page, '#entry');
  await slider.press('ArrowLeft');
  assert.equal(Number(await slider.getAttribute('aria-valuenow')), Number(before) - 1);
  assert.notEqual(await text(page, '#selected'), time);
  assert.notEqual(await text(page, '#entry'), entry);
  await slider.press('End');

  await page.locator('#similar').click();
  await page.getByLabel('選択足との比較').waitFor();
  const firstTable = page.locator('.review-table').first();
  const matches = parseInt(await firstTable.locator('tbody td').first().innerText(), 10);
  await page.getByLabel('選択足との比較').selectOption('off');
  assert.ok(matches > 0 && matches < parseInt(await firstTable.locator('tbody td').first().innerText(), 10));
  await page.locator('.review-table button').first().click();
  await has(page, '.review-detail', '部分決済');
  await has(page, '.review-detail', 'デモ用の注文計画');
  await has(page, '.review-detail', '$8.23');
  await page.getByLabel('出口を試す保有時間').selectOption('30');
  await has(page, '.review-detail', '30分後');

  await clickNav(page, 'analysis');
  await page.locator('#notional').fill('1200');
  await page.locator('#compareNotional').fill('600');
  await page.waitForSelector('#save:enabled');
  const [take, stop] = (
    await page
      .locator('#metrics tr')
      .evaluateAll((rows) =>
        rows.slice(0, 2).map((row) => [...row.cells].slice(1).map((cell) => cell.textContent))
      )
  ).map((pair) => pair.map(amount));
  assert.ok(take[0] > 0 && stop[0] < 0);
  for (const [a, b] of [take, stop])
    assert.ok(Math.abs(a - 2 * b) < 0.021, `same market & proportional costs: ${a} / ${b}`);
  await page.locator('#presets summary').click();
  await page.getByLabel('ルール名').fill('比較チェック');
  await page.getByRole('button', { name: '条件を新しい版として保存' }).click();
  await has(page, '#presets [role=status]', 'v1 を保存');
  await page.locator('#save').click();
  await has(page, '#save-msg', '保存しました');
  await clickNav(page, 'plans');
  await has(page, '#plan-list', '1,200.00');
  await page.reload();
  await has(page, '#plan-list', '1,200.00');
  assert.equal(await text(page, '#plan-count'), '1 件');
  const savedExits = await page.locator('.plan-item tbody tr').evaluateAll((rows) =>
    rows.map((row) => [...row.cells].slice(1).map((cell) => cell.textContent))
  );
  assert.deepEqual(savedExits.map((pair) => pair.map(amount)), [take, stop]);
  await clickNav(page, 'analysis');
  await page.locator('#presets summary').click();
  await page.getByRole('button', { name: '選択した版を適用' }).click();
  assert.equal(await page.locator('#notional').inputValue(), '1200');
  assert.equal(await page.locator('#compareNotional').inputValue(), '600');
}

async function chartRevisions(page) {
  const result = await page.evaluate(async () => {
    const { renderChart } = await import('/chart.js');
    const step = 300_000;
    const candle = (time, close, availableAt = time + step) =>
      ({ time, open: 100, high: 110, low: 90, close, availableAt, volume: 1 });
    const perp = [candle(0, 100), candle(step, 101)];
    const original = candle(0, 99);
    const correction = candle(0, 104, 2 * step);
    const next = candle(step, 98);
    const chart = document.createElement('div');
    document.body.append(chart);
    function spotPath(spot, selectedTime) {
      renderChart(chart, { perp, spot, selectedTime });
      return chart.querySelector('.mc-spot').getAttribute('d');
    }
    try {
      const revisions = [original, correction, next];
      return [
        spotPath(revisions, 0), spotPath([original, next], 0),
        spotPath(revisions, step), spotPath([correction, next], step),
      ];
    } finally {
      chart.remove();
    }
  });
  assert.equal(result[0], result[1]);
  assert.equal(result[2], result[3]);
  assert.notEqual(result[0], result[2]);
}

async function live(page) {
  // Hold the older venue response until the replacement result has rendered.
  let releaseBulk;
  const gate = new Promise((resolve) => {
    releaseBulk = resolve;
  });
  let fail = false;
  const unexpected = [];
  const bulkSeen = page.waitForRequest((req) => new URL(req.url()).hostname === 'mainnet-api1.bulk.trade');
  const bulkFinished = page.waitForEvent(
    'requestfinished',
    (req) => new URL(req.url()).hostname === 'mainnet-api1.bulk.trade'
  );
  await page.route('https://**/*', async (route) => {
    const url = new URL(route.request().url());
    const endParam = (name) => Number(url.searchParams.get(name)) + 1 - BAR;
    let payload;
    switch (url.hostname) {
      case 'mainnet-api1.bulk.trade':
        await gate;
        payload = [[endParam('endTime'), 99, 100, 98, 99, 20]];
        break;
      case 'api.geckoterminal.com':
        payload = {
          data: {
            attributes: {
              ohlcv_list: [
                [Number(url.searchParams.get('before_timestamp')) + 1 - BAR / 1000, 162, 164, 161, 163, 100],
              ],
            },
          },
        };
        break;
      case 'api.pacifica.fi':
        if (fail) return route.fulfill({ status: 429, body: 'rate limited' });
        payload = {
          success: true,
          data: [{ s: 'SOL', i: '5m', t: endParam('end_time'), o: 162, h: 164, l: 161, c: 163, v: 20 }],
        };
        break;
      default:
        unexpected.push(url.origin);
        return route.abort();
    }
    await route.fulfill({ json: payload });
  });
  await page.locator('#mode').selectOption('live');
  await bulkSeen;
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.equal(await text(page, '#last'), '—');
  await page.locator('#venue').selectOption('pacifica');
  await has(page, '#status', '公開市場 · Pacifica');
  assert.equal(amount(await text(page, '#last')), 163);
  releaseBulk();
  await bulkFinished;
  // Allow the original fetch and its rendering continuation to complete.
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  );
  assert.match(await text(page, '#status'), /公開市場 · Pacifica/);
  assert.equal(amount(await text(page, '#last')), 163);
  await clickNav(page, 'plans');
  await has(page, '#plan-count', '0 件');
  await clickNav(page, 'analysis');
  await page.locator('#presets summary').click();
  await has(page, '#presets select', '保存したルールはありません');
  await page.locator('#venue').selectOption('bulk');
  await has(page, '#status', '公開市場 · BULK');
  assert.equal(amount(await text(page, '#last')), 99);
  // Same venue as the saved demo plan and preset, now in live mode.
  await clickNav(page, 'plans');
  assert.equal(await text(page, '#plan-count'), '0 件');
  await clickNav(page, 'analysis');
  await has(page, '#presets select', '保存したルールはありません');
  await page.locator('#venue').selectOption('pacifica');
  await has(page, '#status', '公開市場 · Pacifica');
  fail = true;
  await page.locator('#reload').click();
  await has(page, '#status', '429');
  assert.equal(await text(page, '#last'), '—');
  assert.equal(await page.locator('#metrics tr').count(), 0);
  assert.equal(await page.locator('#save').isDisabled(), true);
  assert.deepEqual(unexpected, []);
}

async function importReview(page) {
  const session = await page.context().newCDPSession(page);
  const storageListeners = async () => {
    const { result } = await session.send('Runtime.evaluate', {
      expression: '(getEventListeners(window).storage || []).length', includeCommandLineAPI: true,
    });
    return result.value;
  };
  const initialListeners = await storageListeners();
  await clickNav(page, 'journal');
  await has(page, '#review-body', 'この取引所の履歴はまだありません');
  assert.equal(await storageListeners(), initialListeners + 1);
  const file = page.getByLabel('正規化済みの履歴JSON');
  const trade = {
    venue: 'pacifica',
    account: 'test-account',
    symbol: 'SOL',
    type: 'fill',
    price: '150',
    quantity: '2',
    fee: '0.10',
  };
  const rows = [
    { ...trade, id: 'entry', side: 'buy', time: '2026-12-01T00:00:00Z' },
    { ...trade, id: 'exit', side: 'sell', time: '2026-12-01T00:15:00Z', price: '160' },
  ];
  const upload = (content) =>
    file.setInputFiles({ name: 'history.json', mimeType: 'application/json', buffer: Buffer.from(content) });
  await upload(JSON.stringify({ version: 1, startsFlat: true, events: rows }));
  await has(page, '.review-status', '2件の明細を保存');
  await has(page, '.review-table', '$19.80');
  await upload('not JSON');
  await has(page, '.review-status', '取込を完了できません');
  await has(page, '.review-table', '$19.80');
  // The same demo venue displays its own sample trades, not the imported account.
  await page.locator('#mode').selectOption('demo');
  await has(page, '.review-source', '架空の約定');
  assert.ok(!(await text(page, '#review-body')).includes('test-account'));
  await page.locator('#mode').selectOption('live');
  await has(page, '.review-table', '$19.80');
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: '表示口座の履歴を消去' }).click();
  await has(page, '.review-status', '削除しました');
  await has(page, '#review-body', 'この取引所の履歴はまだありません');
  await clickNav(page, 'analysis');
  assert.equal(await storageListeners(), initialListeners);
  await session.detach();
}

async function mobile(page) {
  await page.setViewportSize({ width: 360, height: 760 });
  await page.locator('#mode').selectOption('demo');
  await page.locator('#venue').selectOption('bulk');
  for (const section of ['analysis', 'journal', 'plans']) {
    await clickNav(page, section);
    if (section === 'journal') await page.locator('.review-table button').first().click();
    assert.equal(await page.locator(`nav [data-page="${section}"]`).getAttribute('aria-current'), 'page');
    const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `${section} overflows mobile viewport by ${overflow}px`);
    for (const field of await page.locator('input:visible,select:visible').all()) {
      assert.ok(
        await field.evaluate(
          (e) => e.labels?.length || e.getAttribute('aria-label') || e.getAttribute('aria-labelledby')
        ),
        'Visible fields need an accessible name'
      );
    }
  }
}

async function main() {
  let chromium;
  try {
    ({ chromium } = require('playwright'));
  } catch {
    throw new Error('Install the optional Playwright package and Chromium to run scripts/smoke.cjs');
  }
  const binary =
    process.env.CHROMIUM_PATH ||
    process.env.CHROME_PATH ||
    [chromium.executablePath(), '/usr/bin/chromium', '/usr/bin/google-chrome'].find(existsSync);
  const server = spawn(process.execPath, ['scripts/demo.js'], {
    cwd: ROOT,
    env: { ...process.env, PORT: '0' },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let browser;
  try {
    const url = await dashboard(server);
    browser = await chromium.launch({ executablePath: binary, headless: true });
    const page = await browser.newPage({ viewport: { width: 1250, height: 900 } });
    page.setDefaultTimeout(6_000);
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.goto(url);
    await page.getByRole('heading', { name: 'Chrome拡張を読み込む' }).waitFor();
    const initial = await browser.newPage();
    try {
      await initial.route('https://**/*', (route) => route.abort());
      await initial.goto(new URL('/dashboard.html', url).href);
      await initial.getByRole('link', { name: /BULK のSOL注文画面を開く/ }).waitFor();
      assert.equal(await initial.locator('#mode').inputValue(), 'live');
      await has(initial, '#status', '取得できません');
      assert.equal(await initial.locator('#mode').inputValue(), 'live');
      assert.equal(await initial.locator('#save').isDisabled(), true);
    } finally {
      await initial.close();
    }
    await page.getByRole('link', { name: '合成データのリプレイを開く' }).click();
    await demo(page);
    await chartRevisions(page);
    await live(page);
    await importReview(page);
    await mobile(page);
    assert.deepEqual(errors, []);
    console.log(
      'PASS  Dashboard replay, sizing, journal, persistence, live response ordering, rate limits and mobile controls.'
    );
  } finally {
    try {
      await browser?.close();
    } finally {
      if (server.exitCode === null) {
        const exited = once(server, 'exit');
        server.kill();
        await exited;
      }
    }
  }
}
main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
