import assert from 'node:assert/strict';
import test from 'node:test';
import { demoMarket } from '../extension/market.js';
import { demoHistory, matchesSpotRegime, parseHistory, reconstructPositions, spotContext } from '../extension/review.js';
import { accountKey, similarTrades, summarizeTrades } from '../extension/similar-trades.js';
import { reviewAmounts, reviewUsd } from '../extension/review-money.js';

const bar = 300_000;
const base = Date.UTC(2026, 11, 1);
const trade = (id, net, overrides = {}) => ({
  id, venue: 'bulk', account: 'a', symbol: 'SOL-USD', side: 'long',
  openedAt: base + id * bar, closedAt: base + (id + 1) * bar,
  netExact: String(net), costExact: '0.1',
  ...overrides,
});
const group = accountKey(trade(0, 0));
const reference = { move: 1, volumeRatio: 1 };
const selection = { cutoff: base + 110 * bar, side: 'long', reference };
const context = () => reference;

test('scope follows the journal, limiting recent closes per account before SOL and side filters', () => {
  const closed = Array.from({ length: 110 }, (_, i) => trade(i, i));
  closed[105].symbol = 'HYPE-USD';
  closed[106].side = 'short';
  closed[107].symbol = 'SOL/USDC';
  closed.push(
    trade(108, -99, { venue: 'pacifica' }), trade(109, -99, { account: 'other' }),
    trade(108, -99, { subaccount: 'b' }), trade(110, -99),
    trade(108, -99, { closedAt: null }), trade(108, -99, { closedAt: selection.cutoff + 1 })
  );
  const result = similarTrades({ closed, group, selection, context });
  assert.deepEqual(result.coverage, {
    historical: 110, scoped: 100, eligible: 98, available: 98, missing: 0, matched: 98,
    incomplete: 0, referenceReady: true,
  });
  assert.equal(result.rows[0].id, 109);
  assert.equal(result.rows.at(-1).id, 10);
  assert.equal(closed[0].id, 0);
  assert.equal(similarTrades({ closed, group, selection, context, range: 'all' }).stats.count, 108);
});

test('separates missing context from regime mismatches and unconfirmed costs', () => {
  const closed = [trade(1, 10), trade(2, 2), trade(3, -10), trade(4, 0),
    trade(5, 80, { costExact: null, cost: 0 }), trade(6, 0, { netExact: null, net: 0 })];
  const lookup = (p) => [
    null, { ...reference, volumeRatio: 0.99 }, null, { ...reference, move: -1 },
    { ...reference, volumeRatio: null }, reference, reference,
  ][p.id];
  const result = similarTrades({ closed, group, selection, context: lookup });
  assert.deepEqual(result.coverage, {
    historical: 6, scoped: 6, eligible: 6, available: 4, missing: 2, matched: 2,
    incomplete: 2, referenceReady: true,
  });
  assert.equal(result.stats.count, 0);
  assert.equal(result.stats.total, null);
  assert.equal(result.stats.cost, null);
  assert.equal(result.stats.tailMean, null);
  const pending = similarTrades({ closed, group, context, selection: { ...selection, reference: null } });
  assert.equal(pending.coverage.referenceReady, false);
  assert.equal(pending.coverage.available, 6);
  assert.equal(pending.rows.length, 0);
});

test('all sides keeps ledger order on tied closes and makes missing joins available for backfill', () => {
  const closed = [trade(9, 1, { side: 'short' }), trade(8, 2, { closedAt: base + 10 * bar }),
    trade(7, 4, { closedAt: base + 10 * bar })];
  const result = similarTrades({
    closed, group, selection: { ...selection, side: '' }, context: (p) => p.id === 8 ? null : reference,
  });
  assert.deepEqual(result.eligibleRows, closed);
  assert.deepEqual(result.rows, [closed[0], closed[2]]);
  assert.equal(result.coverage.missing, 1);
});

test('a missing or invalid cutoff never falls back to the full ledger', () => {
  for (const invalid of [null, { ...selection, cutoff: Infinity }, { ...selection, cutoff: String(selection.cutoff) }]) {
    const result = similarTrades({ closed: [trade(1, 10)], group, selection: invalid, context });
    assert.equal(result.coverage.referenceReady, false);
    assert.equal(result.eligibleRows.length, 0);
    assert.equal(result.stats.mean, null);
  }
});

test('an exit in the fractional millisecond after the cutoff cannot displace a prior close', () => {
  const closed = Array.from({ length: 99 }, (_, i) => trade(i, 1));
  closed.unshift(trade(109, 300, { closedAfterMs: true }), trade(109, 2));
  const result = similarTrades({ closed, group, selection, context });
  assert.equal(result.coverage.historical, 100);
  assert.equal(result.rows.at(-1).id, 0);
  assert.equal(result.stats.total, 101);
  const next = similarTrades({ closed, group, selection: { ...selection, cutoff: selection.cutoff + 1 }, context });
  assert.equal(next.coverage.historical, 101);
  assert.equal(next.stats.total, 400);
});

