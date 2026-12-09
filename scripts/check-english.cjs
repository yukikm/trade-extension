// Exercise real extension pages with a clean profile and synthetic data only.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');

async function checkEnglish(page) {
  const leftovers = await page.evaluate(() => {
    const labels = [document.title];
    for (const node of document.querySelectorAll('body *:not(#language,script,style)')) {
      for (const child of node.childNodes) if (child.nodeType === 3) labels.push(child.data);
      for (const name of ['title', 'placeholder', 'aria-label']) labels.push(node.getAttribute(name));
    }
    return Array.from(new Set(labels.filter(value => value && /[ぁ-んァ-ヶ一-龥]/.test(value))));
  });
  assert.deepEqual(leftovers, [], 'Untranslated content in ' + page.url());
}

async function changeLanguage(page, target) {
  page.once('dialog', dialog => dialog.accept());
  await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
  await page.locator('html[lang="' + target + '"] #save:enabled').waitFor({ state: 'attached' });
}

const storedPlans = page => page.evaluate(async () => (await import('./storage.js')).allPlans());

(async () => {
  const context = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const errors = [];
    context.setDefaultTimeout(8000);
    context.on('weberror', event => errors.push(event.error().message));
    await context.route(/^https?:/, route => route.abort());
    const { manifest } = await workerInfo(context);
    const url = 'chrome-extension://' + manifest.id + '/dashboard.html?mode=demo';
    const page = await context.newPage();
    await page.goto(url);
    await page.locator('html[lang="en"] #save:enabled').waitFor();
    assert.equal(await page.locator('#language').innerText(), '日本語');
    const totals = () => page.locator('.overview strong').allTextContents();
    const initial = await totals();
    assert.deepEqual(initial, ['$18.89', '-$11.09', '$3.22']);
    await checkEnglish(page);
    for (const width of [320, 375, 768, 1280]) {
      await page.setViewportSize({ width, height: 920 });
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px');
    }
    await page.locator('#signalMode').selectOption('similar');
    await page.locator('#save:enabled').click();
    await page.getByText('Plan saved.', { exact: true }).waitFor();
    await checkEnglish(page);
    await page.locator('nav [data-page="journal"]').click();
    await page.locator('.review-streaks > summary').press('Enter');
    const rows = page.locator('[data-streak-stats] tbody tr');
    await rows.first().getByRole('button').click();
    assert.match(await rows.first().innerText(), /\+\$15\.37/);
    await page.locator('.streak-positions button').first().click();
    await page.locator('.review-detail').waitFor();
    await checkEnglish(page);
    await page.locator('nav [data-page="plans"]').click();
    await page.locator('.plan-similar').waitFor();
    await checkEnglish(page);
    const original = await storedPlans(page);
    assert.equal(original.length, 1);
    page.once('dialog', dialog => dialog.dismiss());
    await page.locator('#language').click();
    assert.equal(await page.locator('html').getAttribute('lang'), 'en');
    await changeLanguage(page, 'ja');
    await page.getByText('保存した計画', { exact: true }).first().waitFor();
    assert.deepEqual(await storedPlans(page), original);
    const next = await context.newPage();
    await next.goto(url);
    await next.locator('html[lang="ja"] #save:enabled').waitFor();
    assert.deepEqual(await next.locator('.overview strong').allTextContents(), initial);
    await next.locator('#thresholdPct').fill('100');
    await next.locator('#holdMinutes').selectOption('60');
    await next.locator('details').filter({ has: next.locator('#dailyPnl') }).locator('summary').click();
    await next.locator('#dailyPnl').fill('15');
    await next.locator('#save:enabled').click();
    await next.getByText('計画を保存しました。', { exact: true }).waitFor();
    const both = await storedPlans(next);
    assert.equal(both.length, 2);
    await next.locator('nav [data-page="plans"]').click();
    await changeLanguage(next, 'en');
    await next.locator('#plan-count').filter({ hasText: '2 plans' }).waitFor();
    assert.deepEqual(await storedPlans(next), both);
    await checkEnglish(next);
    assert.deepEqual(errors, []);
    console.log('PASS English dashboard, review, saved plans and language switching');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
