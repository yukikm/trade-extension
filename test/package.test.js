import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

test('direct packaging rejects unsafe inputs before replacing a previous ZIP', t => {
  const root = mkdtempSync(join(tmpdir(), 'atlas-package-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const files = join(root, 'extension');
  for (const dir of [files, join(root, 'scripts'), join(root, 'dist')]) mkdirSync(dir);
  copyFileSync(new URL('../scripts/package.js', import.meta.url), join(root, 'scripts/package.js'));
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
