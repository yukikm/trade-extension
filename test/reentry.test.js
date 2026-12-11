import test from 'node:test';
import assert from 'node:assert/strict';
import { reentryObservations, feedbackStats, changeFeedback, feedbackKey, streakChanges } from '../extension/reentry.js';

const minute=60000;
function history(win=false) {
  const positions=[];
  for (let i=0;i<7;i++) {
    const openedAt=(i===6?102:20*i+1)*minute;
    positions.push({id:'p'+i,account:'A',venue:'bulk',symbol:'SOL-USD',side:'long',
      openedAt,closedAt:openedAt+minute,netExact:win?'1':'-1',
      events:[{type:'fill',action:'新規',quantity:i===6?'2':'1',price:'100',time:openedAt}]});
  }
  positions[6].openedAt=positions[6].events[0].time=103*minute;
  positions[6].closedAt=104*minute;
  return positions;
}
function run(positions,opts) {
  return reentryObservations({positions,sample:[positions.at(-1)],...opts});
}
test('faster and larger after losses, or increased after wins, are questions only',()=>{
  for (const win of [true,false]) {
    const positions=history(win), r=run(positions).observations[0];
    assert.equal(r.flag,true);
    assert.equal(r.win,win);
    assert.equal(r.streak,6);
    assert.equal(r.wait,minute);
    assert.equal(r.usualWait,19*minute);
    assert.equal(r.count,5);
    assert.equal(r.size,'200');
    assert.equal(r.usualSize,'100');
    assert.equal(r.ratio,'2');
    assert.deepEqual(r.values,{waiting_delta:'-1080000',size_delta:'1',closed_count:5});
    assert.ok(!Object.hasOwn(r,'pause'));
    positions[6].openedAt=positions[6].events[0].time=121*minute;
    positions[6].closedAt=122*minute;
    assert.equal(run(positions).observations[0].flag,win);
  }
});
test('skip planned trades, split fills, scale-ins and fixed amounts',()=>{
  for (const edit of [
    p=>p.events[0].planId='plan',
    p=>p.events.push({...p.events[0],action:'増玉'}),
    (p,rows)=>{p.events[0].orderId=rows[1].events[0].orderId='split';},
    p=>p.events[0].quantity='1',
    p=>p.events[0].quantity='1.4999999999999999999',
  ]) {
    const list=history();
    edit(list.at(-1),list);
    assert.equal(run(list).observations.some(r=>r.flag),false);
  }
});
test('sparse, ambiguous, overlapping, incomplete and unpriced histories are withheld',()=>{
  assert.equal(run(history().slice(1)).excluded.short,1);
  const tie=history(); tie[4].closedAt=tie[5].closedAt;
  assert.equal(run(tie).excluded.tie,1);
  const same=history(); same[5].closedAt=same[6].openedAt;
  assert.equal(run(same).excluded.tie,1);
  const absent=history(); absent[5].netExact=null;
  assert.equal(run(absent).excluded.unknown,1);
  assert.equal(run(history(),{missing:true}).excluded.gap,1);
  for (const patch of [{venue:'phoenix'},{subaccount:'other'},{account:'B'},{symbol:'BTC-USD'},
    {market:'other'},{native:true},{importSource:'file'}]) {
    const list=history();
    Object.assign(list[3],patch);
    assert.equal(run(list).observations.length,0);
  }
});
test('Jupiter native USD size and local feedback survive exact, isolated edits',()=>{
  const rows=history().map(p=>({...p,venue:'jupiter',native:true,events:[{...p.events[0],
    type:'usdFill',sizeUsd:p.id==='p6'?'200':'100'}]}));
  assert.equal(run(rows).observations[0].flag,true);
  assert.notEqual(feedbackKey(rows[0]),feedbackKey({...rows[0],account:'B'}));
  const [a,b,c]=['a','b','c'].map(letter=>letter.repeat(64));
  let state=changeFeedback([],a,'yes');
  state=changeFeedback(state,b,'no');
  state=changeFeedback(state,c,'skip');
  assert.deepEqual(feedbackStats(state),{yes:1,no:1,skip:1,rate:0.5});
  state=changeFeedback(state,a,'no');
  assert.equal(feedbackStats(state).rate,1);
  assert.equal(state.length,3);
  state=changeFeedback(changeFeedback(state,a,null),b,null);
  assert.equal(feedbackStats(state).rate,null);
  assert.throws(()=>changeFeedback(state,c,'invalid'));
});

test('streak averages exclude other markets, other accounts and single outcomes',()=>{
  const p=history(), r=run(p).observations[0];
  const sample=[r,{...r,win:true,streak:1},{...r,position:{...r.position,account:'B'}},
    {...r,position:{...r.position,symbol:'ETH-USD'}}];
  assert.deepEqual(streakChanges(sample,r.position),[
    {win:false,count:1,waitChange:-1080000,relativeSize:'2'}, {win:true,count:0},
  ]);
});

test('a linked journal plan suppresses a prompt even without a duplicated plan ID on the opening fill',()=>{
  const list=history();
  const linked=new Map([[list.at(-1),new Map([['planned',{}]])]]);
  assert.equal(run(list).observations[0].flag,true);
  const review=run(list,{planned:p=>!!linked.get(p)?.size});
  assert.equal(review.observations.length,0);
  assert.equal(review.excluded.split,1);
});
