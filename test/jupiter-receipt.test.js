import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  pk,
  sig,
  time,
  account,
  position,
  request,
  plan,
  create,
  fill,
  close,
  transaction,
  limitTransaction,
} from '../scripts/jupiter-receipt-fixture.mjs';
import { jupiterOrderReceipt, jupiterSignature, jupiterSubmissionWindow, retainsJupiterReceipt } from '../extension/jupiter-receipt.js';
import { applyJupiterReceipts, jupiterReceiptConflicts } from '../extension/jupiter-match.js';
import { orderIndex, indexPlanFills } from '../extension/plan-link.js';
import { compareExecution } from '../extension/plan-review.js';
import { nativeEntryPlan } from '../extension/native-plan.js';
import { jupiterMints } from '../extension/markets.js';

function run(
  txs,
  p = plan,
  list = txs
    .map((t) => ({ signature: t.transaction.signatures[0], slot: t.slot, err: t.meta.err }))
    .reverse(),
) {
  return jupiterOrderReceipt(p, sig(1), async (method, args) => {
    if (method === 'getSignaturesForAddress') {
      assert.equal(args[0], request);
      assert.equal(args[1].commitment, 'finalized');
      return list;
    }
    assert.equal(method, 'getTransaction');
    assert.equal(args[1].commitment, 'finalized');
    return txs.find((t) => t.transaction.signatures[0] === args[0]) ?? null;
  });
}
test('a captured Jupiter limit ticket cannot be matched to a signed market order', async () => {
  const click = {
    eventId:crypto.randomUUID(), account:plan.account, clickedAt:plan.time,
    symbol:plan.symbol, side:plan.side, unit:plan.inputUnit, value:plan.inputValue,
    rawQuantity:'100', purpose:'open-or-increase', pdaIndex:0, subaccount:0,
  };
  const transactions = [transaction(1, [create()]), transaction(2, [fill(40000000)])];
  const entry = orderType => nativeEntryPlan('jupiter', {...click, orderType}, null, plan.time);
  const limit = entry('limit');
  assert.equal(limit.capture.orderType, 'limit');
  await assert.rejects(run(transactions, limit));
  assert.equal((await run(transactions, entry('market'))).status, 'partial');
});
test('signed creation, keeper fills and cancellations distinguish all finalized lifecycle states', async () => {
  assert.equal((await run([])).status, 'unconfirmed');
  const made = transaction(1, [create()]),
    half = transaction(2, [fill(40000000)]);
  assert.equal((await run([made])).status, 'accepted');
  const rejected = structuredClone(made);
  rejected.meta.err = { InstructionError: [0, 'Custom'] };
  assert.equal((await run([rejected])).status, 'rejected');
  assert.equal((await run([made, transaction(2, [close(false)])])).status, 'canceled');
  assert.equal((await run([made, half])).status, 'partial');
  const canceled = await run([made, half, transaction(3, [close(false)])]);
  assert.equal(canceled.status, 'partialCanceled');
  assert.equal(canceled.filled, '40');
  assert.equal(canceled.remaining, '60');
  assert.equal(canceled.fills[0].id, sig(2));
  const full = await run([made, half, transaction(3, [fill(60000000), close(true)])]);
  assert.equal(full.status, 'filled');
  assert.equal(full.remaining, '0');
  assert.equal(
    (await run([transaction(1, [fill(100000000, position, jupiterMints.SOL, true)], true)])).fills[0].id,
    sig(1),
  );
});
test('conflicting or incomplete evidence never proves a fill or a cancellation', async () => {
  const made = transaction(1, [create()]);
  for (const tx of [
    transaction(2, [fill(1, pk(9))]),
    transaction(2, [fill(1, position, jupiterMints.BTC)]),
    transaction(2, [close(true)]),
    transaction(2, [fill(0)]),
    transaction(2, [fill(101000000)]),
    transaction(2, [fill(10), fill(10)]),
  ])
    await assert.rejects(run([made, tx]));
  for (const p of [
    { ...plan, account: pk(9) },
    { ...plan, inputValue: 101, capture: { ...plan.capture, rawQuantity: '101' } },
    { ...plan, symbol: 'BTC' },
    { ...plan, side: 'short' },
    { ...plan, time: time + 5000 },
  ])
    await assert.rejects(run([made], p));
  await assert.rejects(run([made], plan, []));
  const bad = transaction(2, [fill(100000000)]);
  bad.meta.innerInstructions[0].instructions[0].accounts = [1];
  await assert.rejects(run([made, bad]));
  assert.equal(jupiterSignature('https://solscan.io/tx/' + sig(2)), sig(2));
  assert.equal(jupiterSignature('https://solscan.io/tx/' + sig(2) + '?cluster=devnet'), null);
});
test('history and result in either order, changed imports, multiple competing plans and manual links', async () => {
  const receipt = await run([
    transaction(1, [create()]),
    transaction(2, [fill(40000000)]),
    transaction(3, [fill(60000000), close(true)]),
  ]);
  const saved = { ...plan, jupiterReceipt: receipt };
  const events = receipt.fills.map((f, i) => ({
    nativeEntryId: f.id,
    id: f.id,
    time: f.time,
    type: 'usdFill',
    action: i ? '増玉' : '新規',
    price: f.price,
    sizeUsd: f.size,
    fee: '0.1',
    borrow: '0',
  }));
  const positions = {
      open: [],
      closed: [
        {
          id: 'life',
          native: true,
          venue: 'jupiter',
          account,
          symbol: 'SOL',
          side: 'long',
          positionId: position,
          openedAt: events[0].time,
          closedAt: events[1].time + 1000,
          events,
        },
      ],
    },
    file = { orderLinks: [] };
  for (const ps of [[plan], [saved], [saved]]) {
    const copy = structuredClone(positions);
    applyJupiterReceipts(copy, ps, file);
    const p = copy.closed[0];
    assert.equal(
      p.events.every((e) => e.planId === ps[0].id),
      ps[0] === saved,
    );
    if (ps[0] === saved) {
      const claim = indexPlanFills(copy, ps, 'live', orderIndex(copy)).get(p).get(plan.id);
      assert.equal(claim.reason, undefined);
      const report = compareExecution(p, saved, claim.fills);
      assert.equal(report.value.actual, '100');
      assert.equal(report.quantity.actual, null);
      assert.equal(report.fees, '0.2');
    }
  }
  for (const mutate of [
    (p) => p.events.pop(),
    (p) => (p.events[0].type = 'collateral'),
    (p) => (p.events[0].action = '部分決済'),
    (p) => (p.events[0].sizeUsd = '40.1'),
    (p) => (p.events[0].price = '11'),
    (p) => (p.account = pk(9)),
    (p) => (p.positionId = pk(7)),
  ]) {
    const copy = structuredClone(positions);
    mutate(copy.closed[0]);
    applyJupiterReceipts(copy, [saved], file);
    assert.ok(!copy.closed[0].events.some((e) => e.planId));
  }
  const other = { ...saved, id: 'Q' };
  assert.equal(jupiterReceiptConflicts([saved, other]).size, 2);
  applyJupiterReceipts(positions, [saved, other], file);
  assert.ok(!events.some((e) => e.planId));
  applyJupiterReceipts(positions, [saved], { orderLinks: [{ planId: saved.id }] });
  assert.ok(!events.some((e) => e.planId));
  applyJupiterReceipts(positions, [{ ...saved, entryReference: sig(4) }], file);
  assert.ok(!events.some((e) => e.planId));
});

