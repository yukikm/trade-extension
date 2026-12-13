// Python's standard library produces a zip with the manifest at its root.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import { betaManifestKey } from './beta-identity.js';
const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
// Check before packaging so a symlink or a stray credential never enters the ZIP.
const source = path.join(root, 'extension');
const sensitive = /(^\.|~$|\.(pem|key|p12|pfx|jks|keystore|swp|bak)$|(?:^|[-_.])(?:env|api[-_]?keys?|credentials?|secrets?|tokens?|keypair|private[-_]?key|id_rsa|id_ed25519)(?:[-_.]|$))/i;
function checkPath(name) {
  const info = lstatSync(path.join(source, name));
  if ((!info.isFile() && !info.isDirectory()) || name.split(/[\\/]/).some(part => sensitive.test(part)))
    throw Error(`Unsafe extension path: ${name || 'extension/'}`);
  if (info.isDirectory()) {
    for (const child of readdirSync(path.join(source, name))) checkPath(path.join(name, child));
  }
}
checkPath('');
if (!/^\d+(\.\d+){0,3}$/.test(version) || JSON.parse(readFileSync(path.join(source, 'manifest.json'))).version !== version)
  throw Error('Expected identical numeric package and manifest versions');
mkdirSync(path.join(root, 'dist'), { recursive: true });
// A beta archive pins one dedicated API host at build time. Never take a
// destination from a message or grant access to a wildcard host.
const argument = process.argv[2];
let origin = '';
if (argument !== undefined) {
  if (process.argv.length !== 3 || !/^--explanation-origin=https:\/\/[a-z0-9.-]+$/.test(argument))
    throw Error('Expected --explanation-origin=https://<dedicated-host>');
  origin = argument.slice('--explanation-origin='.length);
  const url = new URL(origin);
  if (url.origin !== origin || !url.hostname.includes('.') || !/\.[a-z]{2,}$/.test(url.hostname) ||
      url.hostname.split('.').some(part => !/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)))
    throw Error('Expected a dedicated HTTPS hostname without port or path');
}
const output = path.join(root, 'dist', 'perp-atlas-' + version + (origin ? '-beta' : '') + '.zip');
const built = spawnSync(
  'python3',
  [
    '-c',
    `
import json, os, pathlib, stat, sys, tempfile, zipfile
root=pathlib.Path(sys.argv[1])
output = pathlib.Path(sys.argv[2])
origin = sys.argv[3]
beta_key = sys.argv[4]
with tempfile.TemporaryDirectory(dir=output.parent) as directory:
    target = pathlib.Path(directory) / output.name
    with zipfile.ZipFile(target, 'w') as archive:
        for file in sorted(root.rglob('*'), key=lambda path: path.relative_to(root).as_posix()):
            if file.is_symlink():
                sys.exit('Unsafe extension path: ' + str(file))
            if file.is_file():
                name = file.relative_to(root).as_posix()
                if origin and name == 'manifest.json':
                    manifest = json.loads(file.read_bytes())
                    manifest['key'] = beta_key
                    manifest['host_permissions'].append(origin + '/*')
                    content = json.dumps(manifest, indent=2)
                elif origin and name == 'explanation-endpoint.js':
                    content = 'export const explanationOrigin = ' + json.dumps(origin) + ';'
                elif origin and name == 'fundamentals-endpoint.js':
                    content = 'export const publicFundamentals = true;'
                else:
                    content = file.read_bytes()
                # Use the ZIP epoch and regular Unix file mode for both source
                # files and generated entries. Neither checkout nor build time
                # should change the checksum of an otherwise identical release.
                entry = zipfile.ZipInfo(name, (1980, 1, 1, 0, 0, 0))
                entry.create_system = 3
                entry.external_attr = (stat.S_IFREG | 0o644) << 16
                archive.writestr(entry, content, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
    with zipfile.ZipFile(target) as archive:
        if 'manifest.json' not in archive.namelist() or archive.testzip() is not None:
            sys.exit('Invalid extension archive')
    os.replace(target, output)
`,
    path.join(root, 'extension'),
    output,
    origin,
    betaManifestKey,
  ],
  { stdio: 'inherit' }
);
if (built.error) throw built.error;
if (built.status !== 0) process.exit(1);
console.log(output);
