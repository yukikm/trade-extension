// Exercise the shipped dashboard with its bundled synthetic markets. Every
// assertion reads the user's visible comparison or follows a local evidence link.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions, extension } = require('./extension-browser.cjs');

async function openQuestion(box) {
  const trigger = box.locator('.ai-question');
  await trigger.click();
  const body = box.locator('.ai-body');
  await body.waitFor();
  assert.equal(await body.locator('input').count(), 0, 'replay must never request consent');
  const result = body.locator('.ai-result');
  const example = (await result.count()) === 1;
  if (example) assert.match(await result.locator('strong').innerText(), /通信なし|offline/);
  const link = example ? result.locator('button').first() : body.locator('button').first();
  return { body, result, example, link };
}

async function checkAnalysis(page, venue, symbol) {
  await page.goto('http://localhost/dashboard.html?mode=demo&venue=' + venue + '&symbol=' + symbol);
  await page.locator('#save:enabled').waitFor();
  assert.equal(await page.locator('#venue').inputValue(), venue);
  assert.equal(await page.locator('#asset').inputValue(), symbol);
  await page.locator('#signalMode').selectOption('similar');
  const immutable = async () =>
    Promise.all(
      ['#metrics', '#top-mean', '#spot-change', '#volume'].map((id) => page.locator(id).innerText()),
    );
  const original = await immutable();
  // Wait for the dashboard to commit its new plan to the real IndexedDB.
  async function save(count) {
    await page.locator('#save').click();
    await page.waitForFunction(
      async ({ venue, symbol, count }) => {
        const plans = await (await import('./storage.js')).allPlans();
        return plans.filter((plan) => plan.venue === venue && plan.symbol === symbol).length === count;
      },
      { venue, symbol, count },
    );
  }
  await save(1);
  const market = await openQuestion(page.locator('#explain-market'));
  assert.ok(market.example);
  assert.ok((await market.result.innerText()).includes(original[2]));
  await market.link.click();
  assert.ok(await page.locator('#spot-change').evaluate((n) => n.parentElement === document.activeElement));
  const size = await openQuestion(page.locator('#explain-size'));
  assert.ok(size.example);
  assert.ok(
    (await size.body.textContent()).includes(original[1]),
    'shown average must agree with the size explanation',
  );
  await size.link.click();
  assert.ok(await page.locator('#evidence [data-cost]').evaluate((n) => n === document.activeElement));
  const history = await openQuestion(page.locator('#explain-history'));
  await history.link.click();
  assert.ok(await page.locator('#similar-outcomes').evaluate((n) => n.open));
  assert.deepEqual(await immutable(), original);
  await save(2);
  const planDigest = await page.evaluate(
    async ({ venue, symbol }) => {
      const { allPlans, removePlan } = await import('./storage.js');
      const plans = (await allPlans()).filter((p) => p.venue === venue && p.symbol === symbol);
      const terms = plans.map(({ id, time, reproduction, ...rest }) => {
        if (reproduction?.inputRevision !== id) throw Error('Snapshot revision does not identify its saved plan');
        const { inputRevision, ...snapshot } = reproduction;
        return JSON.stringify({ ...rest, reproduction: snapshot });
      });
      await Promise.all(plans.map((plan) => removePlan(plan.id)));
      if (terms.length !== 2 || terms[0] !== terms[1]) return null;
      const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(terms[0]));
      return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
    },
    { venue, symbol },
  );
  assert.ok(planDigest, 'opening explanations changed the saved plan');
  assert.equal(history.example, symbol === 'BTC', 'sample and spot coverage for this bundled asset');
  return { history: history.example, planDigest };
}

async function checkJournal(page) {
  await page.locator('nav [data-page=journal]').click();
  const journal = page.locator('#review-body');
  const sample = journal.locator('tr').filter({ hasText: /計画例付き|Sample plan/ });
  await sample.getByRole('button').click();
  const panel = journal.locator('.review-attribution');
  for (const [index, expected] of [
    [0, '-'],
    [1, '+'],
  ]) {
    const row = panel.locator('.ai-comparison').nth(index);
    const plan = await openQuestion(row);
    assert.ok(plan.example);
    const diff = await panel
      .locator('tbody tr')
      .last()
      .locator('td')
      .nth(index + 1)
      .innerText();
    assert.ok(diff.startsWith(expected) && (await plan.result.innerText()).includes(diff));
    await plan.link.click();
    assert.ok(
      await panel
        .locator('tbody tr')
        .nth(2)
        .locator('td')
        .nth(index + 1)
        .evaluate((n) => n === document.activeElement),
    );
  }
  const guard = journal.locator('.guard-replay');
  await guard.locator(':scope > summary').click();
  const before = await guard.locator('[data-guard-stats]').innerText();
  const pause = await openQuestion(guard);
  await pause.link.click();
  const selected = guard.locator('.guard-positions tbody tr');
  if (pause.example) {
    const profits = await selected.evaluateAll((rows) => rows.map((row) => row.cells[2].innerText));
    assert.ok(
      profits.length && profits.every((value) => value.startsWith('+$')),
      'missed profits must link to winning positions',
    );
  }
  assert.equal(await guard.locator('[data-guard-stats]').innerText(), before);
  const loss = journal.locator('.loss-comparison');
  await loss.locator(':scope > summary').click();
  const streak = await openQuestion(loss);
  await streak.link.click();
  assert.equal(await loss.locator('[data-loss-comparison]').last().locator('tbody tr').count(), 2);
  await loss.locator('.review-tools button').nth(1).click();
  assert.equal(await loss.locator('[data-loss-comparison]').last().locator('tbody tr').count(), 4);
  return { pause: pause.example, streak: streak.example };
}

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const locale of ['ja-JP', 'en-US']) {
      const context = await browser.newContext({ locale });
      const network = [],
        errors = [];
      await context.route('**/*', (route) => {
        const req = route.request(),
          url = new URL(req.url());
        if (
          req.method() === 'GET' &&
          url.origin === 'http://localhost' &&
          /^\/[a-z0-9-]+\.(js|html|css)$/.test(url.pathname)
        )
          return route.fulfill({ path: path.join(extension, url.pathname.slice(1)) });
        network.push(req.method() + ' ' + url.origin + url.pathname);
        return route.abort();
      });
      const page = await context.newPage();
      page.setDefaultTimeout(9000);
      page.on('pageerror', (error) => errors.push(error.message));
      for (const venue of ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']) {
        for (const symbol of ['SOL', 'BTC', 'ETH']) {
          const { history } = await checkAnalysis(page, venue, symbol);
          assert.equal(await page.locator('html').getAttribute('lang'), locale.slice(0, 2));
          const { pause, streak } = await checkJournal(page);
          assert.ok(pause, 'the bundled replay has enough skipped and unaffected positions');
          assert.equal(streak, false, 'the bundled loss groups stay below the minimum');
          const state = (value) => (value ? 'example' : 'local summary');
          console.log(
            locale,
            venue,
            symbol,
            'size/candle/plan=example; similar=' +
              state(history) +
              ', pause=' +
              state(pause) +
              ', streak=' +
              state(streak),
          );
        }
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(network, [], 'no outbound requests during synthetic replay');
      await context.close();
    }
  } finally {
    await browser.close();
  }
}

module.exports = { checkAnalysis };
if (require.main === module)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
