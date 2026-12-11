// Exercise Chrome's actual extension port, loopback HTTP, pairing and aborts.
// The exchange and Responses API are both replaced with synthetic fixtures.
const assert = require('node:assert/strict');
const { once } = require('node:events');
const { randomUUID } = require('node:crypto');
const { launchInstalled, workerInfo, pauseUntil } = require('./extension-browser.cjs');

(async () => {
  const { createMarketServer } = await import('../server/market-api.js');
  const { explanationSpec } = await import('../extension/explanation-contract.js');
  const calls = [], errors = [];
  let hold = false, aborted = 0;
  const pairingCode = randomUUID();
  const server = createMarketServer({
    pairingCode, explanationsEnabled: true, modelKey: 'fixture',
    fetcher: async (url, init) => {
      assert.equal(url, 'https://api.openai.com/v1/responses');
      const input = JSON.parse(JSON.parse(init.body).input);
      const spec = explanationSpec(input);
      calls.push(input);
      if (hold) {
        await once(init.signal, 'abort');
        aborted++;
        throw init.signal.reason;
      }
      const output = { focus: spec.focus[1], evidence: spec.required, caveat: spec.caveat[0],
        next: spec.detail ? spec.next.slice(0, 2) : spec.next[0] };
      return Response.json({ status: 'completed', output: [{ type: 'message', role: 'assistant',
        status: 'completed', content: [{ type: 'output_text', text: JSON.stringify(output) }] }] });
    },
  });
  // Use a free port in tests even if the developer's own API is running.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  let browser;
  try {
    browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1']);
    const { worker, manifest } = await workerInfo(browser, 'en');
    await worker.evaluate(port => {
      const original = fetch;
      globalThis.fetch = (url, init) => {
        if (!url.startsWith('http://127.0.0.1:8787/v2/')) throw Error('Unexpected worker destination');
        return original(url.replace(':8787/', ':' + port + '/'), init);
      };
    }, server.address().port);
    const page = await require('./explanation-browser.cjs')(browser, { worker, manifest }, errors, 'http://127.0.0.1/*');
    const settings = page.locator('#ai-settings');
    await settings.locator('summary').click();
    await settings.locator('input').fill(pairingCode);
    await settings.getByRole('button', { name: 'Connect', exact: true }).click();
    await settings.getByRole('button', { name: 'Disconnect' }).waitFor().catch(async e => { console.error(await settings.innerText(), errors); throw e; });
    await page.locator('#signalMode').selectOption('similar');
    const box = page.locator('#explain-size');
    const ask = box.locator('.ai-question');
    const consent = box.locator('input');
    const submit = box.getByRole('button', { name: 'Generate this explanation' });
    await ask.click();
    await box.getByRole('button', {name:'Check remaining allowance'}).click();
    await consent.waitFor();
    assert.ok(await submit.isDisabled());
    await consent.check();
    assert.equal(calls.length, 0);
    await ask.press('Escape');
    assert.ok(await ask.evaluate(node => node === document.activeElement));
    await ask.click();
    await box.getByRole('button', {name:'Check remaining allowance'}).click();
    await consent.check();
    assert.equal(calls.length, 0);
    // A throttled background tab can resume after the UTC allowance reset
    // before its timer runs. Never reuse yesterday's preview or consent.
    await page.evaluate(() => {
      globalThis.originalNow = Date.now;
      Date.now = () => originalNow() + 86_400_000;
    });
    await submit.click();
    await box.getByText('Conditions changed. Reopen the question.').waitFor();
    await page.evaluate(() => {
      Date.now = globalThis.originalNow;
      delete globalThis.originalNow;
    });
    assert.equal(calls.length, 0);
    await ask.click();
    await box.getByRole('button', {name:'Check remaining allowance'}).click();
    await consent.check();
    const payload = JSON.parse(await box.locator('pre').textContent());
    await submit.click();
    await box.locator('.ai-result').waitFor();
    assert.deepEqual(calls, [payload]);
    await box.locator('.ai-result button').click();
    assert.equal(calls.length, 1);
    await page.locator('#compareNotional').fill('370');
    assert.equal(await box.locator('.ai-result').count(), 0);
    assert.match(await box.innerText(), /Conditions changed/);
    hold = true;
    await ask.click();
    await box.getByRole('button', {name:'Check remaining allowance'}).click();
    await consent.check();
    await submit.click();
    await pauseUntil(() => calls.length === 2);
    await page.locator('#notional').fill('1247');
    await pauseUntil(() => aborted === 1);
    assert.equal(await box.locator('.ai-result').count(), 0);
    // A mixed comparison has two distinct, non-persistent consents.
    await page.evaluate(async () => {
      const { bindExplanationHistory, mountExplanation } = await import('./explanation-ui.js');
      const { writeReviewHistory } = await import('./click-history.js');
      const { exampleRequests } = await import('./explanation-contract.js');
      const host = document.createElement('div');
      host.id = 'mixed-fixture';
      document.querySelector('main').append(host);
      const history = { revision: crypto.randomUUID(), version: 1, startsFlat: true, events: [] };
      await writeReviewHistory(history);
      bindExplanationHistory(host, history);
      mountExplanation(host, { question: 'Compare both', input: { ...exampleRequests()[3], locale: 'en' }, local: 'Local results',
        source: 'Fixture', caveat: 'Different populations', replay: false, render: () => 'Verified' });
    });
    const mixed = page.locator('#mixed-fixture');
    await mixed.locator('.ai-question').click();
    await mixed.getByRole('button', {name:'Check remaining allowance'}).click();
    await mixed.locator('input').first().check();
    assert.ok(await mixed.locator('.primary').isDisabled());
    await mixed.locator('input').last().check();
    assert.ok(await mixed.locator('.primary').isEnabled());
    await mixed.locator('.primary').click();
    await pauseUntil(() => calls.length === 3);
    await mixed.locator('input').last().click();
    await pauseUntil(() => aborted === 2);
    hold = false;
    await require('./check-personal-review.cjs')(page, calls);
    await settings.getByRole('button', { name: 'Disconnect' }).click();
    await settings.locator('input').waitFor();
    assert.equal(await worker.evaluate(async () => Boolean((await chrome.storage.session.get('perp-atlas/explanation-session'))['perp-atlas/explanation-session'])), false);
    assert.deepEqual(errors, []);
    console.log('PASS installed pairing, consent, exact preview, evidence, cancellation, stale results and unpair');
  } finally {
    await browser?.close();
    server.closeAllConnections();
    server.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
