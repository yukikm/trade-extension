import test from 'node:test';
import assert from 'node:assert/strict';
import { withNativeReferences, referenceId } from '../extension/native-plan-link.js';
import { orderIndex, applyOrderLinks, indexPlanFills, eligiblePlans, confirmPlanOrder, retainOrderLinks } from '../extension/plan-link.js';
import { compareExecution } from '../extension/plan-review.js';

const events = {
  phoenix: { type:'fill', id:'3/0/1', side:'buy', quantity:'2', price:'50', fee:'0.05' },
  jupiter: { type:'usdFill', id:'jupiter-tx', sizeUsd:'100', price:'50', fee:'0.05', borrow:'0.10' },
  gmtrade: { type:'gmtrade', id:'gmtrade-instruction', order:'order-key', beforeUsd:'0', afterUsd:'100',
    market:'6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', side:'long', executionUsd:'50', quantitySol:'2',
    deltaAtoms:'2000000000', executionPerAtom:'0.00000005', fees:{ order:{valueUsd:'0.1'} } },
};
const history = { events:[] };
function setup(venue, overrides = {}) {
  const first = { time:10, action:'新規', ...events[venue], ...(overrides.market && {market:overrides.market}) };
  const position = {
    native:true, id:'native-' + venue, account:'wallet', venue, side:'long', symbol:'SOL',
    subaccount:venue === 'phoenix' ? 'PDA 0 / 0' : null, openedAt:10, closedAt:20,
    ...(venue === 'gmtrade' ? { market:first.market, historySource:'rpc', marketName:'SOL/USD [USDC-USDC]',
      tradeCostExact:'0.30', tradeNetExact:'9.7', costExact:null, netExact:null } : { costExact:'0.30', netExact:'9.7' }),
    events:[first, { time:20, id:'exit', action:'決済', type:first.type, quantity:'2', price:'55', side:'sell' }],
    ...overrides,
  };
  const input = { closed:[position], open:[] };
  const positions = withNativeReferences(input);
  const p = positions.closed[0], index = orderIndex(positions);
  const plan = { id:'plan', mode:'live', dataMode:'live-order', venue, side:'long', account:p.account,
    subaccount:p.subaccount, symbol:'SOL', time:8, savedAt:9, inputUnit:'SOL', inputValue:2, notional:100,
    entryPrice:50, takeProfitPrice:55, stopLossPrice:45, exits:{ takeProfit:10, stopLoss:-10 },
    holdMinutes:15, feeBps:0, carryBpsPerHour:0, slippageBps:0 };
  return { input, plan, positions, p, index, bind:(candidate = plan) => confirmPlanOrder(candidate,p,first.id,index,history,[]) };
}
for (const venue of Object.keys(events)) {
  test(venue + ' links by an explicit entry without altering native snapshots or guessing quantities', () => {
    const { input, p, positions, plan, index, bind } = setup(venue);
    const link = bind();
    assert.equal(referenceId(link), events[venue].id);
    assert.equal(link.orderId, undefined);
    assert.equal(index.size, 1);
    applyOrderLinks([link], index);
    const claim = indexPlanFills(positions, [plan], 'live', index).get(p).get(plan.id);
    assert.equal(claim.reason, undefined);
    const report = compareExecution(p, plan, claim.fills);
    assert.equal(report.quantity.actual, venue === 'jupiter' ? null : '2');
    assert.equal(report.price.actual, '50');
    assert.equal(report.value.actual, '100');
    assert.equal(report.fees, {phoenix:'0.05', jupiter:'0.15', gmtrade:'0.1'}[venue]);
    assert.equal(report.scenarios[0].net.delta, '-0.3');
    assert.equal(report.scenarios[1].net.delta, '19.7');
    assert.equal(input.closed[0].events[0].planId, undefined);
    assert.equal(input.closed[0].events[0].nativeEntryId, undefined);
    assert.deepEqual(retainOrderLinks([link], orderIndex(withNativeReferences(input))), [link]);
    input.closed[0].events[0][venue === 'gmtrade' ? 'afterUsd' : 'price'] = '101';
    assert.deepEqual(retainOrderLinks([link], orderIndex(withNativeReferences(input))), []);
  });
  test(venue + ' rejects account changes, later saves, other directions, extra claims and ambiguous native evidence', () => {
    const { p, plan, bind, positions } = setup(venue);
    for (const change of [{account:'other'}, {symbol:'ETH'}, {subaccount:'other'}, {side:'short'}, {savedAt:11},
      {entryReference:'another'}, {capture:{purpose:'increase'}}, {capture:{purpose:'reverse'}}])
      assert.throws(() => bind({...plan,...change}));
    assert.deepEqual(eligiblePlans([plan],p,[p.events[0]],history,[bind()]),[]);
    assert.deepEqual(retainOrderLinks([bind()], orderIndex({ ...positions, closed:[p, structuredClone(p)] })), []);
    p.events[0].planId = plan.id;
    p.events.splice(1,0,{ ...p.events[0], action:'増玉', id:'extra', planId:null });
    assert.equal(compareExecution(p,plan,[p.events[0]]).scenarios.length,0);
  });
}
test('GMTrade excludes unverified file events and keeps unknown costs unavailable', () => {
  assert.equal(setup('gmtrade',{ historySource:'file' }).index.size,0);
  const { p, plan, index, bind } = setup('gmtrade',{ tradeNetExact:null, tradeCostExact:null });
  applyOrderLinks([bind()],index);
  const report = compareExecution(p,plan,[p.events[0]]);
  assert.equal(report.fees,null);
  assert.equal(report.scenarios.length,0);
});

