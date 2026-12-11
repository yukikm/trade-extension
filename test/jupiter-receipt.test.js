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
