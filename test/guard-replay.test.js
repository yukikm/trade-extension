import assert from 'node:assert/strict';
import test from 'node:test';
import { demoMarket } from '../extension/market.js';
import { demoHistory, parseHistory, reconstructPositions } from '../extension/review.js';
import { replayGuards } from '../extension/guard-replay.js';
import { evaluateRules } from '../extension/order-control.js';

const start = Date.UTC(2026, 10, 30);
const minute = 60_000;
const time = m => start + m * minute;
const both = { dailyLimit: '10', lossThreshold: '10', cooldownMs: 30 * minute };
const fill = (m, price, side = 'buy', extra) => ({
  id: String(m), type: 'fill', account: 'a', venue: 'bulk', symbol: 'SOL', side,
  time: time(m), price, quantity: '1', fee: '0', ...extra,
});
const trade = (m, net, extra) => [fill(m, 100, 'buy', extra), fill(m + 1, 100 + net, 'sell', extra)];
function history(...events) {
  const { closed, open } = reconstructPositions(parseHistory({ version: 1, startsFlat: true, events: events.flat() }, { allowSettlements: true }));
  return [...closed, ...open];
}
const count = scenario => Object.fromEntries(Object.entries(scenario.groups).map(([k, v]) => [k, v.length]));

test('fixed history keeps later evidence, sums avoided losses and forgone profits and removes overlap once', () => {
  const positions = history(trade(0, -10), trade(10, 20), trade(20, -6), trade(35, 3));
  const { scenarios: { daily, cooldown, either }, total, overlap } = replayGuards({ positions, ...both });
  assert.equal(total, '7');
  assert.equal(overlap, 2);
  assert.deepEqual(count(either), { hit: 3, held: 0, add: 0, clear: 1 });
  assert.equal(cooldown.groups.hit.length, 2);
  assert.equal(daily.groups.hit.length, 3);
  assert.equal(either.avoided, '6');
  assert.equal(either.forgone, '23');
  assert.equal(either.remaining, '-10');
  assert.equal(either.difference, '-17');
  assert.equal(either.groups.hit[0].check.daily.time, time(1));
});

test('timezone midnight resets only the daily rule, cooldown ends exactly at the boundary', () => {
  const positions = history(trade(1429, -10), trade(1440, 1), trade(1460, 1));
  const { daily, cooldown } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.hit.length, 0);
  assert.deepEqual(cooldown.groups.hit.map(r => r.position.openedAt), [time(1440)]);
  assert.equal(replayGuards({ positions, ...both, timeZone: 'Asia/Tokyo' }).scenarios.daily.groups.hit.length, 2);
});

test('daily limit uses a calendar date across the New York fall-back hour', () => {
  const m = date => (Date.parse(date) - start) / minute;
  const positions = history(
    trade(m('2026-11-01T01:57:00-04:00'), -10),
    trade(m('2026-11-01T01:02:00-05:00'), 1),
    trade(m('2026-11-01T23:57:00-05:00'), 1),
    trade(m('2026-11-02T00:00:00-05:00'), 1)
  );
  const { daily } = replayGuards({ positions, ...both, timeZone: 'America/New_York' }).scenarios;
  assert.equal(daily.groups.hit.length, 2);
});

test('cash basis recognizes a prior-day partial close, funding and borrow on their own days', () => {
  const positions = history(
    fill(1420, 100, 'buy', { quantity: 2 }),
    fill(1430, 97, 'sell'),
    { ...fill(1441), type: 'funding', amount: '2' },
    { ...fill(1442), type: 'borrow', amount: '0.5' },
    trade(1443, 1, { symbol: 'BTC' }),
    fill(1446, 110, 'sell'),
    trade(1447, 1, { symbol: 'ETH' })
  );
  const sample = positions.filter(p => p.symbol !== 'SOL');
  const { daily } = replayGuards({ positions, sample, dailyLimit: '2.5' }).scenarios;
  assert.equal(daily.groups.hit.length, 2);
  assert.equal(daily.groups.hit[0].check.daily.amount, '-2.5');
  assert.equal(daily.groups.hit[0].check.daily.time, time(1442));
  assert.equal(replayGuards({ positions, sample, dailyLimit: '2.51' }).scenarios.daily.groups.hit.length, 0);
});

