import test from 'node:test';
import assert from 'node:assert/strict';
import { compareExits } from '../extension/exit-comparison.js';
import { createExitMarkets, loadExitDays, missingExitDays } from '../extension/exit-markets.js';
import { replayExit } from '../extension/exit-replay.js';
import { exitContract } from '../extension/market.js';

const t = Date.UTC(2026, 11, 1), bar = 300_000, now = t + 2 * 86400000;
const candle = (time, open) => ({ time, open, high: open, low: open, close: open, volume: null });
const jup = {
  native: true, venue: 'jupiter', side: 'long', symbol: 'SOL', openedAt: t, closedAt: t + bar,
  netExact: '9', costExact: '1', grossExact: '10', events: [
    { type: 'usdFill', action: '新規', time: t, sizeUsd: '100', price: '50', fee: '0.1', borrow: '.2' },
    { type: 'collateral', action: '担保移動', time: t + 1, fee: '0.1' },
    { type: 'usdFill', action: '増玉', time: t + 2, sizeUsd: '10', price: '40', fee: '0.1' },
    { type: 'usdFill', action: '決済', time: t + bar, sizeUsd: '110', price: '55', fee: '0.5' },
  ],
};
const gm = {
  native: true, venue: 'gmtrade', historySource: 'indexer', side: 'short', symbol: 'SOL',
  market: '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', openedAt: t, closedAt: t + bar,
  netExact: null, costExact: null, tradeNetExact: '2', tradeCostExact: '0.2', events: [
    { type: 'gmtrade', action: '新規', time: t, quantitySol: '2', executionUsd: '50', fees: { order: { valueUsd: '0.1' } } },
    { type: 'gmtrade', action: '最終決済', time: t + bar },
  ],
};
const simulate = (position, perp, overrides = {}) => replayExit({ position, venue: position.venue,
  priceBasis: 'oracle', symbol: position.symbol, asOf: now, holdMinutes: 15, feeBps: 0, slippageBps: 0, perp, ...overrides });

test('Jupiter applies each USD return separately, leaving quantity unasserted and replacing actual carry', () => {
  const inputs = [candle(t + 3 * bar, 60)];
  const result = simulate(jup, inputs);
  assert.equal(result.gross, 25);
  assert.equal(result.quantity, null);
  assert.equal(result.netExact, '24.8');
  assert.equal(result.differenceExact, '15.8');
  assert.match(result.assumptions, /Pyth/);
  assert.equal(simulate(jup, inputs, { priceBasis: 'trade' }).status, 'held');
  assert.equal(simulate(jup, inputs, { asOf: t + 4 * bar - 1 }).status, 'held');
  assert.equal(simulate(jup, [...inputs, candle(t + 3 * bar, 59)]).status, 'held');
  assert.equal(simulate({ ...jup, netExact: null }, inputs).status, 'held');
  assert.equal(exitContract('jupiter', 'SOL'), null);
  assert.equal(exitContract('jupiter', 'SOL', 'oracle'), 'SOL');
  assert.equal(exitContract('phoenix', 'SOL', 'oracle'), null);
});

test('only verified GMTrade trade results can enter the common cohort, with no wallet P&L substitution', () => {
  const marketFor = createExitMarkets({ venue: gm.venue, priceBasis: 'oracle',
    perp: [candle(t + 3 * bar, 45), candle(t + 6 * bar, 52)] });
  const comparison = compareExits({ positions: [gm, { ...gm, historySource: 'file' },
    { ...gm, tradeNetExact: null }, { ...gm, tradeHoldReason: 'claim' }], marketFor,
    venue: gm.venue, asOf: now, feeBps: 0, slippageBps: 0, minutes: [15, 30] });
  assert.equal(comparison.common, 1);
  assert.equal(comparison.actual.total, '2');
  assert.deepEqual(comparison.scenarios.map(row => row.total), ['9.9', '-4.1']);
  assert.deepEqual(comparison.scenarios.map(row => row.difference), ['7.9', '-6.1']);
  assert.equal(gm.netExact, null);
});

test('GMTrade BTC uses USD deltas and the prior close, never an inferred base unit or candle still forming', () => {
  const p = { ...gm, symbol: 'BTC', market: 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8',
    events: [{ ...gm.events[0], beforeUsd: '0', afterUsd: '100' }, gm.events[1]] };
  const inputs = [candle(t, 70000), candle(t + 3 * bar, 81000)];
  assert.equal(simulate(p, inputs).missingExitBarAt, t - bar);
  const result = simulate(p, [candle(t - bar, 90000), ...inputs]);
  assert.equal(result.quantity, null);
  assert.equal(result.netExact, '9.9');
});

