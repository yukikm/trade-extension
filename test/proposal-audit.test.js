import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { replay } from '../extension/analysis.js';
import { loadMarket } from '../extension/market.js';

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

test('proposal CLI audits the original decimal token on fetch, save and replay', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'capture.json'), preload = join(dir, 'mock-market.mjs');
  const cli = fileURLToPath(new URL('../scripts/verify-proposal.mjs', import.meta.url));
  const start = Date.UTC(2026, 11, 4), step = 300_000;
  const exact = '100.4999999999999999';
  const spotRows = [], perpRows = [];
  for (let i = 0; i < 864; i++) {
    const time = start + i * step;
    spotRows.push([time / 1000, 100, 101, 99, i === 3 ? 'boundary-token' : 100, 5]);
    perpRows.push({ t: time, o: '100', h: '101', l: '99', c: '100', v: '7', n: 1 });
  }
  const spot = JSON.stringify({ data: { attributes: { ohlcv_list: spotRows } } }).replace('"boundary-token"', exact);
  const perp = JSON.stringify(perpRows);
  await writeFile(preload, `Date.now = () => Date.UTC(2026, 11, 8);
    globalThis.fetch = async url => new Response(new URL(url).hostname === 'api.geckoterminal.com'
      ? ${JSON.stringify(spot)} : ${JSON.stringify(perp)});`);
  const run = args => spawnSync(process.execPath, args, { encoding: 'utf8' });
  const mismatch = /独立検算と製品の判定時刻/;
  function expectRoundingDetected(result) {
    assert.equal(result.status, 1);
    assert.match(result.stdout, /独立検算 0 件/);
    assert.match(result.stderr, mismatch);
  }
  expectRoundingDetected(run(['--import', preload, cli, '--save', input]));
  const capture = JSON.parse(await readFile(input, 'utf8'));
  assert.deepEqual(capture.sourceResponses, { spot, perp });
  expectRoundingDetected(run([cli, '--input', input]));

  // An older archive may have stored more digits than a JS Number retains.
  delete capture.sourceResponses;
  capture.spot[3].close = 'boundary-token';
  const legacy = JSON.stringify(capture);
  await writeFile(input, legacy.replace('"boundary-token"', exact));
  expectRoundingDetected(run([cli, '--input', input]));
  await writeFile(input, legacy.replace('"boundary-token"', '100.5'));
  const inclusive = run([cli, '--input', input]);
  assert.match(inclusive.stdout, /独立検算 1 件/);
  assert.doesNotMatch(inclusive.stderr, mismatch);
});

test('proposal CLI preserves break-even, signed half cents and unrounded totals', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'proposal-cents-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const input = join(dir, 'archive.json');
  const cli = fileURLToPath(new URL('../scripts/verify-proposal.mjs', import.meta.url));
  const audit = fileURLToPath(new URL('../scripts/audit-proposal.py', import.meta.url));
  const start = Date.UTC(2026, 11, 4), end = Date.UTC(2026, 11, 7);
  // The exact aggregate is +1.005. Rounding each fill before summing would give +1.02.
  const exits = [100.055007, 100.1555271, 99.9544869, 100.0555071, 100.0555071, 100.1545269];
  const spot = [], perp = [];
  for (let i = 0; i < 864; i++) {
    const time = start + i * 300_000, hour = Math.floor(i / 12), slot = i % 12;
    const signal = hour < exits.length && slot === 3 ? 100.5 : 100;
    const price = slot === 5 ? 99.945007 : slot === 8 && hour < exits.length ? exits[hour] : 100;
    spot.push([time / 1000, 100, 101, 99, signal, 7]);
    perp.push([time, price, 101, 99, price, 7]);
  }
  const sourceResponses = { spot: JSON.stringify({ data: { attributes: { ohlcv_list: spot } } }), perp: JSON.stringify(perp) };
  const market = await loadMarket('bulk', { endTime: end, now: end, fetcher: async url =>
    new Response(sourceResponses[url.includes('geckoterminal') ? 'spot' : 'perp']) });
  const archive = JSON.stringify({ ...market, sourceResponses });
  const independent = spawnSync('python3', [audit], { input: archive, encoding: 'utf8' });
  assert.equal(independent.status, 0, independent.stderr);
  const ref = JSON.parse(independent.stdout);
  assert.deepEqual(ref.cases.map(row => row.net), ['0.00', '1.01', '-1.01', '0.01', '0.01', '1.00']);
  assert.deepEqual([ref.wins, ref.losses, ref.total], [4, 1, '1.01']);
  await writeFile(input, archive);
  const checked = spawnSync(process.execPath, [cli, '--input', input], { encoding: 'utf8' });
  assert.match(checked.stdout, /独立検算 6 件 \/ 1\.01 USD/);
  assert.equal(checked.stderr, '');
  // Only the separate published historical figures should differ from this synthetic input.
  assert.equal(checked.status, 1);
});