test('an old plan, a second plan one millisecond apart, and an earlier failed instruction do not certify submission', async () => {
  const made=transaction(1,[create()]);
  await assert.rejects(run([made],{...plan,time:plan.time-365*86400000}));
  await assert.rejects(run([made],{...plan,time:made.blockTime*1000-jupiterSubmissionWindow}));
  const failed=structuredClone(made);
  failed.transaction.message.instructions.unshift({programIdIndex:1,accounts:[],data:''});
  failed.meta.innerInstructions=[];
  failed.meta.err={InstructionError:[0,'Custom']};
  assert.equal((await run([failed])).status,'unconfirmed');
  failed.meta.err={InstructionError:[1,'Custom']};
  assert.equal((await run([failed])).status,'rejected');
  failed.meta.err='AccountNotFound';
  assert.equal((await run([failed])).status,'unconfirmed');
  const receipt=await run([made,transaction(2,[fill(100000000)])]), assigned={...plan,jupiterReceipt:receipt};
  const rival={...plan,id:'Q',time:plan.time+1};
  assert.deepEqual(jupiterReceiptConflicts([assigned,rival]),new Set(['P','Q']));
  assert.deepEqual(jupiterReceiptConflicts([assigned,{...rival,side:'short'}]),new Set());
  assert.deepEqual(jupiterReceiptConflicts([assigned,{...rival,capture:{...plan.capture,rawQuantity:'99'}}]),new Set());
  assert.deepEqual(jupiterReceiptConflicts([assigned,{...rival,time:receipt.submittedAt+1000}]),new Set());
  assert.deepEqual(jupiterReceiptConflicts([assigned,{...rival,time:receipt.submittedAt+1}]),new Set(['P','Q']));
  assert.equal(retainsJupiterReceipt(receipt,await run([])),false);
  assert.equal(retainsJupiterReceipt(receipt,{...receipt,fills:[]}),false);
  assert.equal(retainsJupiterReceipt(receipt,{...receipt,status:'partial'}),false);
  assert.equal(retainsJupiterReceipt(receipt,{...receipt}),true);
});