test('GMTrade does not request entry prices for an unfinished exit or a later increase', () => {
  const entry = { ...gm.events[0], beforeUsd: '0', afterUsd: '100' };
  const p = { ...gm, symbol: 'BTC', market: 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8',
    events: [entry, gm.events[1]] };
  const increased = { ...p, closedAt: t + 4 * bar, events: [entry,
    { ...entry, action: '増玉', time: t + 3 * bar, beforeUsd: '100', afterUsd: '110' },
    { ...gm.events[1], time: t + 4 * bar }] };
  const pending = simulate(p, [], { asOf: t + bar, holdMinutes: 60 });
  const invalid = simulate(increased, []);
  assert.match(pending.reason, /未確定/);
  assert.match(invalid.reason, /増玉/);
  const lookup = createExitMarkets({ venue: gm.venue, priceBasis: 'oracle' });
  assert.deepEqual(missingExitDays([{ position: p, results: [pending, invalid] }], lookup), []);
});

test('GMTrade fetches one rolling window per symbol and leaves prices older than the feed unavailable', async () => {
  const historicalExits = { bars: new Map() }, venue = 'gmtrade';
  const lookup = () => createExitMarkets({ venue, historicalExits, priceBasis: 'oracle' });
  const rows = [{ position: gm, results: [t + bar, t + 86400000, t - 3 * 86400000].map(missingExitBarAt => ({ missingExitBarAt })) }];
  const days = missingExitDays(rows, lookup());
  assert.equal(days.length, 1);
  const result = await loadExitDays(days, { venue, historicalExits, now, fetcher: async (href, opts) => {
    assert.equal(opts.credentials, 'omit');
    assert.deepEqual(Object.fromEntries(new URL(href).searchParams), { tokenSymbol: 'SOL', period: '5m', limit: '1000' });
    return Response.json({ tokenSymbol: 'SOL', period: '5m', candles: [t + bar, t + 86400000, t - 3 * 86400000, now]
      .map(time => [time / 1000, 60, 65, 55, 58]) });
  } });
  assert.equal(result.completed, 1, result.lastError);
  assert.deepEqual(lookup()(gm).perp.map(b => b.time), [t + bar, t + 86400000]);
  assert.deepEqual(missingExitDays(rows, lookup()), []);
});

test('GMTrade retains sub-18-decimal USD results when comparing a SOL close with the exchange', () => {
  // One atom at a price difference of 1e-11 USD yields the smallest GMTrade USD unit.
  const p = { ...gm, grossExact: '0.00000000000000000001', tradeNetExact: '0.00000000000000000001',
    tradeCostExact: '0', events: [
      { ...gm.events[0], quantitySol: '0.000000001', executionUsd: '50.00000000001', fees: { order: { valueUsd: '0' } } },
      gm.events[1],
    ] };
  const result = simulate(p, [candle(t + 3 * bar, 50)]);
  assert.equal(result.netExact, p.tradeNetExact);
  assert.equal(result.differenceExact, '0');
});

test('a late dashboard load cannot revive a conflicting GMTrade reference or replace the entry close', async () => {
  const venue = 'gmtrade', historicalExits = { sourceSymbol: 'BTC', bars: new Map() };
  const p = { ...gm, symbol: 'BTC', market: 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8',
    events: [{ ...gm.events[0], beforeUsd: '0', afterUsd: '100' }, gm.events[1]] };
  const entrance = t - bar, exit = t + 3 * bar;
  const load = async candles => {
    const result = await loadExitDays([{ contract: 'BTC', time: t }], { venue, historicalExits, now,
      fetcher: async () => Response.json({ tokenSymbol: 'BTC', period: '5m', candles }) });
    assert.equal(result.completed, 1, result.lastError);
  };
  const lookup = perp => createExitMarkets({ venue, historicalExits, perp, priceBasis: 'oracle' })(p).perp;
  const before = [entrance / 1000, 90, 92, 88, 90], after = [exit / 1000, 82, 83, 81, 82];
  await load([before, after]);
  assert.equal(simulate(p, lookup([])).status, 'reference');
  const changed = { ...candle(entrance, 90), high: 92, low: 88, close: 91 };
  assert.equal(simulate(p, lookup([changed])).status, 'held');
  await load([before, [exit / 1000, 81, 83, 81, 82]]);
  assert.equal(simulate(p, lookup([])).status, 'held');
  assert.equal(simulate(p, lookup([candle(exit, 82)])).status, 'held');
});
