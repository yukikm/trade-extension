// Verify existing deliverables without replacing them or connecting to the Worker.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyMedia } from './release-media.mjs';
import { releaseBuildFiles } from './release-source.mjs';
import { betaManifestKey } from './beta-identity.js';

const root = fileURLToPath(new URL('../', import.meta.url));
const dist = join(root, 'dist');
const { version } = JSON.parse(readFileSync(join(root, 'package.json')));
if (!/^\d+\.\d+\.\d+$/.test(version)) throw Error('Invalid release version');
const base = 'perp-atlas-' + version;
const files = [base + '.zip', base + '-beta.zip', base + '-demo.html'];
const checksums = base + '-SHA256SUMS.txt';
const origin = 'https://perp-atlas-explanations.perp-atlas.workers.dev';
const temp = mkdtempSync(join(dist, '.release-'));
try {
  // The isolated build can resolve esbuild from the repo. It has no .env,
  // deployment config or invitation files. Only run the packaging commands.
  for (const path of ['extension', ...releaseBuildFiles])
    cpSync(join(root, path), join(temp, path), { recursive: true });
  const run = (command, args) => execFileSync(command, args, { cwd: temp, encoding: 'utf8' });
  run(process.execPath, ['scripts/package.js']);
  run(process.execPath, ['scripts/worker.mjs', 'package']);
  run(process.execPath, ['scripts/package-demo.mjs']);

  // Inspect the trusted local rebuilds before comparing the release files
  // byte-for-byte. Never extract or execute anything from the release folder.
  const count = run('python3', ['-c', `
import json, pathlib, stat, sys, zipfile
standard, hosted, version, origin, key = sys.argv[1:]
source = pathlib.Path('extension')
files = {p.relative_to(source).as_posix(): p for p in source.rglob('*') if p.is_file()}
with zipfile.ZipFile(standard) as local, zipfile.ZipFile(hosted) as beta:
    for archive in (local, beta):
        if sorted(archive.namelist()) != sorted(files) or any(
            not stat.S_ISREG(info.external_attr >> 16) for info in archive.infolist()):
            sys.exit('Unexpected file list or type in ' + archive.filename)
    changed = set()
    for name, path in files.items():
        content = local.read(name)
        if content != path.read_bytes():
            sys.exit('Local ZIP differs from source: ' + name)
        if beta.read(name) != content:
            changed.add(name)
    if changed != {'manifest.json', 'explanation-endpoint.js', 'fundamentals-endpoint.js'}:
        sys.exit('Unexpected differences between ZIPs')
    expected = json.loads(local.read('manifest.json'))
    if expected.get('version') != version or 'key' in expected:
        sys.exit('Unexpected local manifest')
    expected['key'] = key
    expected['host_permissions'].append(origin + '/*')
    if json.loads(beta.read('manifest.json')) != expected:
        sys.exit('Unexpected beta identity, version or permissions')
    if beta.read('explanation-endpoint.js').decode() != 'export const explanationOrigin = ' + json.dumps(origin) + ';':
        sys.exit('Unexpected beta endpoint')
    if beta.read('fundamentals-endpoint.js').decode() != 'export const publicFundamentals = true;':
        sys.exit('Unexpected beta fundamentals mode')
    print(len(files))
`, join('dist', files[0]), join('dist', files[1]), version, origin, betaManifestKey]).trim();

  const lines = files.map(name => {
    const path = join(dist, name);
    if (!lstatSync(path).isFile()) throw Error('Expected a regular file: ' + name);
    const bytes = readFileSync(path);
    if (!bytes.equals(readFileSync(join(temp, 'dist', name)))) throw Error('Release differs from rebuild: ' + name);
    return createHash('sha256').update(bytes).digest('hex') + '  ' + name + '\n';
  });
  if (process.argv.includes('--browser')) {
    for (const [index, edition] of ['standard', 'beta'].entries()) {
      const install = join(temp, edition);
      // Use the inspected rebuild whose complete bytes matched the release ZIP.
      run('python3', ['-m', 'zipfile', '-e', join(temp, 'dist', files[index]), join(install, 'extension')]);
      for (const name of ['extension-browser.cjs', 'check-replay-journey.cjs', 'release-permissions.cjs', 'beta-identity.js'])
        cpSync(join(root, 'scripts', name), join(install, 'scripts', name));
      execFileSync(process.execPath, ['scripts/check-replay-journey.cjs', edition, version],
        { cwd: install, stdio: 'inherit' });
    }
    for (const name of ['extension-browser.cjs', 'check-portable-demo.mjs'])
      cpSync(join(root, 'scripts', name), join(temp, 'scripts', name));
    execFileSync(process.execPath, ['scripts/check-portable-demo.mjs'], { cwd: temp, stdio: 'inherit' });
  }
  if (process.argv.includes('--media')) {
    const media = verifyMedia(dist,'perp-atlas-'+version+'-demo');
    const all = checksums.replace('.txt','-with-media.txt');
    writeFileSync(join(temp,all),[...lines,...media].join(''));
    renameSync(join(temp,all),join(dist,all));
    console.log('PASS English and Japanese walkthroughs and screenshots · dist/'+all);
  }
  writeFileSync(join(temp, checksums), lines.join(''));
  renameSync(join(temp, checksums), join(dist, checksums));
  console.log(`PASS Perp Atlas ${version} · ${count} files per ZIP, pinned beta and offline demo · dist/${checksums}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