test('manual Jupiter ticket allows an explicit RPC submission check without converting display tokens to USD', async()=>{
  const manual={...plan,capture:undefined,inputUnit:'SOL',inputValue:1,observation:{account:plan.account,fetchedAt:time-1},
    savedAt:time,validUntil:time+1,orderIntent:{purpose:'open-or-increase',rawQuantity:'1',orderType:'market'}};
  const txs=[transaction(1,[create()]),transaction(2,[fill(40000000)])];
  assert.equal((await run(txs,manual)).status,'partial');
  await assert.rejects(run(txs,{...manual,orderIntent:{...manual.orderIntent,orderType:'limit',limitPrice:'20'}}));
});

function project(p,receipt) {
  const events=receipt.fills.map((f,i)=>({nativeEntryId:f.id,id:f.id,time:f.time,type:'usdFill',
    action:i?'増玉':'新規',price:f.price,sizeUsd:f.size,fee:'0',borrow:'0'}));
  const positionRow={venue:'jupiter',account,symbol:'SOL',side:p.side,positionId:position,native:true,events};
  applyJupiterReceipts({open:[positionRow],closed:[]},[{...p,jupiterReceipt:receipt}],{});
  return events.map(e=>e.planId ?? e.jupiterSubmit ?? e.verifiedReference);
}
test('Jupiter holds a matching imported USD fill when the saved quantity is only a token display',async()=>{
  const p={...plan,capture:undefined,observation:{account,fetchedAt:time-1},savedAt:time,validUntil:time+1,
    inputUnit:'SOL',inputValue:0.01,orderIntent:{purpose:'open-or-increase',rawQuantity:'0.01',orderType:'market'}};
  const txs=[transaction(1,[create()]),transaction(2,[fill(100000000)])];
  const receipt=await run(txs,p);
  assert.equal(receipt.status,'filled');
  assert.deepEqual(project(p,receipt),[undefined]);
  const usd={...p,inputUnit:'USD',inputValue:100,orderIntent:{...p.orderIntent,rawQuantity:'100'}};
  assert.deepEqual(project(usd,await run(txs,usd)),[p.id]);
  assert.deepEqual(project({...usd,inputValue:99},receipt),[undefined]);
});
test('Jupiter rejects pre-submission, future and out-of-order fills at RPC read and after reload',async()=>{
  const made=transaction(1,[create()]), first=transaction(2,[fill(40000000)]), last=transaction(3,[fill(60000000)]);
  const receipt=await run([made,first,last]);
  const same={...last,blockTime:first.blockTime};
  assert.deepEqual(project(plan,await run([made,first,same])),[plan.id,plan.id]);
  for(const [index,stamp] of [[0,made.blockTime-1],[0,Math.floor(Date.now()/1000)+100000],[1,first.blockTime-1]]) {
    const changed=structuredClone([made,first,last]);
    changed[index+1].blockTime=stamp;
    await assert.rejects(run(changed));
    const copy=structuredClone(receipt);
    copy.fills[index].time=stamp*1000;
    assert.deepEqual(project(plan,copy),[undefined,undefined]);
  }
  assert.deepEqual(project(plan,{...receipt,checkedAt:first.blockTime*1000}),[undefined,undefined]);
});
test('Jupiter signed limit, saved limit and every keeper execution must agree on both sides',async()=>{
  for (const side of [1,2]) {
    const p={...plan,capture:undefined,side:side===1?'long':'short',observation:{account,fetchedAt:time-1},
      savedAt:time,validUntil:time+1,orderIntent:{purpose:'open-or-increase',rawQuantity:'100',orderType:'limit',limitPrice:'10.00'}};
    const made=limitTransaction(10000000,side);
    const execute=(n,price)=>transaction(n,[fill(50000000,position,jupiterMints.SOL,false,{side,price})]);
    const good=execute(2,side===1?9000000:11000000), atLimit=execute(3,10000000);
    const receipt=await run([made,good,atLimit],p);
    assert.equal(receipt.triggerPrice,'10');
    assert.deepEqual(project(p,receipt),[p.id,p.id]);
    const worse=side===1?10000001:9999999;
    await assert.rejects(run([made,good,execute(3,worse)],p));
    await assert.rejects(run([limitTransaction(10000001,side),good,atLimit],p));
    const changed=structuredClone(receipt);
    changed.fills[1].price=String(worse/1000000);
    assert.deepEqual(project(p,changed),[undefined,undefined]);
    assert.deepEqual(project(p,{...receipt,triggerPrice:undefined}),[undefined,undefined]);
    assert.deepEqual(project(p,{...receipt,triggerPrice:'9'}),[undefined,undefined]);
  }
  const one={...plan,capture:undefined,observation:{account,fetchedAt:time-1},savedAt:time,validUntil:time+1,
    orderIntent:{purpose:'open-or-increase',rawQuantity:'100',orderType:'limit',limitPrice:'1'}};
  await assert.rejects(run([limitTransaction(1000000),transaction(2,[fill(100000000)])],one));
});
