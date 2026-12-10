import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { createPublicKey } from 'node:crypto';
import { betaExtensionOrigin, betaManifestKey } from '../scripts/beta-identity.js';

test('direct packaging rejects unsafe inputs before replacing a previous ZIP', t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = join(root, 'extension');
  for (const dir of [files, join(root, 'scripts'), join(root, 'dist')]) mkdirSync(dir);
  copyFileSync(new URL('../scripts/package.js', import.meta.url), join(root, 'scripts/package.js'));
  copyFileSync(new URL('../scripts/beta-identity.js', import.meta.url), join(root, 'scripts/beta-identity.js'));
  writeFileSync(join(root, 'package.json'), JSON.stringify({ type: 'module', version: '0.18.0' }));
  const archive = join(root, 'dist/perp-atlas-0.18.0.zip');
  writeFileSync(archive, 'previous build');
  const manifest = join(files, 'manifest.json');
  const reject = message => {
    const result = spawnSync(process.execPath, ['scripts/package.js'], { cwd: root, encoding: 'utf8' });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, message);
    assert.equal(readFileSync(archive, 'utf8'), 'previous build');
  };
  writeFileSync(manifest, JSON.stringify({ version: '0.17.0' }));
  reject(/identical numeric/);
  writeFileSync(manifest, JSON.stringify({ version: '0.18.0' }));
  for (const path of ['.env', 'api-key.json', 'unexpected.js']) {
    const target = join(files, path);
    if (path.endsWith('.js')) symlinkSync('../package.json', target);
    else writeFileSync(target, 'fixture');
    reject(/Unsafe extension path/);
    rmSync(target);
  }
});

test('a beta build pins exactly one HTTPS explanation host without changing the local extension', t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-explanation-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['extension', 'scripts']) mkdirSync(join(root, dir));
  for (const file of ['scripts/package.js', 'scripts/beta-identity.js', 'package.json', 'extension/manifest.json', 'extension/explanation-endpoint.js'])
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
  const run = origin => spawnSync(process.execPath, ['scripts/package.js', '--explanation-origin=' + origin],
    { cwd: root, encoding: 'utf8' });
  for (const origin of ['http://example.org', 'https://*.example.org', 'https://example.org/v2',
    'https://user@example.org', 'https://example.org?x', 'https://example.org:8443'])
    assert.notEqual(run(origin).status, 0);
  const result = run('https://ai.example.org');
  assert.equal(result.status, 0, result.stderr);
  const zip = result.stdout.trim();
  assert.match(zip, /-beta\.zip$/);
  const check = spawnSync('python3', ['-c', `
import sys, json, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
  assert sorted(z.namelist()) == ['explanation-endpoint.js', 'manifest.json']
  print(json.dumps([json.loads(z.read('manifest.json')), z.read('explanation-endpoint.js').decode()]))
`, zip], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const [manifest, endpoint] = JSON.parse(check.stdout);
  const local = JSON.parse(readFileSync(join(root, 'extension/manifest.json')));
  assert.equal(local.key, undefined);
  assert.equal(manifest.key, betaManifestKey);
  const publicKey = createPublicKey({ key: Buffer.from(manifest.key, 'base64'), type: 'spki', format: 'der' });
  assert.equal(publicKey.asymmetricKeyType, 'rsa');
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(betaExtensionOrigin, 'chrome-extension://dcnbapmnclcjlbmlgbkikbfjoepcgoga');
  assert.deepEqual(manifest.optional_host_permissions, [...local.optional_host_permissions, 'https://ai.example.org/*']);
  assert.deepEqual(manifest.host_permissions, local.host_permissions);
  assert.equal(endpoint, 'export const explanationOrigin = "https://ai.example.org";');
  assert.match(readFileSync(join(root, 'extension/explanation-endpoint.js'), 'utf8'), /127\.0\.0\.1/);
});

test('code-only Worker updates preserve remote secrets and ambiguous local invites fail closed', t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-worker-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'server', 'extension', 'node_modules/wrangler/bin', 'home'])
    mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['package.json', 'scripts/worker.mjs', 'scripts/beta-identity.js', 'server/explanation-model.js',
    'server/market-data.js', 'extension/explanation-contract.js', 'extension/spot-series.js'])
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
  // Only this stub is installed in the disposable project. No Cloudflare credentials or network.
  writeFileSync(join(root, 'node_modules/wrangler/bin/wrangler.js'), `
    console.log(JSON.stringify({ args: process.argv.slice(2),
      inherited: Object.keys(process.env).filter(k => /^(OPENAI_|COINGECKO_|PERP_ATLAS_|EXPLANATIONS_)/.test(k)) }));
  `);
  const home = join(root, 'home');
  const run = (...args) => spawnSync(process.execPath, [join(root, 'scripts/worker.mjs'), ...args], {
    cwd: home, encoding: 'utf8', env: { HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'test-only',
      COINGECKO_PRO_API_KEY: 'test-only', COINGECKO_DEMO_API_KEY: 'test-only', EXPLANATIONS_PAIRING_CODE: 'test-only' },
  });
  const deployed = run('deploy-code');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(JSON.parse(deployed.stdout), {
    args: ['deploy', '--config', 'server/worker/wrangler.jsonc', '--keep-vars'], inherited: [],
  });
  assert.equal(run('invite', 'test').status, 0);
  const invite = join(home, '.perp-atlas/worker-invites/test.json');
  const row = readFileSync(invite, 'utf8');
  writeFileSync(invite, '{"code":"ambiguous",' + row.slice(1));
  const rejected = run('deploy');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Invalid invitation file/);
  assert.equal(rejected.stdout, '');
  assert.ok(!rejected.stderr.includes(JSON.parse(row).code));
});
