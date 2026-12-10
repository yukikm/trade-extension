import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { replay } from '../extension/analysis.js';

test('independent proposal calculation distinguishes an empty fill bar from missing evidence', () => {
  const start = Date.UTC(2026, 11, 4), minute = 60_000;
  const spot = [], perp = [];
  const bar = (time, price, volume) => ({ time, open: price, high: price, low: price, close: price, volume });
  for (let h = 0; h < 72; h++) {
    for (let m = 0; m < 60; m += 5) {
      const time = start + (60 * h + m) * minute;
      spot.push(bar(time, h < 4 && m === 15 ? 100.5 : 100, 5));
      if (h === 3 && m === 40) continue;
      perp.push(bar(time, m === 40 ? (h === 1 ? 99 : 101) : 100, h === 2 && m === 25 ? 0 : 7));
    }
  }
  const audit = spawnSync('python3', [fileURLToPath(new URL('../scripts/audit-proposal.py', import.meta.url))], {
    input: JSON.stringify({ spot, perp }), encoding: 'utf8',
  });
  assert.equal(audit.status, 0, audit.stderr);
  const ref = JSON.parse(audit.stdout);
  assert.deepEqual([ref.slots, ref.signals, ref.zeroVolume, ref.missingExecution, ref.wins, ref.losses], [72, 4, 1, 1, 1, 1]);
  const result = replay({ spot, perp, asOf: start + 72 * 60 * minute, thresholdPct: 0.5, notional: 1000,
    side: 'long', holdMinutes: 15, feeBps: 3.5, slippageBps: 2, carryBpsPerHour: 0 });
  assert.deepEqual(ref.cases, result.cases.map(({ time, net }) => ({ time, net: net.toFixed(2) })));
  assert.equal(ref.total, result.current.total.toFixed(2));
});
