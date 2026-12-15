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

const [option, slice, ...extra] = process.argv.slice(2);
const shard = option === '--shard' && /^(\d+)\/(\d+)$/.exec(slice);
if (option && (!shard || extra.length || Number(shard[1]) < 1 || Number(shard[1]) > Number(shard[2]))) {
  throw Error('Use --shard INDEX/TOTAL, e.g. --shard 1/4');
}
const index = shard ? Number(shard[1]) : 1;
const total = shard ? Number(shard[2]) : 1;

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
  for (const path of ['package.json', 'package-lock.json', '.gitattributes', 'test', 'server', 'scripts', 'docs/detail'])
    cpSync(join(root, path), join(temp, path), { recursive: true });
  const tests = readdirSync(join(temp, 'test')).filter(name => name.endsWith('.test.js'));
  if (index === 1) run(process.execPath, ['--test', ...tests.map(name => join('test', name))], temp);

  // Explicit allowlist. Never pick up production checks through a glob.
  const checks = [
    'smoke', 'launcher', 'live-binding', 'direction', 'live-guard', 'guard-settings', 'launcher --installed',
    'bulk-open', 'native-review', 'review-refresh', 'native-import', 'gmtrade-import', 'daily-pnl',
    'bulk-daily', 'bulk-orders', 'similar', 'similar-replay', 'exit-comparison', 'streaks', 'english',
    'english-panel', 'simulator', 'simulator-history', 'click-rows', 'click-panel', 'click-review', 'click-candle',
    'guard-replay', 'interventions', 'multi-market', 'dashboard-markets',
    'bulk-receipt', 'history-sync', 'venue-guards', 'execution',
    'explanations', 'explanation-handoff', 'review-explanations', 'replay-journey',
    'direction-comparison', 'size-candidates', 'reentry', 'news-timeline', 'evidence-chat',
    'review-chat', 'pause-advice', 'bulk-pause-advice', 'pause-port', 'assistance-settings', 'assistance-matrix',
    'history-preview', 'order-history-picker', 'guard-observation', 'pool-quotes', 'venue-margin',
    'jupiter-receipt', 'phoenix-orders', 'fundamentals', 'fundamentals-extension',
    'reversal-guard', 'account-snapshot', 'account-snapshot --page', 'submission-notice', 'panel-details', 'trade-trends',
  ];
  if (total > checks.length) throw Error('More shards than browser checks');
  const selected = checks.filter((_, i) => i % total === index - 1);
  const failures = [];
  for (const check of selected) {
    const [name, ...args] = check.split(' ');
    console.log(`\nBrowser check: ${check}`);
    try {
      run(process.execPath, [`scripts/${name === 'smoke' ? name : 'check-' + name}.cjs`, ...args], temp);
    } catch (error) {
      if (!shard) throw error;
      console.error(check, error.message);
      failures.push(check);
    }
  }
  if (digest() !== hash) throw Error('ZIP changed during verification');
  if (failures.length) throw Error('Failed packaged browser checks: '+failures.join(', '));
  console.log(`PASS Perp Atlas ${version} · ${selected.length} offline browser checks (shard ${index}/${total})\nSHA-256 ${hash}`);
} finally {
  rmSync(temp, { recursive: true, force: true });
}
