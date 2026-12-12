import test from 'node:test';
import assert from 'node:assert/strict';
import { capture, paymentFixture } from './fixtures/gmtrade-funding.js';
import { reviewPositions } from '../extension/review-history.js';
import { keyedClickHistory } from '../extension/click-history.js';
import { base58 } from '../extension/gmtrade-wire.js';
import { gmtradeFundingRows, gmtradeImport, gmtradePositions, gmtradePage, gmtradeOwnerPage, importGmtrade } from '../extension/gmtrade.js';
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
  assert.deepEqual(gmtradeFundingRows(file),[]);
});

test('funding details retain both unresolved legs and replace them with actual payments and a receipt', async () => {
  const {fetcher,event} = paymentFixture(true);
  const page = await gmtradeOwnerPage(event.user,{fetcher});
  const [pending] = gmtradePositions(page.events);
  const unresolved = gmtradeFundingRows(pending);
  assert.deepEqual(unresolved.map(r=>[r.state,r.sourceAmount,r.currency,r.usdAmount,r.originalAmount]),[
    ['payment','20','USDC',null,null],['claim','7','USDC',null,null],
  ]);
  assert.ok(unresolved.every(r => r.sourceId === pending.events[1].recordId));
  for (const source of ['indexer','rpc']) {
    const response = source === 'indexer' ? await gmtradeOwnerPage(event.user,{fetcher,checkFunding:true}) :
      await gmtradePage(event.position,{fetcher});
    const [preview] = gmtradePositions(response.events,source);
    const [saved] = gmtradeImport([preview],source).positions;
    const rows = gmtradeFundingRows(saved);
    assert.deepEqual(rows,gmtradeFundingRows(preview));
    assert.deepEqual(rows.map(r=>[r.state,r.field,r.sourceAmount,r.originalAmount,r.usdAmount]),[
      ['paid','paidInCollateralAmount','11','-0.000011','-0.000011'],
      ['paid','paidInSecondaryOutputAmount','2','-0.000002','-0.000002'],
      ['received','CloseOrderV2.TransferChecked','7','0.000007','0.000007'],
    ]);
    assert.ok(rows.every(r => r.conversion.time === event.time && r.conversion.rate === '1' &&
      r.conversion.market === saved.market));
    assert.equal(rows[0].sourceId,saved.events[1].id);
    assert.equal(rows[2].sourceId,fundingReceipt(saved.events[1],'short').id);
    delete saved.events[1].claimOracles.long;
    const [collateral,secondary,receipt] = gmtradeFundingRows(saved);
    assert.deepEqual([collateral.state,secondary.state,receipt.state],['paid','payment_oracle','received']);
    assert.equal(secondary.originalAmount,'-0.000002');
    assert.equal(secondary.usdAmount,null);
  }
});

test('later finalized payouts retain token amounts, while same-slot transactions require explicit block order', async () => {
  const [p] = await positions(capture({later:3}),'rpc');
  assert.equal(p.tradeHoldReason,'receipt_oracle');
  const row = gmtradeCashPostings(p).find(r => r.field==='CloseOrderV2.TransferChecked');
  assert.deepEqual([row.originalAmount,row.usdAmount,row.postedAt],['0.000007',null,p.events[1].time+3000]);
  assert.deepEqual(gmtradeFundingRows(p),[{...row,state:'receipt_oracle'}]);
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
    const [unproven] = await positions(paymentFixture(false),source);
    assert.equal(unproven.tradeCostExact,null);
    assert.equal(unproven.tradeNetExact,null);
    assert.equal(unproven.tradeHoldReason,'payment');
    assert.equal(unproven.feeEstimates.funding,'0.00002');
    assert.equal(unproven.events[1].fees.funding.atoms,'20');
    assert.equal(unproven.events[1].fundingPayment,undefined);
    assert.deepEqual(unproven.events[1].feeOracle,p.events[1].feeOracle);
    assert.ok(gmtradeCashPostings(unproven).some(r => r.reason === 'funding_payment_unverified'));
    assert.equal(fundingReceipt(unproven.events[1],'short').atoms,'7');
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

test('bare finalized coordinates from an older import cannot confirm a debit or replace a positive payment', async () => {
  for (const source of ['rpc','indexer']) {
    const [proven] = await positions(paymentFixture(true),source);
    const legacy = structuredClone(proven);
    legacy.feeEstimates.funding = '0.00002';
    legacy.afterCosts = '5.96998';
    const {signature,trade} = proven.events[1].fundingPayment;
    legacy.events[1].fundingPayment = {signature,trade};
    Object.assign(legacy,{tradeNetExact:'5.969987',tradeCostExact:'0.03002',tradeHoldReason:null});
    const [reopened] = checkedNativePositions([legacy]);
    assert.equal(reopened.tradeHoldReason,'payment');
    assert.equal(reopened.tradeNetExact,null);
    assert.equal(reopened.events[1].fees.funding.valueUsd,'0.00002');
    assert.ok(gmtradeCashPostings(reopened).some(r => r.reason === 'funding_payment_unverified'));
    const file = {nativePositions:[legacy],events:[]};
    assert.equal(reviewPositions(file).closed[0].tradeNetExact,null);
    assert.equal((await keyedClickHistory(file)).get('gmtrade/SOL')[0].tradeNet,null);
    for (const [saved,incoming] of [[reopened,proven],[proven,reopened]]) {
      const [merged] = mergeNativePositions([saved],[incoming],'gmtrade');
      assert.equal(merged.tradeNetExact,proven.tradeNetExact);
      assert.equal(merged.events[1].fundingPayment.instruction,proven.events[1].fundingPayment.instruction);
    }
  }
});

test('upgrading an existing v6 journal invalidates its pre-reconciliation derived amounts', async () => {
  const previous = globalThis.indexedDB;
  const markers = new Map([['revision','stored-source'],['derivedRevision','stored-source']]);
  globalThis.indexedDB = {open(name,version) {
    assert.equal(name,'perp-atlas');
    const request = {result:{},transaction:{objectStore(name) {
      if (name === 'plans') return {openCursor() {
        const cursor = {result:null};
        queueMicrotask(() => cursor.onsuccess());
        return cursor;
      }};
      assert.equal(name,'journalMeta');
      return markers;
    }}};
    queueMicrotask(() => {
      try {
        if (version > 6) request.onupgradeneeded({oldVersion:6});
        request.onsuccess();
      } catch (error) {
        request.error = error;
        request.onerror();
      }
    });
    return request;
  }};
  try {
    const {database} = await import('../extension/storage.js?gmtrade-funding-upgrade');
    await database();
    assert.deepEqual([...markers],[['revision','stored-source']]);
  } finally {
    if (previous === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previous;
  }
});
