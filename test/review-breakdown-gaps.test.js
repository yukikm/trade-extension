import test from 'node:test';
import assert from 'node:assert/strict';
import { groupReview } from '../extension/review-breakdown.js';
import { reconcilePageGaps,scanGaps,summarizeGaps } from '../extension/history-page-gaps.js';

test('opposite unitemized expenses preserve the signed amount and known sub-total per position',()=>{
  const positions=[{id:'a',costExact:'3'},{id:'b',costExact:'-2'}].map(p=>({...p,closedAt:1,netExact:'0'}));
  const charges=[{positionId:'a',kind:'tradeFee',usdAmount:'-1'},
    ...['a','a','b'].map(positionId=>({positionId,kind:'funding',usdAmount:null,reason:'unconverted'}))];
  const [group]=groupReview(positions,positions,new Map(),'all',charges);
  assert.deepEqual(group.positionsWithGaps.map(p=>[p.id,p.known,p.residual,p.pendingRows,p.knownByKind.tradeFee]),
    [['a','-1','-2',2,'-1'],['b','0','2',1,'0']]);
  assert.equal(group.cash.funding,null);
  assert.equal(group.knownCash.funding,'0');
  assert.equal(group.missing.funding,2);
  assert.equal(group.cash.tradeFee,'-1');
  assert.equal(group.cash.unclassified,'0');
});

test('legacy row dates cannot establish coverage and RPC gaps require the missing signatures',()=>{
  const legacy=scanGaps({missing:3,datedMissingPages:2,affectedRanges:[[1,2]]});
  assert.equal(summarizeGaps(legacy).missing,3);
  const gaps=[...legacy,{stream:'events',refs:['a','b'],from:3,to:5}];
  const wrong=reconcilePageGaps(gaps,'fills',{unit:'ms',from:'0',to:'10'},['a','b']);
  assert.deepEqual(wrong,gaps);
  const partial=reconcilePageGaps(gaps,'events',{unit:'ms',from:'0',to:'10'},['a']);
  assert.deepEqual(partial.at(-1).refs,['b']);
  assert.deepEqual(reconcilePageGaps(partial,'events',null,['b']),legacy);
});