test('a GMTrade plan saved from the bound form cannot claim another pool through a manual association',()=>{
  const wsol='xiLDzynfr7JEoYinAEunZtdz9ubjVAqa5Ap7gJ9y43L';
  for (const market of [events.gmtrade.market,wsol]) {
    const {p,plan,bind,index,positions}=setup('gmtrade',{market});
    const saved={...plan,time:plan.savedAt,validUntil:10,observation:{account:plan.account,fetchedAt:8},
      orderIntent:{purpose:'open-or-increase',orderType:'market',rawQuantity:'2'}};
    assert.equal(eligiblePlans([saved],p,[p.events[0]],history,[]).length,market===wsol?0:1);
    if(market===wsol) assert.throws(()=>bind(saved));
    else assert.ok(bind(saved));
    applyOrderLinks([bind(plan)],index);
    const reason=item=>indexPlanFills(positions,[item],'live',index).get(p).get(item.id).reason;
    assert.equal(reason(plan),undefined);
    assert.equal(!!reason(saved),market===wsol);
  }
});

test('a Phoenix form plan distinguishes a new entry from an increase during manual confirmation',()=>{
  const {plan,bind}=setup('phoenix');
  const saved={...plan,time:plan.savedAt,validUntil:10,observation:{account:plan.account,fetchedAt:8},
    orderIntent:{purpose:'increase',orderType:'market',rawQuantity:'2'}};
  assert.throws(()=>bind(saved));
  assert.ok(bind({...saved,orderIntent:{...saved.orderIntent,purpose:'open'}}));
});
test('Phoenix reversals sharing the same chain event are excluded even in older imports', () => {
  const { input } = setup('phoenix');
  const a = input.closed[0], b = structuredClone(a);
  b.events.at(-1).id = a.events[0].id;
  b.events[0].id = 'earlier';
  input.closed.push(b);
  assert.equal(withNativeReferences(input).closed[0].events[0].nativeEntryId,undefined);
  assert.equal(setup('phoenix',{ reversedFrom:'previous' }).index.size,0);
});

test('a distinct native Phoenix market cannot be bound as a normalized SOL alias', () => {
  assert.throws(() => setup('phoenix', { symbol: 'SOL-PERP' }).bind());
});
