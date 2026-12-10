// Python's standard library produces a zip with the manifest at its root.
import { spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readdirSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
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
const output = path.join(root, 'dist', 'perp-atlas-' + version + '.zip');
const built = spawnSync(
  'python3',
  [
    '-c',
    `
import os, pathlib, sys, tempfile, zipfile
root=pathlib.Path(sys.argv[1])
output = pathlib.Path(sys.argv[2])
with tempfile.TemporaryDirectory(dir=output.parent) as directory:
    target = pathlib.Path(directory) / output.name
    with zipfile.ZipFile(target, 'w', compression=zipfile.ZIP_DEFLATED) as archive:
        for file in sorted(root.rglob('*')):
            if file.is_symlink():
                sys.exit('Unsafe extension path: ' + str(file))
            if file.is_file():
                archive.write(file, file.relative_to(root))
    with zipfile.ZipFile(target) as archive:
        if 'manifest.json' not in archive.namelist() or archive.testzip() is not None:
            sys.exit('Invalid extension archive')
    os.replace(target, output)
`,
    path.join(root, 'extension'),
    output,
  ],
  { stdio: 'inherit' }
);
if (built.error) throw built.error;
if (built.status !== 0) process.exit(1);
console.log(output);
