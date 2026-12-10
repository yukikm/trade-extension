// Installed extension with bundled data. No pairing or network access.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');

(async () => {
  const browser = await launchInstalled('ja-JP');
  try {
    const { manifest, worker } = await workerInfo(browser);
    const page = await browser.newPage(), errors = [], requests = [];
    page.setDefaultTimeout(8000);
    page.on('pageerror', e => errors.push(e.message));
    await browser.route(/^https?:/, route => {
      requests.push(route.request().url());
      return route.abort();
    });
    for (const lang of ['ja', 'en']) {
      await worker.evaluate(language => chrome.storage.local.set({ 'perp-atlas/language': language }), lang);
      await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo&fixture=' + lang + '#journal');
      const journal = page.locator('#review-body');
      const sample = journal.locator('tr').filter({ hasText: /計画例付き|Sample plan/ });
      await sample.getByRole('button').press('Enter');
      const panel = journal.locator('.review-attribution');
      for (const [i, amount] of ['-$8.28', '+$4.79'].entries()) {
        const question = panel.locator('.ai-question').nth(i);
        await question.press('Enter');
        const example = panel.locator('.ai-result');
        await example.waitFor();
        const text = await example.innerText();
        assert.ok(text.includes(amount), text);
        assert.match(text, /通信なし|offline/);
        assert.match(text, /入口価格|Entry price/);
        if (lang === 'en') assert.doesNotMatch(text, /[ぁ-んァ-ン一-龯]/);
        await example.getByRole('button').press('Enter');
        assert.ok(await panel.locator('tbody tr').nth(2).locator('td').nth(i + 1)
          .evaluate(cell => cell === document.activeElement));
        await question.press('Escape');
        assert.equal(await example.count(), 0);
      }
      const guard = journal.locator('.guard-replay');
      await guard.locator(':scope > summary').press('Enter');
      await guard.locator('.ai-question').press('Enter');
      assert.match(await guard.locator('.ai-result').innerText(), /\$18\.89.*\$19\.71.*-\$0\.83/);
      await guard.locator('.ai-result button').click();
      const profits = await guard.locator('.guard-positions tbody tr').evaluateAll(rows => rows.map(r => r.cells[2].innerText));
      assert.ok(profits.length && profits.every(v => v.startsWith('+$')));
      await guard.locator('input[name="minutes"]').fill('10');
      assert.equal(await guard.locator('.ai-result').count(), 0);
      const detail = journal.locator('.loss-comparison');
      await detail.locator(':scope > summary').press('Enter');
      await detail.locator('[data-loss-comparison]').waitFor();
      await detail.locator('.ai-question').press('Enter');
      assert.match(await detail.locator('.ai-body').innerText(), /10件|10 losing trades/);
      assert.equal(await detail.locator('.ai-result').count(), 0);
      for (const [i, count] of [2, 4, 2].entries()) {
        await detail.locator('.review-tools button').nth(i).press('Enter');
        assert.equal(await detail.locator('[data-loss-comparison]').last().locator('tbody tr').count(), count);
      }
      for (const width of [375, 768, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await detail.evaluate(el => el.scrollWidth <= el.clientWidth &&
          document.documentElement.scrollWidth <= innerWidth), 'review width ' + width);
      }
    }
    assert.deepEqual(requests, []);
    assert.deepEqual(errors, []);
    console.log('PASS offline TP/SL examples, skipped profits, local follow-ups, language, keyboard and widths');
  } finally {
    await browser.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
