// Exercise the release file itself with no server, sibling assets or extensions.
import assert from 'node:assert/strict';
import { copyFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { launchOptions } from './extension-browser.cjs';

const { version } = JSON.parse(await readFile(new URL('../package.json', import.meta.url)));
const file = new URL('../dist/perp-atlas-' + version + '-demo.html', import.meta.url);
const folder = await mkdtemp(join(tmpdir(), 'atlas-offline-'));
let browser;
try {
  const copy = pathToFileURL(join(folder, 'Perp Atlas 体験版.html'));
  await copyFile(file, copy);
  const memory = process.argv.includes('--memory');
  const url = memory ? new URL('http://localhost:8737/demo.html') : copy;
  browser = await chromium.launch(launchOptions(false));
  const page = await browser.newPage({ locale: 'en-US', offline: true });
  page.setDefaultTimeout(8000);
  if (memory) {
    const body = await readFile(copy);
    await page.route('**/*', route => {
      const request = route.request();
      if (request.resourceType() === 'document' && request.url().split(/[?#]/)[0] === url.href)
        return route.fulfill({contentType:'text/html',body});
      return route.abort();
    });
  }
  const errors = [], requests = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', msg => { if (msg.type() === 'error') errors.push(msg.text()); });
  page.on('request', request => {
    if (request.resourceType() !== 'document' || request.url().split(/[?#]/)[0] !== url.href)
      requests.push(request.url());
  });
  await page.goto(url.href);
  await page.locator('html[lang=en] #save:enabled').waitFor();
  assert.match(await page.locator('meta[http-equiv="Content-Security-Policy"]').getAttribute('content'), /connect-src 'none'/);
  assert.deepEqual(await page.locator('.overview strong').allTextContents(), ['$18.89', '-$11.09', '$3.22']);
  const fundamentals = page.locator('#fundamentals');
  await fundamentals.locator('.fund-host > summary').click();
  await fundamentals.locator('[value=close]').click();
  await fundamentals.locator('.fund-search').click();
  await fundamentals.locator('.fund-preview').click();
  await fundamentals.locator('.fund-submit').click();
  assert.match(await fundamentals.locator('.fund-analysis').innerText(), /Mixed/);
  assert.equal(await fundamentals.locator('a').count(), 0);
  await page.locator('#add-asset').click();
  await page.locator('#asset-code').fill('future.v2');
  await page.locator('#asset-code').press('Enter');
  await page.locator('#save:enabled').waitFor();
  assert.equal(await page.locator('#ticket-symbol').innerText(), 'FUTURE.V2-PERP');
  assert.equal(await fundamentals.locator('.fund-analysis').count(), 0);
  for (const venue of ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']) {
    await page.selectOption('#venue', venue);
    for (const asset of ['SOL', 'BTC', 'ETH']) {
      await page.selectOption('#asset', asset);
      await page.locator('#save:enabled').waitFor();
      assert.equal(await page.locator('#ticket-symbol').innerText(), asset + '-PERP');
      assert.match(await page.locator('#status').innerText(), /Synthetic market and fills/);
      const selected = await page.locator('#selected').innerText();
      await page.locator('#chart [role=slider]').press('ArrowLeft');
      assert.notEqual(await page.locator('#selected').innerText(), selected);
      await page.locator('#similar').click();
      assert.equal(await page.getByRole('combobox', { name: 'Selected candle', exact: true }).inputValue(), 'on');
      await page.locator('[data-page=analysis]').click();
      await page.locator('#save:enabled').waitFor();
    }
  }
  await page.selectOption('#venue', 'bulk');
  await page.selectOption('#asset', 'SOL');
  await page.fill('#compareNotional', '620');
  await page.locator('#save:enabled').click();
  await page.getByText('Plan saved.', { exact: true }).waitFor();
  await page.locator('[data-page=plans]').click();
  await page.locator('#plan-list').filter({ hasText: '620.00' }).waitFor();
  page.once('dialog', dialog => dialog.accept());
  await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
  await page.locator('html[lang=ja] #plan-list').filter({ hasText: '620.00' }).waitFor();
  // Exchange URL parameters must not select the public mode or a real account.
  await page.goto(url.href + '?mode=live&venue=bulk&symbol=SOL&order=bad&review=bad#journal');
  await page.locator('details.guard-replay > summary').click();
  const result = page.locator('table[data-guard-stats] tbody tr').last();
  assert.match(await result.innerText(), /18\.89.*19\.71.*3\.96/);
  assert.equal(await page.locator('#mode').inputValue(), 'demo');
  assert.equal(await page.locator('#mode option[value=live]').count(), 0);
  assert.equal(await page.locator('#ai-settings').isVisible(), false);
  const assistance = page.locator('#assistance-settings');
  await assistance.locator(':scope > summary').click();
  for (const feature of ['direction','size','behavior','news','chat','pause']) {
    await assistance.locator('select').selectOption(feature);
    await assistance.getByRole('button',{name:/送信せずに例を見る|Preview an offline example/}).click();
    assert.equal(JSON.parse(await assistance.locator('pre').innerText()).task,feature);
    assert.equal(await assistance.locator('input[type="checkbox"]').first().isDisabled(),true);
    assert.equal(await assistance.getByRole('button',{name:/同意して送信|Confirm and send/}).count(),0);
  }
  assert.deepEqual(requests, []);
  assert.deepEqual(errors, []);
  console.log('PASS portable HTML ('+(memory?'in-memory document':'file URL')+') · 15 markets · offline review, local plan, EN/JA, no subrequests');
} finally {
  await browser?.close();
  await rm(folder, { recursive: true, force: true });
}