test('open trades and filtered-out markets post costs and reweight only the remaining basis', () => {
  const positions = history(
    fill(1, 100, 'buy', { quantity: 2, fee: '0.25' }), fill(2, 110, 'sell'),
    fill(3, 120), fill(4, 95, 'sell'), trade(5, 1, { symbol: 'ETH' })
  );
  const { daily } = replayGuards({ positions, sample: [positions[0]], dailyLimit: '5.25' }).scenarios;
  assert.equal(daily.groups.hit[0].check.daily.amount, '-5.25');
  assert.equal(daily.groups.hit[0].check.daily.time, time(4));
});

test('the initial fill cannot pause itself, and add-only exposure has no separable outcome', () => {
  for (const sameOrder of [true, false]) {
    const positions = history(
      fill(0, 100, 'buy', { fee: 10, orderId: 'one' }),
      fill(1, 100, 'buy', { orderId: sameOrder ? 'one' : 'two' }),
      fill(2, 120, 'sell', { quantity: '2' })
    );
    const { daily } = replayGuards({ positions, ...both }).scenarios;
    assert.equal(daily.groups.hit.length, 0);
    assert.equal(daily.groups.add.length, sameOrder ? 0 : 1);
    assert.equal(daily.forgone, sameOrder ? '0' : null);
  }
});

test('a tied add sees earlier fees on the same position, except on a split order', () => {
  for (const sameOrder of [false, true]) {
    const positions = history(
      fill(0, 100, 'buy', { id: 'a', fee: 10, orderId: 'one' }),
      fill(0, 100, 'buy', { id: 'b', orderId: sameOrder ? 'one' : 'two' }),
      fill(1, 101, 'sell', { quantity: 2 })
    );
    const { daily } = replayGuards({ positions, ...both }).scenarios;
    assert.equal(daily.groups.add.length, sameOrder ? 0 : 1);
    assert.equal(daily.groups.clear.length, sameOrder ? 1 : 0);
  }
});

test('ordered flattening and recovery do not hide an earlier tied partial-close loss', () => {
  const positions = history(
    fill(0, 100, 'buy', { quantity: 2 }),
    fill(1, 90, 'sell', { id: 'partial' }),
    fill(1, 100, 'buy', { id: 'add' }),
    fill(1, 110, 'sell', { id: 'close', quantity: 2 }),
    trade(2, 3)
  );
  const { daily } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.add[0].check.daily.amount, '-10');
  assert.equal(daily.groups.hit[0].check.daily.amount, '-10');
  const simultaneous = history(trade(0, 20, { symbol: 'ETH' }));
  const mixed = replayGuards({ positions: [...simultaneous, ...positions], sample: positions, ...both });
  assert.equal(mixed.scenarios.daily.groups.held.length, 2);
});

test('a later settlement adjustment cannot leak into an earlier trigger', () => {
  const positions = history(
    fill(0, 100, 'buy', { quantity: 2 }), fill(1, 91, 'sell'), trade(2, 0, { symbol: 'ETH' }),
    fill(5, 101, 'sell', { settlement: { source: 'BULK closed positions', gross: '-10', fees: '0', funding: '0' } }),
    trade(6, 0, { symbol: 'ETH' })
  );
  const { daily } = replayGuards({ positions, ...both }).scenarios;
  assert.deepEqual(daily.groups.hit.map(r => r.position.openedAt), [time(6)]);
  assert.equal(daily.groups.hit[0].check.daily.amount, '-10');
});

test('another account, exchange, import source or subaccount cannot trigger the selected scope', () => {
  const positions = history(
    trade(0, -10, { account: 'b' }), trade(2, -10, { venue: 'pacifica' }),
    trade(4, -10, { subaccount: '1' }), trade(6, -10), trade(8, 1)
  );
  positions[1].native = true;
  const { either } = replayGuards({ positions, sample: [positions[0]], ...both }).scenarios;
  assert.equal(either.groups.clear.length, 1);
});

test('ties are unknown only when ordering could change the outcome, even after recovery', () => {
  const positions = history(trade(0, -10), trade(0, 12, { symbol: 'ETH' }), trade(1, 1, { symbol: 'BTC' }), trade(3, 1));
  const { daily, cooldown, either } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.held.length, 2);
  assert.equal(cooldown.groups.held.length, 1);
  assert.equal(cooldown.groups.hit.length, 1);
  assert.equal(either.groups.hit.length, 1);
  assert.equal(either.groups.held[0].check.cooldown.status, 'tie');
  assert.equal(replayGuards({ positions, dailyLimit: '11' }).scenarios.daily.groups.held.length, 0);
});

