import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardService } from '../extension/guard-evidence.js';
import '../extension/order-decision.js';
import '../extension/history-market.js';
import '../extension/pause-advice.js';

const { evaluateOrder } = globalThis.PerpAtlasOrderDecision;
const { snapshot, compare } = globalThis.PerpAtlasPauseAdvice;
const account = '1'.repeat(32);
const now = Date.UTC(2026, 11, 8, 12);

// Exercise the service's actual rules and daily evidence shape. Only the
// exchange reads, identity confirmation and input binding are fixtures.
for (const venue of ['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']) {
  for (const symbol of ['SOL', 'BTC', 'ETH']) {
    test(venue + '/' + symbol + ' · local guard and optional observation stay independent', async () => {
      const config = { account, pdaIndex: 0, subaccount: 0, dailyLimit: '10', ruleRevision: 'v1',
        dailyBasis: 'posted-cashflows', timeZone: 'UTC' };
      const data = { status: 'bound', fingerprint: 'input-1', unit: symbol, side: 'long', rawValue: '1', value: 1 };
      for (const [amount, active] of [['-1', false], ['-10', true]]) {
        const service = createGuardService({
          clock: () => now,
          readHistory: async () => ({ cashflows: [{time: now - 1000, amount}], dailyComplete: true,
            closes: [], closesComplete: true }),
          readPosition: async () => '2',
        });
        const evidence = await service(venue, {...config, symbol});
        // The background checks the saved rule revision again after the read.
        evidence.ruleRevision = config.ruleRevision;
        assert.equal(evidence.daily.net, amount);
        assert.equal(evidence.rules[0].status, active ? 'active' : 'inactive');
        const order = { now, routeVerified: true, positionFresh: true, mode: evidence.mode,
          position: evidence.position, rules: evidence.rules, operation: 'order', leg: 'long' };
        const entry = { ...order, effect: 'open', quantity: '1', side: 'buy' };
        const original = evaluateOrder(entry);
        const result = { ...original, side: 'long' };
        assert.equal(result.decision, active ? 'pause' : 'pass');
        const context = { venue, symbol, config, evidence, data, result };
        const source = snapshot(context, now);
        assert.ok(source);
        assert.equal(source.stopUntil, 0, 'local read time cannot certify exchange freshness');
        const suggestion = { key: source.key, at: now, until: source.until, stopUntil: source.stopUntil,
          focus: active ? 'ask_user' : 'review_rule' };
        const observation = compare(source, suggestion, 'enforce', now);
        assert.equal(observation.baseline, active);
        assert.equal(observation.predicted, !active);
        assert.equal(observation.pause, false);
        assert.equal(compare(source, suggestion, 'off', now), null);
        assert.equal(compare(source, suggestion, 'enforce', source.until), null);
        assert.equal(snapshot({...context, evidence:{...evidence, ruleRevision:'v2'}}, now), null);
        assert.equal(snapshot({...context, evidence:{...evidence, account:'other'}}, now), null);
        for (const [operation, quantity, purpose] of [['order','1','reduce'], ['order','2','close'],
          ['reduceOnly','1','reduceOnly'], ['cancel','1','cancel']]) {
          const exit = evaluateOrder({...order, operation, quantity, side:'sell', effect:'close'});
          assert.equal(exit.purpose, purpose);
          assert.equal(exit.decision, 'pass');
          assert.equal(snapshot({...context, data:{...data, side:'short', rawValue:quantity, value:Number(quantity)},
            result:{...exit, side:'short'}}, now), null);
        }
        assert.deepEqual(evaluateOrder(entry), original);
      }
    });
  }
}
