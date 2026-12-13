import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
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

function packageFixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'atlas-explanation-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['extension', 'scripts']) mkdirSync(join(root, dir));
  for (const file of ['scripts/package.js', 'scripts/beta-identity.js', 'package.json', 'extension/manifest.json',
    'extension/explanation-endpoint.js', 'extension/fundamentals-endpoint.js'])
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
  return root;
}

test('both release ZIPs have reproducible bytes and regular file metadata', t => {
  const root = packageFixture(t);
  const source = join(root, 'extension');
  mkdirSync(join(source, 'icons'));
  writeFileSync(join(source, 'icons/test.png'), Buffer.from([0, 255, 13, 10]));
  const files = ['manifest.json', 'explanation-endpoint.js', 'fundamentals-endpoint.js', 'icons/test.png'];
  const build = (args, tz) => {
    const result = spawnSync(process.execPath, ['scripts/package.js', ...args],
      { cwd: root, encoding: 'utf8', env: { ...process.env, TZ: tz } });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const editions = [[], ['--explanation-origin=https://ai.example.org']];
  const originals = editions.map(args => readFileSync(build(args, 'UTC')));
  for (const file of files) {
    chmodSync(join(source, file), 0o700);
    utimesSync(join(source, file), 946684800, 946684800);
  }
  for (const [index, args] of editions.entries()) {
    const zip = build(args, 'Asia/Tokyo');
    assert.deepEqual(readFileSync(zip), originals[index]);
    const check = spawnSync('python3', ['-c', `
import pathlib, stat, sys, zipfile
with zipfile.ZipFile(sys.argv[1]) as z:
    assert z.namelist() == sorted(sys.argv[2:])
    assert z.read('icons/test.png') == pathlib.Path('extension/icons/test.png').read_bytes()
    for entry in z.infolist():
        assert entry.date_time == (1980, 1, 1, 0, 0, 0)
        assert entry.create_system == 3
        assert entry.external_attr >> 16 == stat.S_IFREG | 0o644
`, zip, ...files], { cwd: root, encoding: 'utf8' });
    assert.equal(check.status, 0, check.stderr);
  }
});

test('a beta build pins exactly one HTTPS explanation host without changing the local extension', t => {
  const root = packageFixture(t);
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
  assert sorted(z.namelist()) == ['explanation-endpoint.js', 'fundamentals-endpoint.js', 'manifest.json']
  print(json.dumps([json.loads(z.read('manifest.json')), z.read('explanation-endpoint.js').decode(), z.read('fundamentals-endpoint.js').decode()]))
`, zip], { encoding: 'utf8' });
  assert.equal(check.status, 0, check.stderr);
  const [manifest, endpoint, fundamentals] = JSON.parse(check.stdout);
  const local = JSON.parse(readFileSync(join(root, 'extension/manifest.json')));
  assert.equal(local.key, undefined);
  assert.equal(manifest.key, betaManifestKey);
  const publicKey = createPublicKey({ key: Buffer.from(manifest.key, 'base64'), type: 'spki', format: 'der' });
  assert.equal(publicKey.asymmetricKeyType, 'rsa');
  assert.equal(publicKey.asymmetricKeyDetails.modulusLength, 2048);
  assert.equal(betaExtensionOrigin, 'chrome-extension://dcnbapmnclcjlbmlgbkikbfjoepcgoga');
  assert.deepEqual(manifest.optional_host_permissions, local.optional_host_permissions);
  assert.deepEqual(manifest.host_permissions, [...local.host_permissions, 'https://ai.example.org/*']);
  assert.equal(fundamentals, 'export const publicFundamentals = true;');
  assert.match(readFileSync(join(root, 'extension/fundamentals-endpoint.js'), 'utf8'), /publicFundamentals = false/);
  assert.equal(endpoint, 'export const explanationOrigin = "https://ai.example.org";');
  assert.match(readFileSync(join(root, 'extension/explanation-endpoint.js'), 'utf8'), /127\.0\.0\.1/);
});

test('code-only Worker updates preserve remote secrets and ambiguous local invites fail closed', t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-worker-cli-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const dir of ['scripts', 'server', 'extension', 'node_modules/wrangler/bin', 'home'])
    mkdirSync(join(root, dir), { recursive: true });
  for (const file of ['package.json', 'scripts/worker.mjs', 'scripts/beta-invite.mjs', 'scripts/beta-identity.js'])
    copyFileSync(new URL('../' + file, import.meta.url), join(root, file));
  // Use the actual modules imported by the CLI without copying local state or credentials.
  for (const dir of ['server', 'extension']) {
    const source = new URL('../' + dir + '/', import.meta.url);
    for (const name of readdirSync(source).filter(name => name.endsWith('.js')))
      copyFileSync(new URL(name, source), join(root, dir, name));
  }
  // Only this stub is installed in the disposable project. No Cloudflare credentials or network.
  writeFileSync(join(root, 'node_modules/wrangler/bin/wrangler.js'), `
    console.log(JSON.stringify({ args: process.argv.slice(2),
      inherited: Object.keys(process.env).filter(k => /^(OPENAI_|CRYPTOBRIEFING_|COINGECKO_|PERP_ATLAS_|EXPLANATIONS_|FUNDAMENTALS_|APCA_)/.test(k)) }));
  `);
  const home = join(root, 'home');
  const run = (...args) => spawnSync(process.execPath, [join(root, 'scripts/worker.mjs'), ...args], {
    cwd: home, encoding: 'utf8', env: { HOME: home, USERPROFILE: home, OPENAI_API_KEY: 'test-only',
      COINGECKO_PRO_API_KEY: 'test-only', COINGECKO_DEMO_API_KEY: 'test-only', EXPLANATIONS_PAIRING_CODE: 'test-only',
      APCA_API_SECRET_KEY: 'test-only', CRYPTOBRIEFING_KEY: 'test-only', FUNDAMENTALS_PAIRING_CODE: 'test-only' },
  });
  const deployed = run('deploy-code');
  assert.equal(deployed.status, 0, deployed.stderr);
  assert.deepEqual(JSON.parse(deployed.stdout), {
    args: ['deploy', '--config', 'server/worker/wrangler.jsonc', '--keep-vars'], inherited: [],
  });
  const addedNews = run('news-invite', 'reader');
  assert.equal(addedNews.status, 0, addedNews.stderr);
  const newsPath = join(home, '.perp-atlas/news-invites/reader.json');
  const news = JSON.parse(readFileSync(newsPath, 'utf8'));
  assert.match(news.code, /^news_[A-Za-z0-9_-]{43}$/);
  assert.ok(!addedNews.stdout.includes(news.code));
  const newsAccess = run('deploy-news-access');
  assert.equal(newsAccess.status, 0, newsAccess.stderr);
  assert.deepEqual(JSON.parse(newsAccess.stdout).args.slice(0, 2), ['secret', 'bulk']);
  assert.equal(run('news-rotate', 'reader').status, 0);
  assert.notEqual(JSON.parse(readFileSync(newsPath, 'utf8')).code, news.code);
  assert.equal(run('invite', 'test').status, 0);
  const invite = join(home, '.perp-atlas/worker-invites/test.json');
  const original = JSON.parse(readFileSync(invite, 'utf8'));
  assert.notEqual(run('fundamentals-invite', 'missing').status, 0);
  const linked = run('fundamentals-invite', 'test');
  assert.equal(linked.status, 0, linked.stderr);
  const searchPath = join(home, '.perp-atlas/fundamentals-invites/test.json');
  const search = JSON.parse(readFileSync(searchPath, 'utf8'));
  assert.equal(search.user, original.user);
  assert.notEqual(search.code, original.code);
  assert.ok(!linked.stdout.includes(search.code));
  assert.equal(run('fundamentals-rotate', 'test').status, 0);
  assert.notEqual(search.code, JSON.parse(readFileSync(searchPath, 'utf8')).code);
  assert.equal(run('fundamentals-reader', 'reader').status, 0);
  const reader = JSON.parse(readFileSync(join(home, '.perp-atlas/fundamentals-invites/reader.json')));
  assert.notEqual(reader.user, original.user);
  const access = run('deploy-fundamentals-access');
  assert.equal(access.status, 0, access.stderr);
  assert.deepEqual(JSON.parse(access.stdout).args.slice(0, 2), ['secret', 'bulk']);
  assert.deepEqual(JSON.parse(access.stdout).inherited, []);
  const rotated = run('rotate', 'test');
  assert.equal(rotated.status, 0, rotated.stderr);
  const row = readFileSync(invite, 'utf8');
  assert.equal(JSON.parse(row).user, original.user);
  assert.notEqual(JSON.parse(row).code, original.code);
  assert.ok(!rotated.stdout.includes(JSON.parse(row).code));
  renameSync(invite, invite + '.disabled');
  assert.notEqual(run('rotate', 'test').status, 0);
  assert.equal(run('deploy').status, 0);
  // A concurrent operation might have already published a new active invite.
  assert.equal(run('invite','test').status, 0);
  const active = readFileSync(invite,'utf8');
  assert.notEqual(run('reissue','test').status,0);
  assert.equal(readFileSync(invite,'utf8'),active);
  rmSync(invite);
  const replacement = run('reissue','test');
  assert.equal(replacement.status,0,replacement.stderr);
  const current = JSON.parse(readFileSync(invite,'utf8'));
  assert.equal(current.user,original.user);
  assert.ok(![original.code,JSON.parse(row).code].includes(current.code));
  assert.ok(!replacement.stdout.includes(current.code));
  assert.equal(readFileSync(invite + '.disabled','utf8'),row);
  writeFileSync(invite, '{"code":"ambiguous",' + row.slice(1));
  const rejected = run('deploy');
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /Invalid invitation file/);
  assert.equal(rejected.stdout, '');
  assert.ok(!rejected.stderr.includes(JSON.parse(row).code));
});