test('submillisecond ordering and the cooldown endpoint are preserved without rounding', () => {
  const positions = history(
    fill(0, 100), fill(1, 90, 'sell', { subMs: '55' }),
    fill(31, 100, 'buy', { subMs: '54' }), fill(32, 105, 'sell'),
    fill(31, 100, 'buy', { subMs: '55', symbol: 'ETH' }), fill(32, 100, 'sell', { symbol: 'ETH' })
  );
  const { cooldown } = replayGuards({ positions, ...both }).scenarios;
  assert.deepEqual(cooldown.groups.hit.map(r => r.position.symbol), ['SOL']);
});

test('an imported Phoenix close can trigger a cooldown without assigning funding to a day', () => {
  const positions = history(trade(0, -10), trade(5, 1)).map(p => ({ ...p, native: true, venue: 'phoenix' }));
  const { daily, cooldown, either } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.held.length, 2);
  assert.equal(daily.remaining, null);
  assert.equal(cooldown.groups.hit.length, 1);
  assert.equal(either.groups.hit.length, 1);
  assert.equal(either.groups.held.length, 1);
});

test('Phoenix and GMTrade final-close replay charges a position once on its closing day and keeps trade P&L separate', () => {
  for (const venue of ['phoenix','gmtrade']) {
    const positions = history(trade(1439, -10), trade(1442, 2), trade(2880, -1)).map(p => ({
      ...p, native:true, venue, ...(venue === 'gmtrade' && {
        tradeCostExact:p.costExact, tradeNetExact:p.netExact, netExact:null, costExact:null,
        events:p.events.map(e => ({...e, type:'gmtrade'})),
      }),
    }));
    const options = {positions, ...both, dailyBasis:'closed-positions'};
    const {total,scenarios} = replayGuards(options);
    assert.equal(total, '-9');
    for (const scenario of Object.values(scenarios)) {
      assert.deepEqual(scenario.groups.hit.map(r => r.position), [positions[1]]);
      assert.equal(scenario.forgone, '2');
      assert.equal(scenario.remaining, '-11');
    }
    if (venue === 'gmtrade') {
      assert.ok(positions.every(p => p.netExact === null));
      positions[2].tradeNetExact = null;
      const result = replayGuards(options);
      assert.equal(result.excluded, 1);
      assert.equal(result.scenarios.daily.groups.held.length, 1);
    }
  }
});

test('native replay uses chain order for tied closes, without ordering unrelated RPC transactions in one slot', () => {
  for (const venue of ['phoenix', 'gmtrade']) {
    for (const lossFirst of [true,false]) {
      const positions = history(trade(0, -10), trade(0, 12, {symbol:'ETH'}), trade(3, 1)).map(p => ({
        ...p, native:true, venue,
        ...(venue === 'gmtrade' && {tradeNetExact:p.netExact, tradeCostExact:p.costExact}),
        events:p.events.map((event, i) => {
          const order = (Number(p.netExact) < 0) === lossFirst ? 1 : 2;
          const slot = p.openedAt === time(3) ? i + 3 : i + 1;
          return venue === 'phoenix' ? {...event, id:slot + '/' + order + '/0'}
            : {...event, type:'gmtrade', slot, recordId:String(slot).padStart(12,'0') + '-Abcde-00000' + order + '-000000-000001'};
        }),
      }));
      const run = () => replayGuards({positions, sample:[positions[0]], ...both, dailyBasis:'closed-positions'}).scenarios;
      assert.equal(run().daily.groups[lossFirst ? 'hit' : 'clear'].length, 1, venue);
      assert.equal(run().cooldown.groups.hit.length, 1);
      if (venue === 'gmtrade') {
        for (const p of positions) for (const e of p.events) {
          delete e.recordId;
          e.signature = p.symbol;
          e.instruction = '0.1';
        }
        assert.equal(run().daily.groups.held.length, 1);
      }
    }
  }
});

