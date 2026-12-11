// Default mode builds an isolated HTTPS beta ZIP and mocks the explanation
// endpoint. --preview uses a matching release ZIP and a real invitation but
// blocks generation. Only --live spends one standard request on synthetic candles.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { betaExtensionId, betaManifestKey } from './beta-identity.js';
import { explanationSpec } from '../extension/explanation-contract.js';
import openSyntheticComparison from './explanation-browser.cjs';

const previewOnly = process.argv[2] === '--preview';
const live = previewOnly || process.argv[2] === '--live';
const origin = live ? process.env.PERP_ATLAS_TEST_ORIGIN : 'https://ai.example.org';
const invite = live ? process.env.PERP_ATLAS_TEST_INVITE : randomUUID();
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
  if (process.argv.length !== (live ? 3 : 2) || !origin || !/^https:\/\/[a-z0-9.-]+$/.test(origin) ||
      !invite || /^sk-/i.test(invite) || !/^[A-Za-z0-9_-]{32,128}$/.test(invite)) throw Error();
  mkdirSync(join(root, 'dist'), { recursive: true });
  const temp = mkdtempSync(join(root, 'dist', '.beta-https-'));
  let browser, disconnect;
  try {
    stage = 'ZIP validation';
    const { launchInstalled, workerInfo } = await prepare(temp);
    stage = 'extension identity';
    const args = live ? [] : ['--host-resolver-rules=MAP * ~NOTFOUND'];
    browser = await launchInstalled('en-US', args);
    const { worker, manifest } = await workerInfo(browser);
    assert.equal(manifest.id, betaExtensionId);
    const installed = await worker.evaluate(() => chrome.runtime.getManifest());
    assert.equal(installed.key, betaManifestKey);
    assert.ok(installed.optional_host_permissions.includes(origin + '/*'));
    assert.ok(!installed.host_permissions.includes(origin + '/*'));
    // Never send the invite to a host inferred from a ZIP or page. Only allow
    // the exact routes, in order, and at most one explanation request.
    await worker.evaluate(({ origin, live, previewOnly }) => {
      const original = fetch;
      const routes = previewOnly ? ['pair', 'unpair'] : ['pair', 'quota', 'explanations', 'unpair'];
      const remaining = { standard: 10, detail: 2 };
      globalThis.checks = [];
      globalThis.fetch = async (url, init) => {
        const route = checks.length && url === origin + '/v2/unpair' ? 'unpair' : routes[checks.length];
        if (!route || url !== origin + '/v2/' + route) throw Error();
        const record = { route };
        checks.push(record);
        if (route === 'explanations') {
          record.preview = JSON.parse(init.body);
          if (JSON.stringify(Object.entries(record.preview).sort()) !== globalThis.approvedPreview) throw Error();
        }
        const mock = () => {
          if (route === 'pair') return { token: 'a'.repeat(43), expiresAt: Date.now() + 60000, remaining };
          if (route === 'quota') return { remaining };
          if (route === 'unpair') return { revoked: true };
          const { facts, limits } = record.preview;
          return { explanation: { focus: 'compare_means', evidence: facts.slice(1, 4),
            caveat: limits[0], next: 'open_sample' }, remaining: { standard: 9, detail: 2 } };
        };
        const result = live ? await original(url, init) : Response.json(mock());
        record.status = result.status;
        return result;
      };
    }, { origin, live, previewOnly });
    stage = 'synthetic dashboard';
    const errors = [];
    const page = await openSyntheticComparison(browser, { worker, manifest }, errors, origin + '/*', 20000);
    const settings = page.locator('#ai-settings');
    await settings.locator('summary').click();
    stage = 'pairing';
    await settings.locator('input').fill(invite);
    await settings.getByRole('button', { name: 'Connect', exact: true }).click();
    disconnect = settings.getByRole('button', { name: 'Disconnect' });
    await disconnect.waitFor();
    stage = 'consent preview';
    await page.locator('#signalMode').selectOption('similar');
    const box = page.locator('#explain-size');
    await box.locator('.ai-question').click();
    const allowance = box.getByRole('button', { name: 'Check remaining allowance' });
    await allowance.waitFor();
    if (!previewOnly) await allowance.click();
    const submit = box.getByRole('button', { name: 'Generate this explanation' });
    await box.locator('pre').waitFor({ state: 'attached' });
    const payload = JSON.parse(await box.locator('pre').textContent());
    assert.ok(explanationSpec(payload) && payload.scope === 'public' && payload.task === 'size_compare');
    if (previewOnly) {
      assert.ok(!await submit.count() || await submit.isDisabled());
      await box.locator('.ai-question').press('Escape');
    } else {
      assert.ok(await submit.isDisabled());
      await box.locator('input').check();
      assert.equal(await worker.evaluate(preview => {
        globalThis.approvedPreview = JSON.stringify(Object.entries(preview).sort());
        return checks.length;
      }, payload), 2);
      stage = 'explanation';
      await submit.click();
      await box.locator('.ai-result').waitFor();
      await box.locator('.ai-result button').click();
    }
    stage = 'disconnect';
    await disconnect.click();
    await settings.getByText('Disconnected.', { exact: true }).waitFor();
    disconnect = null;
    const records = await worker.evaluate(() => checks);
    assert.deepEqual(records, [{ route: 'pair', status: 200 },
      ...previewOnly ? [] : [{ route: 'quota', status: 200 }, { route: 'explanations', status: 200, preview: payload }], { route: 'unpair', status: 200 }]);
    assert.equal(errors.length, 0);
    console.log(previewOnly ? 'PASS hosted beta ZIP · stable Chrome ID, pairing, preview and disconnect without generation'
      : 'PASS ' + (live ? 'live' : 'offline') + ' HTTPS beta ZIP · stable Chrome ID, pairing, consent, size comparison and disconnect');
  } finally {
    try {
      if (await disconnect?.isVisible()) {
        await disconnect.click({ timeout: 2000 });
        await disconnect.waitFor({ state: 'hidden', timeout: 3500 });
      }
    } finally {
      await browser?.close();
      rmSync(temp, { recursive: true, force: true });
    }
  }
}

// Playwright's raw exception can include a field value or a request URL.
run().catch(() => {
  console.error('HTTPS beta check failed during ' + stage + '.');
  process.exitCode = 1;
});
