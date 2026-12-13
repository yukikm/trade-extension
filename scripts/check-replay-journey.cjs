// Follow the visible replay controls in an installed, offline extension.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');

async function journey(page, venue, english) {
  const control = id => page.locator('#' + id);
  await control('venue').selectOption(venue);
  await control('replay-guide').waitFor();
  await control('signalMode').selectOption('threshold');
  await control('compareNotional').fill('500');
  const previous = await control('selected').innerText();
  await control('replay-candle').press('Enter');
  assert.ok(await page.locator('#chart [role=slider]').evaluate(el => el === document.activeElement));
  await page.keyboard.press('ArrowLeft');
  const selected = await control('selected').innerText();
  assert.notEqual(selected, previous);
  assert.match(selected, /23:50 UTC/);

  await control('replay-review').click();
  const filter = control('review-body').getByLabel(english ? 'Selected candle' : '選択足との比較');
  await filter.waitFor();
  assert.equal(await filter.inputValue(), 'on');
  assert.match(await control('replay-origin').innerText(), /23:50 UTC/);
  assert.match(await page.locator('.review-table tbody td').first().innerText(), /^9\b|^9件/);
  await filter.selectOption('off');
  assert.equal(await filter.inputValue(), 'off');
  // Regular navigation must never enable a different entry signal.
  await page.locator('nav [data-page=analysis]').click();
  await control('replay-review').waitFor();
  assert.equal(await control('signalMode').inputValue(), 'threshold');
  assert.ok(await control('replay-result').isHidden());
  await control('replay-review').click();
  await filter.waitFor();
  await control('replay-compare').press('Enter');
  await control('replay-result').waitFor();
  assert.ok(await control('compareNotional').evaluate(el => document.activeElement === el));
  assert.equal(await control('signalMode').inputValue(), 'similar');
  assert.equal(await control('selected').innerText(), selected);
  assert.equal(await control('venue').inputValue(), venue);
  const before = await control('replay-result').innerText();
  assert.match(before, /2,150/);
  await control('compareNotional').fill('');
  assert.ok(await control('replay-result').isHidden());
  await control('compareNotional').fill('800');
  const after = await control('replay-result').innerText();
  assert.notEqual(after, before);
  assert.match(after, /\$800\.00/);
  const means = await page.locator('#metrics tr').filter({
    hasText: english ? 'Average across all setups' : '全局面の平均',
  }).locator('td:not(:first-child)').allTextContents();
  assert.equal(means.length, 2);
  for (const value of means) assert.ok(value !== '—' && after.includes(value));
  assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await control('replay-table').click();
  assert.ok(await control('metrics').evaluate(el => document.activeElement === el.closest('table')));
  await control('replay-candle').click();
  await page.keyboard.press('Home');
  assert.match(await control('replay-result').innerText(), english ? /Select a later candle/ : /もっと後の足/);
  assert.doesNotMatch(await control('replay-result').innerText(), /null|NaN|undefined|\$/);
  await page.keyboard.press('End');
  await page.locator('nav [data-page=plans]').click();
  await control('replay-guide').waitFor({ state: 'hidden' });
  await page.locator('nav [data-page=analysis]').click();
  await control('replay-guide').waitFor();
}

(async () => {
  const edition = process.argv[2], errors = [];
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND'], { offline:!!edition });
  if (edition) browser.on('request', request => {
    if (/^https?:/.test(request.url())) errors.push('Unexpected ' + edition + ' request to ' + new URL(request.url()).origin);
  });
  try {
    // Offline macOS runs use the temporary profile's extension language.
    // Default Chrome locale tests still launch without a saved preference.
    const { worker, manifest } = await workerInfo(browser, edition && process.platform === 'darwin' ? 'en-US' : undefined);
    if (edition) {
      assert.ok(['standard', 'beta'].includes(edition));
      const { betaExtensionId } = await import('./beta-identity.js');
      assert.equal(manifest.version, process.argv[3]);
      assert.equal(manifest.id === betaExtensionId, edition === 'beta');
      const { checkInstalledPermissions } = require('./release-permissions.cjs');
      await checkInstalledPermissions(worker, edition);
    }
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await page.route(/^https?:/, route => {
      errors.push('Unexpected request to ' + new URL(route.request().url()).hostname);
      return route.abort();
    });
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await page.locator('html[lang=en] #replay-guide').waitFor();
    for (const venue of ['bulk', 'jupiter', 'gmtrade', 'phoenix', 'pacifica']) {
      await journey(page, venue, true);
    }
    await page.selectOption('#asset', 'BTC');
    page.once('dialog', dialog => dialog.accept());
    await page.locator('#language').click();
    await page.locator('html[lang=ja] #replay-guide').waitFor();
    assert.equal(await page.locator('#mode').inputValue(), 'demo');
    assert.equal(await page.locator('#venue').inputValue(), 'pacifica');
    assert.equal(await page.locator('#asset').inputValue(), 'BTC');
    const base = 'chrome-extension://' + manifest.id + '/dashboard.html';
    await page.goto(base + '?mode=demo&venue=phoenix&symbol=ETH&order=invalid&review=invalid#journal');
    await page.locator('.review-source').filter({ hasText: '架空の約定' }).waitFor();
    assert.equal(await page.locator('#venue').inputValue(), 'phoenix');
    assert.equal(await page.locator('#asset').inputValue(), 'ETH');
    // A user switching from a public dashboard must stay offline on reload.
    // Alphabetic tickers can now be discovered dynamically. An invalid
    // ticker keeps this public-mode transition offline until replay starts.
    await page.goto(base + '?venue=bulk&symbol=BAD%2FTICKER');
    await page.locator('#status').filter({ hasText: '銘柄コードを確認できません' }).waitFor();
    assert.equal(await page.locator('#asset').inputValue(), '');
    await page.locator('#mode').selectOption('demo');
    await page.locator('#replay-guide').waitFor();
    await page.reload();
    await page.locator('#replay-guide').waitFor();
    assert.equal(await page.locator('#asset').inputValue(), 'SOL');
    await page.setViewportSize({ width: 375, height: 820 });
    await journey(page, 'bulk', false);
    if (edition) {
      await page.locator('#save:enabled').click();
      await page.getByText('計画を保存しました。', { exact: true }).waitFor();
      await page.locator('nav [data-page=plans]').click();
      await page.locator('#plan-list').filter({ hasText: '800.00' }).waitFor();
      console.log('PASS fresh', edition, manifest.version, manifest.id, browser.browser().version());
    }
    assert.deepEqual(errors, []);
    console.log('PASS Offline replay from chart to similar trades and size comparison across all five venues, EN and JA');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
