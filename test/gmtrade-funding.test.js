import test from 'node:test';
import assert from 'node:assert/strict';
import { capture, paymentFixture } from './fixtures/gmtrade-funding.js';
import { base58 } from '../extension/gmtrade-wire.js';
import { gmtradeImport, gmtradePositions, gmtradePage, gmtradeOwnerPage, importGmtrade } from '../extension/gmtrade.js';
import { fundingReceipt } from '../extension/gmtrade-funding.js';
import { gmtradeCashPostings } from '../extension/native-cash-postings.js';
import { checkedNativePositions, mergeNativePositions } from '../extension/native-history.js';

async function positions(f, source) {
  const {fetcher,event} = f;
  const p = source === 'indexer' ? await gmtradeOwnerPage(event.user,{fetcher,checkFunding:true}) :
    await gmtradePage(event.position,{fetcher});
  return gmtradeImport(gmtradePositions(p.events,source),source).positions;
}

test('both sources reconcile a finalized partial-close funding receipt once, independently of JSON', async () => {
  const f = capture();
  for (const source of ['indexer','rpc']) {
    const [p] = await positions(f,source);
    const receipt = fundingReceipt(p.events[1],'short');
    assert.equal(receipt?.usd,'0.000007');
    assert.equal(p.afterCosts,'5.97');
    assert.equal(p.tradeNetExact,'5.970007');
    assert.equal(p.tradeCostExact,'0.03');
    assert.deepEqual(checkedNativePositions([p]),[p]);
    const row = gmtradeCashPostings(p).find(r => r.field === 'CloseOrderV2.TransferChecked');
    assert.deepEqual([row.postedAt,row.sourceId,row.sourceAmount,row.originalAmount,row.usdAmount,row.conversion.time],
      [f.event.time,receipt.id,'7','0.000007','0.000007',f.event.time]);
    assert.ok(!gmtradeCashPostings(p).some(r => r.reason==='unverified_claim'));
    const downgraded = structuredClone(p);
    delete downgraded.events[1].fundingReceipts;
    Object.assign(downgraded,{tradeNetExact:null,tradeCostExact:null,tradeHoldReason:'claim'});
    assert.deepEqual(mergeNativePositions([p],[downgraded],'gmtrade'),[p]);
  }
  const [file] = gmtradeImport(gmtradePositions(importGmtrade([f.entry,f.partial,f.exit]).events),'file').positions;
  assert.equal(file.tradeHoldReason,'source');
  assert.equal(file.events[1].fundingReceipts,undefined);
});

test('later finalized payouts retain token amounts, while same-slot transactions require explicit block order', async () => {
  const [p] = await positions(capture({later:3}),'rpc');
  assert.equal(p.tradeHoldReason,'receipt_oracle');
  const row = gmtradeCashPostings(p).find(r => r.field==='CloseOrderV2.TransferChecked');
  assert.deepEqual([row.originalAmount,row.usdAmount,row.postedAt],['0.000007',null,p.events[1].time+3000]);
  const [same] = await positions(capture({separate:true}),'rpc');
  assert.equal(same.tradeHoldReason,'receipt_oracle');
  assert.equal(fundingReceipt(same.events[1],'short').atoms,'7');
  const [reversed] = await positions(capture({separate:true,orderReversed:true}),'rpc');
  assert.equal(reversed.tradeHoldReason,'claim');
});

test('an escrow credit, a shared mint, a different recipient or a reordered close cannot prove a receipt', async () => {
  for (const change of [
    ({closeGroup}) => closeGroup.instructions.pop(),
    ({row}) => { row.owner=base58(Buffer.alloc(32,77)); },
    ({accts}) => { accts[4]=0; },
    ({payout}) => { payout.accounts[0]=0; },
    ({payout}) => { payout.stackHeight=3; },
    ({closeGroup}) => closeGroup.instructions.reverse(),
    ({execGroup}) => execGroup.instructions.reverse(),
    ({execGroup,deposit}) => execGroup.instructions.unshift(deposit),
    ({body,wire,cpi}) => { body.writeBigUInt64LE(5n,824); cpi.data=base58(wire); },
  ]) {
    const [p] = await positions(capture({change}),'rpc');
    assert.equal(p.tradeHoldReason,'claim');
    assert.equal(p.afterCosts,'5.97');
    assert.equal(p.feeEstimates.order,'0.03');
  }
});

test('a funding shortfall uses actual collateral and secondary atoms exactly once in both sources', async () => {
  for (const source of ['rpc','indexer']) {
    const [p] = await positions(paymentFixture(true),source);
    assert.equal(p.tradeNetExact,'5.969994');
    assert.equal(p.tradeCostExact,'0.030013');
    assert.equal(p.feeEstimates.funding,'0.000013');
    assert.deepEqual(checkedNativePositions([p]),[p]);
    const rows = gmtradeCashPostings(p).filter(r => ['paidInCollateralAmount','paidInSecondaryOutputAmount'].includes(r.field));
    assert.deepEqual(rows.map(r => r.usdAmount),['-0.000011','-0.000002']);
    const [full] = await positions(paymentFixture(false),source);
    assert.equal(full.tradeCostExact,'0.03002');
  }
  const f = paymentFixture(true);
  const page = await gmtradeOwnerPage(f.event.user,{fetcher:f.fetcher});
  const [pending] = gmtradeImport(gmtradePositions(page.events),'indexer').positions;
  assert.equal(pending.tradeNetExact,null);
  assert.ok(gmtradeCashPostings(pending).some(r => r.reason==='funding_payment_unverified'));
});

test('reopening an older journal retains its nominal reduction fee and withholds the unsupported net', async () => {
  const f = paymentFixture(false);
  const [old] = await positions(f,'indexer');
  for (const e of old.events) {
    delete e.fundingPayment;
    delete e.fundingReceipts;
    delete e.claimOracles;
    delete e.transferOut;
    e.fees.claimShort = {atoms:'0',token:'short',valueUsd:'0'};
  }
  Object.assign(old,{tradeNetExact:'5.96998',tradeCostExact:'0.03002',afterCosts:'5.96998'});
  const [held] = checkedNativePositions([old]);
  assert.equal(held.tradeHoldReason,'payment');
  assert.equal(held.tradeNetExact,null);
  assert.equal(held.events[1].fees.funding.atoms,'20');
});
