// Reuse the disposable profile and stub Responses API from check-explanations.
const assert = require('node:assert/strict');

module.exports = async function checkPersonalReview(page, calls) {
  const events = [];
  for (let round = 0; round < 12; round++) {
    for (const net of [-2, -2, round < 6 ? -5 : -1, 1]) {
      const fill = { type: 'fill', account: 'synthetic-private-account', symbol: 'SOL',
        venue: 'bulk', quantity: '1', fee: '0' };
      const id = events.length, time = Date.UTC(2026, 10, 1) + id * 60000;
      events.push({ ...fill, id: 'open-' + id, time, price: 100, side: 'buy' },
        { ...fill, id: 'close-' + id, time: time + 60000, price: 100 + net, side: 'sell' });
    }
  }
  const baseline = calls.length;
  await page.locator('nav [data-page="journal"]').click();
  await page.getByLabel('Normalized history JSON').setInputFiles({
    name: 'synthetic.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ version: 1, startsFlat: true, events })),
  });
  const panel = page.locator('#review-body .loss-comparison');
  await panel.locator(':scope > summary').press('Enter');
  await panel.locator('.ai-question').click();
  await panel.getByRole('button', {name:'Check remaining allowance'}).click();
  const generate = panel.getByRole('button', { name: 'Generate this explanation' });
  await generate.waitFor();
  assert.ok(await generate.isDisabled());
  assert.equal(await panel.getByRole('checkbox').count(), 1);
  await panel.getByRole('checkbox', { name: /personal trade categories/ }).check();
  assert.equal(calls.length, baseline);
  const payload = JSON.parse(await panel.locator('pre').textContent());
  assert.deepEqual(payload, {
    version: 2, locale: 'en', scope: 'personal', task: 'history_compare', basis: 'loss_streak',
    facts: ['after_10_29', 'control_10_29', 'loss_larger', 'period_reversal', 'median_larger', 'comparable_size'],
    limits: ['periods_disagree'],
  });
  // A local write can finish while its index is still rebuilding. This tab
  // gets no storage event, and the previous consent must no longer work.
  const saved = await page.evaluate(async () => {
    const { historyRevisionKey } = await import('./review-history.js');
    const raw = localStorage.getItem(historyRevisionKey);
    localStorage.removeItem(historyRevisionKey);
    return raw;
  });
  await generate.click();
  await panel.getByText('Conditions changed. Reopen the question.').waitFor();
  assert.equal(calls.length, baseline, 'a deleted ledger must not be submitted');
  await page.evaluate(async raw => {
    const { historyRevisionKey } = await import('./review-history.js');
    localStorage.setItem(historyRevisionKey, raw);
  }, saved);
  await panel.locator('.ai-question').click();
  await panel.getByRole('button', {name:'Check remaining allowance'}).click();
  await panel.getByRole('checkbox', { name: /personal trade categories/ }).check();
  await generate.click();
  const result = panel.locator('.ai-result');
  await result.waitFor();
  assert.deepEqual(calls.slice(baseline), [payload]);
  assert.match(await result.innerText(), /Median losing trade -\$3\.00 \/ -\$2\.00/);
  assert.match(await result.innerText(), /direction reverses/);
  await result.getByRole('button', { name: 'Compare periods' }).click();
  const rows = panel.locator('[data-loss-comparison]').last().locator('tbody tr');
  assert.equal(await rows.count(), 4);
  assert.match(await rows.first().innerText(), /-\$5\.00/);
  assert.match(await rows.nth(2).innerText(), /-\$1\.00/);
  await panel.getByLabel('Consecutive losses').selectOption('5');
  assert.equal(await result.count(), 0);
  assert.equal(calls.length, baseline + 1, 'follow-ups and filter changes are local');
  await page.locator('nav [data-page="analysis"]').click();
};