test('uses signed net and costs without double charging, and rounds worst decile count up', () => {
  const trades = [-6, -2, 0, 1, 2, 3, 4, 5, 6, 7, 8].map((net, id) => trade(id, net));
  trades[5].costExact = '-0.5';
  assert.deepEqual(summarizeTrades(trades), {
    count: 11, wins: 8, losses: 2, flat: 1, total: 28, cost: 0.5, mean: 28 / 11,
    winMean: 4.5, lossMean: -4, tailMean: -4, tailCount: 2, worst: -6,
    exact: {
      total: '28', cost: '0.5', mean: '2.545454545454545454545454545454',
      winMean: '4.5', lossMean: '-4', tailMean: '-4', worst: '-6',
    },
  });
  const flat = summarizeTrades([trade(0, 0)]);
  assert.equal(flat.winMean, null);
  assert.equal(flat.lossMean, null);
  assert.equal(flat.mean, 0);
  assert.equal(flat.tailMean, 0);
});

test('review money formats decimal strings just once, including sub-cent and signed values', () => {
  assert.equal(reviewUsd('1.004999999999999999'), '+$1.00');
  assert.equal(reviewUsd('-1.005'), '-$1.01');
  assert.equal(reviewUsd('9007199254740993.14', false), '$9,007,199,254,740,993.14');
  assert.equal(reviewUsd('-9007199254740993.07', false), '-$9,007,199,254,740,993.07');
  assert.equal(reviewUsd('-0.004999999999999999'), '-<$0.01');
  assert.equal(reviewUsd('1e-18'), '+<$0.01');
  assert.equal(reviewUsd('-0.000'), '$0.00');
  assert.equal(reviewUsd(null), '—');
});

test('settled aggregates and their saved snapshots preserve exact amounts for display', () => {
  const stats = summarizeTrades([
    trade(0, '1.004999999999999999', { costExact: '9007199254740993.14' }),
    trade(1, '1.005', { costExact: '-0.1' }),
  ]);
  assert.equal(typeof stats.mean, 'number');
  const view = reviewAmounts(JSON.parse(JSON.stringify(stats)));
  assert.equal(reviewUsd(view.mean), '+$1.00');
  assert.equal(reviewUsd(view.tailMean), '+$1.00');
  assert.equal(reviewUsd(view.total), '+$2.01');
  assert.equal(reviewUsd(view.cost, false), '$9,007,199,254,740,993.04');
  assert.equal(reviewUsd(view.lossMean), '—');
  assert.equal(reviewUsd(reviewAmounts({ mean: 1.25 }).mean), '+$1.25');
});

test('matches and totals use exact ledger values even beyond floating point precision', () => {
  const result = similarTrades({ group, selection, context, closed: [
    trade(1, '9007199254740993.000000000000000001', { costExact: '-0.100000000000000002' }),
    trade(2, '-9007199254740993'),
  ] });
  assert.equal(result.stats.total, 1e-18);
  assert.equal(result.stats.mean, 5e-19);
  assert.equal(result.stats.cost, -2e-18);
});

test('the opening spot join excludes future revisions, even after the position closes', () => {
  const candles = Array.from({ length: 14 }, (_, i) => ({
    time: base + i * bar, open: 100, high: 101, low: 99, close: 101, volume: 20,
  }));
  const entry = trade(13, 1);
  const correction = { ...candles[12], close: 99, availableAt: entry.openedAt + 1 };
  const result = similarTrades({ closed: [entry], group, selection, context: spotContext([...candles, correction]) });
  assert.equal(result.coverage.matched, 1);
  const late = spotContext([...candles.slice(0, 12), correction]);
  assert.equal(similarTrades({ closed: [entry], group, selection, context: late }).coverage.missing, 1);
});

test('the offline preview and filtered journal return the same individual round trips', () => {
  const { spot, perp, until } = demoMarket('bulk');
  const { closed } = reconstructPositions(parseHistory(demoHistory(spot.at(-1).time, 'bulk', perp)));
  const lookup = spotContext(spot);
  const cutoff = until - 7 * 86_400_000;
  const current = lookup({ symbol: 'SOL', openedAt: cutoff });
  const expected = closed.filter((p) => p.closedAt <= cutoff && p.side === 'short' &&
    matchesSpotRegime(current, lookup(p)));
  assert.ok(expected.length);
  const result = similarTrades({
    closed, group: accountKey(closed[0]), context: lookup, selection: { cutoff, side: 'short', reference: current },
  });
  assert.deepEqual(result.rows, expected);
  assert.equal(result.stats.count, expected.length);
});
