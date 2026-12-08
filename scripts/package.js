// Python's standard library produces a zip with the manifest at its root.
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(readFileSync(path.join(root, 'extension/manifest.json'), 'utf8')).version;
mkdirSync(path.join(root, 'dist'), { recursive: true });
const output = path.join(root, 'dist', 'perp-atlas-' + version + '.zip');
const built = spawnSync(
  'python3',
  [
    '-c',
    `
import pathlib, sys, zipfile
root=pathlib.Path(sys.argv[1])
with zipfile.ZipFile(sys.argv[2], 'w', compression=zipfile.ZIP_DEFLATED) as archive:
    for file in sorted(root.rglob('*')):
        if file.is_file():
            archive.write(file,file.relative_to(root))
with zipfile.ZipFile(sys.argv[2]) as archive:
    assert 'manifest.json' in archive.namelist() and archive.testzip() is None
`,
    path.join(root, 'extension'),
    output,
  ],
  { stdio: 'inherit' }
);
if (built.error) throw built.error;
if (built.status !== 0) process.exit(1);
console.log(output);
