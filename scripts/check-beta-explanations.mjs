// Default mode builds an isolated HTTPS beta ZIP and mocks the explanation
// endpoint. --preview checks the release ZIP and hosted preflight only.
// Only --live sends one hosted size comparison on synthetic candles.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { betaExtensionId, betaExtensionOrigin, betaManifestKey } from './beta-identity.js';
import { exampleRequests, explanationSpec } from '../extension/explanation-contract.js';
import openSyntheticComparison from './explanation-browser.cjs';

const previewOnly = process.argv[2] === '--preview';
const live = previewOnly || process.argv[2] === '--live';
const origin = live ? process.env.PERP_ATLAS_TEST_ORIGIN : 'https://ai.example.org';
delete process.env.PERP_ATLAS_TEST_INVITE;
delete process.env.PERP_ATLAS_TEST_ORIGIN;
delete process.env.DEBUG;
const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
const archive = 'perp-atlas-' + version + '-beta.zip';

function prepare(temp) {
  // Build a reference archive in isolation, independent of the release file.
  for (const name of ['extension', 'package.json', 'scripts/beta-identity.js', 'scripts/package.js'])
    cpSync(join(root, name), join(temp, 'reference', name), { recursive: true });
  execFileSync(process.execPath, ['scripts/package.js', '--explanation-origin=' + origin],
    { cwd: join(temp, 'reference'), stdio: 'pipe' });
  const reference = join(temp, 'reference', 'dist', archive);
  const zip = live ? join(root, 'dist', archive) : reference;
  execFileSync('python3', ['-c', `
import sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as expected, zipfile.ZipFile(sys.argv[2]) as actual:
    if sorted(actual.namelist()) != sorted(expected.namelist()):
        sys.exit('Unexpected archive contents')
    for name in expected.namelist():
        if expected.read(name) != actual.read(name):
            sys.exit('Archive differs from the target build')
    actual.extractall(sys.argv[3])
`, reference, zip, join(temp, 'extension')], { stdio: 'pipe' });
  // The browser helper loads the extension/ directory adjacent to scripts/.
  const helper = join(temp, 'scripts/extension-browser.cjs');
  cpSync(join(root, 'scripts/extension-browser.cjs'), helper);
  return import(pathToFileURL(helper));
}

let stage = 'configuration';
async function run() {
  if (process.argv.length !== (live ? 3 : 2) || !origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin)) throw Error();
  mkdirSync(join(root, 'dist'), { recursive: true });
  const temp = mkdtempSync(join(root, 'dist', '.beta-https-'));
  let browser;
  try {
    stage = 'ZIP validation';
    const { launchInstalled, workerInfo } = await prepare(temp);
    stage = 'extension identity';
    browser = await launchInstalled('en-US', [], { offline: !live || previewOnly });
    const { worker, manifest } = await workerInfo(browser, 'en');
    assert.equal(manifest.id, betaExtensionId);
    const installed = await worker.evaluate(() => chrome.runtime.getManifest());
    assert.equal(installed.key, betaManifestKey);
    assert.ok(!installed.optional_host_permissions.includes(origin + '/*'));
    assert.ok(installed.host_permissions.includes(origin + '/*'));
    // Only allow one explicit, credential-free comparison of the known fixture.
    const payload = { ...exampleRequests()[0], locale: 'en' };
    assert.ok(explanationSpec(payload) && payload.scope === 'public' && payload.task === 'size_compare');
    const endpoint = origin + '/v2/public/explanations';
    await worker.evaluate(({ endpoint, live, previewOnly, payload }) => {
      const original = fetch;
      globalThis.checks = [];
      globalThis.fetch = async (url, init) => {
        const record = {};
        checks.push(record);
        if (previewOnly || !globalThis.armed || checks.length !== 1 || url !== endpoint ||
            init?.method !== 'POST' || init.credentials !== 'omit' || init.redirect !== 'error') throw Error();
        const headers = new Headers(init.headers);
        const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
        if ([...headers].length !== 2 || headers.get('content-type') !== 'application/json' ||
            !uuid.test(headers.get('x-request-id'))) throw Error();
        const sorted = value => JSON.stringify(Object.entries(value).sort());
        if (sorted(JSON.parse(init.body)) !== sorted(payload)) throw Error();
        const result = live ? await original(url, init) : Response.json({ explanation: {
          focus: 'compare_means', evidence: payload.facts.slice(1, 4), caveat: payload.limits[0], next: 'open_sample',
        } });
        record.status = result.status;
        return result;
      };
    }, { endpoint, live, previewOnly, payload });
    stage = 'synthetic dashboard';
    const errors = [];
    const page = await openSyntheticComparison(browser, { worker, manifest }, errors, origin + '/*', 20000);
    await page.locator('#signalMode').selectOption('similar');
    const box = page.locator('#explain-size');
    const ask = box.locator('.ai-question');
    await ask.waitFor();
    assert.ok(await ask.getAttribute('aria-describedby'));
    await ask.evaluate(button => button.click());
    assert.equal(await ask.getAttribute('aria-expanded'), 'false');
    assert.deepEqual(await worker.evaluate(() => checks), []);
    if (previewOnly) {
      stage = 'public comparison preflight';
      const response = await fetch(endpoint, {
        method: 'OPTIONS', redirect: 'error', signal: AbortSignal.timeout(9000),
        headers: { Origin: betaExtensionOrigin, 'Access-Control-Request-Method': 'POST',
          'Access-Control-Request-Headers': 'content-type,x-request-id' },
      });
      assert.equal(response.status, 204);
      assert.equal(response.headers.get('access-control-allow-origin'), betaExtensionOrigin);
      assert.match(response.headers.get('access-control-allow-methods'), /\bPOST\b/);
    } else {
      stage = 'one-click comparison';
      await worker.evaluate(() => { globalThis.armed = true; });
      await ask.click();
      await box.locator('.ai-result').waitFor();
      assert.equal(await box.locator('input, .ai-pairing').count(), 0);
      assert.doesNotMatch(await box.innerText(), /remaining allowance|Generate this explanation/i);
      await box.locator('.ai-result button').click();
    }
    assert.deepEqual(await worker.evaluate(() => checks), previewOnly ? [] : [{ status: 200 }]);
    assert.equal(errors.length, 0);
    console.log(previewOnly ? 'PASS hosted beta ZIP · stable Chrome ID and public preflight without generation'
      : 'PASS ' + (live ? 'live' : 'offline') + ' HTTPS beta ZIP · stable Chrome ID, one-click size comparison without pairing or quota');
  } finally {
    await browser?.close();
    rmSync(temp, { recursive: true, force: true });
  }
}

// Playwright's raw exception can include a field value or a request URL.
run().catch(() => {
  console.error('HTTPS beta check failed during ' + stage + '.');
  process.exitCode = 1;
});