test('Jupiter books collateral-moving fees, borrowing and trading costs exactly once', () => {
  const positions = history(trade(0, -10), trade(5, 0)).map(p => ({ ...p, native: true, venue: 'jupiter' }));
  positions[1].events = [
    { type: 'usdFill', action: '新規', time: time(0), fee: '0.5', borrow: '0', gross: null },
    { type: 'collateral', action: '担保移動', time: time(0.5), fee: '0.5', borrow: '0.25', gross: '0' },
    { type: 'usdFill', action: '決済', time: time(1), fee: '0.25', borrow: '0.5', gross: '-8' },
  ];
  const { daily } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.hit[0].check.daily.amount, '-10');
  assert.equal(replayGuards({ positions, dailyLimit: '10.01' }).scenarios.daily.groups.hit.length, 0);
  delete positions[1].events[2].gross;
  assert.equal(replayGuards({ positions, ...both }).scenarios.daily.groups.held.length, 1);
});

test('missing close amounts remain unknown and cannot silently count as zero', () => {
  const positions = history(trade(0, -10), trade(10, 1));
  positions[1].netExact = null;
  const report = replayGuards({ positions, ...both });
  assert.equal(report.excluded, 1);
  assert.equal(report.scenarios.cooldown.groups.held.length, 1);
  assert.equal(report.scenarios.cooldown.remaining, null);
});

test('exact precision and reference live rules agree throughout a mixed ledger', () => {
  const positions = history(...[-2, -8, 10, -12, 6, -15, 1, 2, -3].map((net, i) => trade(i * 12, net)));
  const { daily, cooldown } = replayGuards({ positions, ...both }).scenarios;
  for (const p of positions) {
    const prior = positions.filter(other => other.closedAt < p.openedAt);
    const rules = evaluateRules({
      ...both, now: p.openedAt, dailyComplete: true, closesComplete: true,
      closes: prior.map(t => ({ time: t.closedAt, pnl: t.netExact })),
      cashflows: prior.map(t => ({ time: t.closedAt, amount: t.netExact })),
    });
    for (const [index, report] of [daily, cooldown].entries())
      assert.equal(report.groups.hit.some(row => row.position === p), rules[index].status === 'active');
  }
  const tiny = history(fill(0, 1), fill(1, '0.999999999999999999', 'sell'), trade(3, 10));
  const threshold = '0.000000000000000001';
  assert.equal(replayGuards({ positions: tiny, dailyLimit: threshold }).scenarios.daily.groups.hit.length, 1);
});

test('invalid rules cannot masquerade as zero triggered orders', () => {
  const positions = history(trade(0, 1));
  for (const params of [{}, { dailyLimit: '0' }, { lossThreshold: '1', cooldownMs: 63_000 },
    { dailyLimit: '1', timeZone: 'Mars' }, { dailyLimit: '-1' }, { dailyLimit: '0.0000000000000000001' }])
    assert.throws(() => replayGuards({ positions, ...params }));
  assert.deepEqual(Object.keys(replayGuards({ positions, lossThreshold: '1', cooldownMs: minute }).scenarios), ['cooldown']);
});

test('bundled demo has reproducible combined results distinct from either single rule', () => {
  const market = demoMarket();
  const positions = reconstructPositions(parseHistory(demoHistory(market.spot.at(-1).time, 'bulk', market.perp))).closed;
  const report = replayGuards({ positions, dailyLimit: '2', lossThreshold: '3', cooldownMs: 900 * minute });
  assert.equal(report.count, 48);
  assert.equal(report.overlap, 4);
  const { either, daily, cooldown } = report.scenarios;
  assert.deepEqual([daily, cooldown, either].map(r => r.groups.hit.length), [6, 10, 12]);
  assert.deepEqual([report.total, either.avoided, either.forgone, either.remaining], ['4.79131586', '18.88610982', '19.71347465', '3.96395103']);
});

test('a verified resting BULK order uses the click time without moving its cash posting', () => {
  const positions = history(trade(5, -10, { symbol: 'BTC' }), trade(10, 7), trade(15, 1));
  const target = positions[1], first = target.events[0];
  const claim = { plan: { capture: { purpose: 'open' }, time: time(1) }, fills: [first] };
  first.planId = 'linked';
  const linkedPlans = new Map([[target, new Map([['linked', claim]])]]);
  const compare = () => replayGuards({ positions, linkedPlans, ...both });
  assert.equal(compare().clicks, 0, 'an imported plan ID alone cannot retime an entry');
  first.bulkOrder = { orderId: 'match' };
  const report = compare();
  assert.equal(report.clicks, 1);
  assert.equal(report.scenarios.either.groups.hit.length, 1);
  assert.equal(report.scenarios.either.groups.hit[0].position, positions[0]);
  assert.equal(report.scenarios.either.groups.clear.find(r => r.position === target).check.event.time, time(1));
  claim.reason = 'conflicting links';
  assert.equal(compare().clicks, 0);
  assert.equal(compare().scenarios.either.groups.hit.length, 2);
});

