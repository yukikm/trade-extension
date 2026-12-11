// Run the offline suite against the same files that a beta user unpacks.
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const version = JSON.parse(readFileSync(join(root, 'package.json'))).version;
const archive = join(root, 'dist', `perp-atlas-${version}.zip`);
const digest = () => createHash('sha256').update(readFileSync(archive)).digest('hex');

function run(command, args, cwd = root) {
  const result = spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0) throw Error(`${args[0]} failed (${result.signal || result.status})`);
}

run(process.execPath, ['scripts/package.js']);
const hash = digest();
const temp = mkdtempSync(join(root, 'dist', '.beta-'));
try {
  run('python3', ['-c', `
from pathlib import Path
import stat, sys, zipfile
source = Path('extension')
files = {p.relative_to(source).as_posix(): p for p in source.rglob('*') if p.is_file()}
with zipfile.ZipFile(sys.argv[1]) as archive:
    if sorted(archive.namelist()) != sorted(files):
        sys.exit('ZIP has missing, extra or duplicate entries')
    for entry in archive.infolist():
        if not stat.S_ISREG(entry.external_attr >> 16) or archive.read(entry) != files[entry.filename].read_bytes():
            sys.exit('Unsafe or modified ZIP entry: ' + entry.filename)
    archive.extractall(sys.argv[2])
    print(f'ZIP verified: {len(files)} matching files')
`, archive, join(temp, 'extension')]);

  // Preserve relative imports and Chromium extension paths, resolving Playwright from the repo.
  for (const path of ['package.json', 'package-lock.json', '.gitattributes', 'test', 'server', 'scripts'])
    cpSync(join(root, path), join(temp, path), { recursive: true });
  const tests = readdirSync(join(temp, 'test')).filter(name => name.endsWith('.test.js'));
  run(process.execPath, ['--test', ...tests.map(name => join('test', name))], temp);

  // Explicit allowlist. Never pick up production checks through a glob.
  const checks = [
    'smoke', 'launcher', 'live-binding', 'direction', 'live-guard', 'guard-settings', 'launcher --installed',
    'bulk-open', 'native-review', 'review-refresh', 'native-import', 'gmtrade-import', 'daily-pnl',
    'bulk-daily', 'bulk-orders', 'similar', 'similar-replay', 'exit-comparison', 'streaks', 'english',
    'english-panel', 'click-rows', 'click-panel', 'click-review', 'click-candle',
    'guard-replay', 'interventions', 'multi-market', 'dashboard-markets',
    'bulk-receipt', 'history-sync', 'venue-guards', 'execution',
    'explanations', 'explanation-handoff', 'review-explanations', 'replay-journey',
    'direction-comparison', 'size-candidates', 'reentry', 'news-timeline', 'evidence-chat',
    'review-chat', 'pause-advice', 'bulk-pause-advice', 'pause-port', 'assistance-settings', 'assistance-matrix',
  ];
  for (const check of checks) {
    const [name, ...args] = check.split(' ');
    console.log(`\nBrowser check: ${check}`);
    run(process.execPath, [`scripts/${name === 'smoke' ? name : 'check-' + name}.cjs`, ...args], temp);
  }
  if (digest() !== hash) throw Error('ZIP changed during verification');
  console.log(`PASS Perp Atlas ${version} · Node tests and ${checks.length} offline browser checks\nSHA-256 ${hash}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
