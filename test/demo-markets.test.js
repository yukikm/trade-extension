import test from 'node:test';
import assert from 'node:assert/strict';
import { demoMarket } from '../extension/market.js';
import { demoOrderPlan, demoHistory } from '../extension/review.js';
import { reviewHistory, reviewPositions } from '../extension/review-history.js';
import { reviewSpotCache } from '../extension/review-spot.js';
import { orderIndex, indexPlanFills } from '../extension/plan-link.js';
import { compareExecution } from '../extension/plan-review.js';
import { createExitMarkets, missingExitDays } from '../extension/exit-markets.js';
import { compareExits } from '../extension/exit-comparison.js';

for (const symbol of ['BTC', 'ETH', '1000PEPE', 'HYPE', 'FUTURE.V2']) {
  test(symbol + ' replay covers five venues with symbol-specific plans, entries, spot matches and exits', () => {
    const other = symbol === 'BTC' ? 'ETH' : 'BTC';
    for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) {
      const {spot,perp,until,spotSource,perpSource} = demoMarket(venue,symbol);
      assert.ok(spotSource.includes(symbol) && perpSource.includes(symbol));
      assert.equal(perp.length, 8640);
      assert.equal(spot.length, perp.length);
      const file = reviewHistory({demo:true,venue,spot,perp,sourceSymbol:symbol});
      const positions = reviewPositions(file);
      assert.equal(positions.closed.length,48);
      const ctx = reviewSpotCache(symbol).context(spot);
      assert.ok(positions.closed.every(p => p.symbol === symbol && p.account === 'demo' && p.venue === venue &&
        ctx(p)?.volumeRatio > 0 && !ctx({...p, symbol:other})));
      const plan = demoOrderPlan(venue,symbol);
      const reference = perp.find(bar => bar.availableAt === plan.time);
      assert.equal(plan.entryPrice, Number(reference.close.toFixed(8)));
      const claims = indexPlanFills(positions,[plan],'demo',orderIndex(positions));
      const [position] = positions.closed;
      const claim = claims.get(position).get(plan.id);
      assert.equal(claim.reason,undefined);
      assert.equal(claim.fills.length,2);
      assert.ok(claim.fills.every(e => plan.time < e.time && e.symbol === symbol));
      const report = compareExecution(position,plan,claim.fills);
      assert.equal(report.scenarios.length,2);
      assert.ok(report.scenarios.every(row => row.attribution));
      const marketFor = createExitMarkets({venue, demo:true, perp, historicalExits:{sourceSymbol:symbol}});
      assert.equal(marketFor({...position, symbol:other}),null);
      assert.equal(marketFor({...position, symbol:'SOL'}),null);
      const comparison = compareExits({positions:positions.closed,venue,asOf:until,marketFor,minutes:[15,30,60]});
      assert.equal(comparison.common,48);
      assert.deepEqual(missingExitDays(comparison.rows, marketFor), []);
    }
  });
}
test('replay keeps separate market IDs and rejects unsupported input', () => {
  const ids = new Set();
  for (const symbol of ['SOL','BTC','ETH']) {
    const {perp,until} = demoMarket('bulk',symbol);
    for (const e of demoHistory(until,'bulk',perp,symbol).events) ids.add(e.id);
    assert.equal(demoHistory(until,'bulk',[],symbol).events.every(e => e.symbol === symbol),true);
  }
  assert.equal(ids.size,48*4*3);
  assert.throws(() => demoMarket('bulk','../DOGE'),RangeError);
  assert.throws(() => demoOrderPlan('bulk','__proto__'),RangeError);
});