test('a resting increase uses its own earlier click without becoming the opening decision', () => {
  const positions = history(trade(4, -10, { symbol: 'BTC' }),
    fill(10, 100), fill(11, 101), fill(12, 103, 'sell', { quantity: 2 }));
  const target = positions[0], [first, add] = target.events;
  const claims = new Map(), linkedPlans = new Map([[target, claims]]);
  function bind(fill, purpose, when) {
    fill.bulkOrder = { orderId: fill.id };
    fill.planId = purpose;
    claims.set(purpose, { plan: { capture: { purpose }, time: time(when) }, fills: [fill] });
  }
  bind(add, 'increase', 1);
  const replay = () => replayGuards({ positions, sample: [target], linkedPlans, ...both });
  assert.equal(replay().clicks, 0);
  assert.equal(replay().scenarios.either.groups.hit[0].check.event.time, time(10));
  bind(first, 'open', 2);
  const result = replay();
  assert.equal(result.clicks, 1);
  assert.equal(result.scenarios.either.groups.clear[0].check.event.time, time(2));
});

test('a reversal posts its two fee shares and realized gain atomically', () => {
  const positions = history(
    fill(0, 100), fill(1, 103, 'sell', { quantity: '2', fee: '2' }),
    fill(2, 103), trade(3, 1)
  );
  const { daily } = replayGuards({ positions, dailyLimit: '1' }).scenarios;
  assert.equal(daily.groups.held.length, 0);
  assert.equal(daily.groups.clear.length, 3);
});

test('a reversal cannot pause itself, but its loss is visible to other orders', () => {
  const positions = history(
    fill(0, 100), fill(1, 90, 'sell', { quantity: 2 }), fill(2, 90),
    trade(1, 2, { symbol: 'BTC' }), trade(3, 2)
  );
  for (const { groups } of Object.values(replayGuards({ positions, ...both }).scenarios)) {
    assert.deepEqual(groups.held.map(r => r.position.symbol), ['BTC']);
    assert.deepEqual(groups.hit.map(r => r.position.openedAt), [time(3)]);
    assert.ok(groups.clear.some(r => r.position.side === 'short'));
  }
});

test('BULK settlement shares can differ from proportional reversal fees without changing the daily posting', () => {
  const settlement = (gross, fees) => ({ source: 'BULK closed positions', gross, fees, funding: '0' });
  const ledger = (first, last) => history(
    fill(0, 110, 'buy', { fee: '0.02' }),
    fill(1, 100, 'sell', { quantity: 2, fee: '0.02', settlement: settlement('-10', first) }),
    fill(2, 99, 'buy', { fee: '0.02', settlement: settlement('1', last) }),
    trade(3, 10)
  );
  const check = (first, last, limit = '10.04') => {
    const positions = ledger(first, last);
    return replayGuards({ positions, sample: [positions[0]], dailyLimit: limit }).scenarios.daily.groups;
  };
  const [hit] = check('0.031', '0.029').hit;
  assert.equal(hit.check.daily.amount, '-10.04');
  assert.equal(hit.check.daily.time, time(1));
  assert.equal(check('0.031', '0.029', '10.041').clear.length, 1);
  for (const [first, last] of [['0.031', '0.03'], ['0.041', '0.019'], ['0.019', '0.041']])
    assert.equal(check(first, last).held[0].check.daily.status, 'costs');
});

test('a settlement fee mismatch holds daily analysis while leaving the verified net cooldown available', () => {
  const positions = history(
    fill(0, 100),
    fill(1, 91, 'sell', { settlement: { source: 'BULK closed positions', gross: '-9', fees: '1', funding: '0' } }),
    trade(5, 1), trade(1440, 1)
  );
  const { daily, cooldown } = replayGuards({ positions, ...both }).scenarios;
  assert.equal(daily.groups.held.length, 1);
  assert.equal(daily.groups.held[0].check.daily.status, 'costs');
  assert.equal(cooldown.groups.hit.length, 1);
});
