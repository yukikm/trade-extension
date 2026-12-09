import test from 'node:test';
import assert from 'node:assert/strict';
import { replayExit } from '../extension/exit-replay.js';

const MIN = 60_000;
const options = () => ({
  venue: 'bulk',
  holdMinutes: 15,
  asOf: 40 * MIN,
  feeBps: 10,
  slippageBps: 0,
  carryBpsPerHour: 12,
  perp: [{ time: 20 * MIN, open: 110, high: 110, low: 110, close: 110, volume: 2 }],
  position: {
    venue: 'bulk',
    symbol: 'SOL-USD',
    side: 'long',
    openedAt: 1 * MIN,
    closedAt: 35 * MIN,
    netExact: '10',
    events: [
      { type: 'fill', action: '新規', time: 1 * MIN, quantity: '1', price: '100', fee: '.1' },
      { type: 'fill', action: '増玉', time: 5 * MIN, quantity: '2', price: '101', fee: '.2' },
      { type: 'funding', action: '資金調達', time: 10 * MIN, amount: 30 },
      { type: 'fill', action: '決済', time: 35 * MIN, quantity: '3', price: '103', fee: '.5' },
    ],
  },
});

test('各入口を固定し、出口だけを変更して費用と合計を再計算する', () => {
  const result = replayExit(options());
  assert.equal(result.status, 'reference');
  assert.equal(result.exitTime, 20 * MIN);
  assert.equal(result.quantity, 3);
  assert.equal(result.gross, 28);
  assert.equal(result.entryFees, 0.3);
  assert.equal(result.exitFee, 0.33);
  assert.equal(result.carry, 0.0986);
  assert.equal(result.net, 27.2714);
  assert.equal(result.difference, 17.2714);
});

test('ショート出口・反対向きのスリッページと資金調達の受取を反映する', () => {
  const inputs = options();
  inputs.position.side = 'short';
  const result = replayExit({ ...inputs, slippageBps: 2, carryBpsPerHour: -12 });
  assert.equal(result.exitPrice, 110.022);
  assert.equal(result.gross, -28.066);
  assert.equal(result.carry, -0.0986);
});

test('時刻・市場・増玉・約定可能性の不一致を推定保留にする', () => {
  const inputs = options();
  assert.equal(replayExit({ ...inputs, venue: 'phoenix' }).net, null);
  assert.equal(replayExit({ ...inputs, symbol: 'BTC' }).net, null);
  assert.equal(replayExit({ ...inputs, perp: [] }).net, null);
  assert.equal(replayExit({ ...inputs, asOf: 30 * MIN }).net, null);
  inputs.position.events[1].time = 20 * MIN;
  assert.equal(replayExit(inputs).status, 'held');
});

test('BULK exit replay reads only the matching public USD contract and a UTC day', async () => {
  const { loadBulkExitDay, bulkExitMarket } = await import('../extension/market.js');
  assert.equal(bulkExitMarket('SOL'), 'SOL-USD');
  assert.equal(bulkExitMarket('ETH/USDC'), null);
  assert.equal(bulkExitMarket('SOL-PERP'), null);
  const exitTime = Date.UTC(2026, 10, 16, 12, 15);
  const now = exitTime + 86400000;
  const day = Date.UTC(2026, 10, 16);
  const perp = await loadBulkExitDay('NEAR-USD', exitTime, { now, fetcher: async (href, opts) => {
    const url = new URL(href);
    assert.equal(opts.credentials, 'omit');
    assert.equal(url.searchParams.get('symbol'), 'NEAR-USD');
    assert.equal(Number(url.searchParams.get('startTime')), day);
    assert.equal(Number(url.searchParams.get('endTime')), day + 86400000 - 1);
    return Response.json([[exitTime, 110, 110, 110, 110, 10], [exitTime - 1, 55, 55, 55, 55, 4]]);
  } });
  const input = options();
  input.position.symbol = 'NEAR-USD';
  const shift = exitTime - 20 * MIN;
  input.position.openedAt += shift;
  input.position.closedAt += shift;
  for (const e of input.position.events) e.time += shift;
  const result = replayExit({ ...input, venue:'bulk', symbol:'NEAR', perp, asOf:now });
  assert.equal(result.net,27.2714);
  assert.equal(replayExit({ ...input, venue:'bulk', symbol:'NEAR', perp:[], asOf:now }).missingExitBarAt,exitTime);
  assert.equal(replayExit({ ...input, venue:'bulk', symbol:'NEAR', perp, asOf:exitTime }).status,'held');
});
