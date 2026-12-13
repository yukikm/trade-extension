import test from 'node:test';
import assert from 'node:assert/strict';
import { decimal } from '../extension/decimal.js';
import { priceAtSize } from '../extension/book-impact.js';
import { demoMarket } from '../extension/market.js';
import { demoExecutionEvidence, maxExecutionEvidenceBytes, parseExecutionEvidence } from '../extension/execution-evidence.js';

const time = Date.UTC(2026, 11, 1), interval = 300_000;
const snapshot = {
  time, observedAt: time - 5000, bids: [['98', '3'], [99, 2]], asks: [[101, '4'], ['100', '1']],
  markLow: '99.2', markHigh: 101.5,
};
const file = { version: 1, venue: 'bulk', symbol: 'SOL', source: '  lab  ', rows: [snapshot] };
const parse = (input, venue = 'bulk', symbol = 'SOL') => parseExecutionEvidence(JSON.stringify(input), venue, symbol);
const read = changes => parse({ ...file, rows: [{ ...snapshot, ...changes }] });

test('historical books identify the precise market, sort by best price and leave missing times absent', () => {
  const other = { ...snapshot, time: time + 2 * interval, observedAt: time + 2 * interval };
  for (const venue of ['bulk', 'pacifica', 'phoenix']) {
    for (const symbol of ['SOL', 'BTC', 'ETH']) {
      const data = parse({ ...file, venue, symbol, rows: [other, snapshot] }, venue, symbol);
      assert.equal(data.source, 'lab');
      assert.equal(data.synthetic, undefined);
      assert.equal(data.venue, venue);
      assert.equal(data.symbol, symbol);
      assert.equal(data.rows.size, 2);
      assert.equal(data.rows.has(time + interval), false);
      assert.deepEqual(data.rows.get(time), { time,
        bids: [[decimal('99'), decimal('2')], [decimal('98'), decimal('3')]],
        asks: [[decimal('100'), decimal('1')], [decimal('101'), decimal('4')]],
        markLow: 99.2, markHigh: 101.5 });
    }
  }
});

test('JSON numbers retain full book depth precision even when Number would round a short fill up', () => {
  const json = JSON.stringify({ ...file, rows: [{ ...snapshot, asks: [[100, 1]] }] })
    .replace('[[100,1]]', '[[100,0.999999999999999999999999999999]]');
  const row = parseExecutionEvidence(json, 'bulk', 'SOL').rows.get(time);
  assert.deepEqual(priceAtSize(row.asks, 'long', '100'), { visible: '99.9999999999999999999999999999' });
  for (const invalid of ['1e-31', '1.0000000000000000000000000000001', '1e999', '0', '-1', 'x'])
    assert.throws(() => read({ asks: [[100, invalid]] }));
});

test('ambiguous books, wrong marks, lookahead, duplicate intervals and malformed levels are rejected', () => {
  for (const changes of [
    { bids: [] }, { asks: [] }, { bids: [null] }, { bids: [{}] }, { asks: [[110, 1, 1]] },
    { bids: [[99, 2], ['99.0', 3]] }, { asks: [[100, 1], ['1e2', 1]] },
    { bids: [[100, 1]] }, { bids: [[101, 1]] }, { bids: [['0', '1']] },
    { bids: [[99, -1]] }, { asks: [[100, true]] }, { asks: [[100, '']] },
    { markLow: 0 }, { markHigh: null }, { markLow: '104' }, { markLow: '99.000000000000000001' },
    { observedAt: time - 5001 }, { observedAt: time + 1 }, { observedAt: String(time) },
    { observedAt: time - 0.5 }, { time: time + 1 }, { time: -interval, observedAt: -interval },
    { time: Number.MAX_SAFE_INTEGER }, { time: 8.64e15, observedAt: 8.64e15 },
    { account: 'unexpected' }, { observedAt: undefined },
  ]) assert.throws(() => read(changes), JSON.stringify(changes));
  assert.throws(() => parse({ ...file, rows: [snapshot, { ...snapshot, observedAt: time }] }));
});

test('market, version, source, synthetic metadata and UTF-8 size are validated before use', () => {
  for (const bad of [null, 1, {}, [], { version: 2 }, { source: '' }, { source: '   ' }, { source: 123 },
    { source: 'a\nb' }, { source: '<img>' }, { source: 'x'.repeat(101) }, { rows: [] }, { rows: [null] },
    { venue: 'pacifica' }, { symbol: 'ETH' }, { synthetic: true }, { wallet: 'unexpected' }])
    assert.throws(() => parse(bad && !Array.isArray(bad) && Object.keys(bad).length ? { ...file, ...bad } : bad));
  for (const venue of ['gmtrade', 'jupiter', 'unknown']) assert.throws(() => parse({ ...file, venue }, venue));
  assert.equal(parse({ ...file, symbol: 'DOGE' }, 'bulk', 'DOGE').symbol, 'DOGE');
  assert.throws(() => parse({ ...file, symbol: 'DOGE' }, 'bulk', '1000DOGE'));
  assert.throws(() => parse({ ...file, symbol: '../DOGE' }, 'bulk', '../DOGE'));
  assert.throws(() => parseExecutionEvidence('{', 'bulk', 'SOL'));
  assert.throws(() => parseExecutionEvidence('板'.repeat(Math.ceil(maxExecutionEvidenceBytes / 3)), 'bulk', 'SOL'), /8 MiB/);
  assert.throws(() => parse({ ...file, rows: Array(10001).fill(null) }), /10,000/);
});

test('synthetic depth follows only open and time, and never reuses real, archive or mixed bars', () => {
  for (const [venue, symbol] of [['bulk', 'SOL'], ['pacifica', 'BTC'], ['phoenix', 'ETH'], ['jupiter', 'BTC'], ['gmtrade', 'ETH']]) {
    const full = demoMarket(venue, symbol);
    const data = { ...full, perp: full.perp.slice(0, 5) };
    const evidence = demoExecutionEvidence(data);
    assert.equal(evidence.synthetic, true);
    assert.equal(evidence.venue, venue);
    assert.equal(evidence.symbol, symbol);
    assert.equal(evidence.rows.size, 5);
    const bar = data.perp[0], row = evidence.rows.get(bar.time);
    assert.equal(row.markLow, bar.low);
    assert.equal(row.markHigh, bar.high);
    assert.ok(row.bids[0][0] < decimal(bar.open) && row.asks[0][0] > decimal(bar.open));
    assert.ok(priceAtSize(row.asks, 'long', '1000').bps > 0);
    assert.ok(priceAtSize(row.bids, 'short', '1000').bps > 0);
    assert.ok(priceAtSize(row.bids, 'short', '10000000').visible);
    const changed = demoExecutionEvidence({ ...data, perp: [{ ...bar, high: 2 * bar.high, low: bar.low / 2, close: 1, volume: 0 }] });
    assert.deepEqual(changed.rows.get(bar.time).bids, row.bids);
    assert.deepEqual(changed.rows.get(bar.time).asks, row.asks);
    for (const changes of [{ mode: 'live' }, { mode: 'archive' }, { availabilityBasis: 'assumed' },
      { perp: [{ ...bar, availabilityBasis: 'observed' }] }, { perp: [bar, bar] }])
      assert.throws(() => demoExecutionEvidence({ ...data, ...changes }));
  }
});
