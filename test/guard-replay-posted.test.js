import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { replayGuards } from '../extension/guard-replay.js';

const day = Date.UTC(2026,10,2), hour = 3600000;
const scope = {account:'1'.repeat(32),venue:'pacifica',symbol:'SOL'};
const fill = (id,time,side,quantity,price,more={})=>({...scope,id,type:'fill',time,side,quantity,price,fee:'0',...more});
const pos = (id,time,symbol='SOL')=>[fill(id,time,'buy','1','100',{symbol}),fill(id+'-close',time+100,'sell','1','101',{symbol})];
const accountFee = (id,time,amount,more={})=>({...scope,symbol:undefined,allocation:'account',type:'funding',id,time,amount,...more});
function imported(events) {
  const file = parseHistory({version:1,startsFlat:true,events});
  const {closed,open} = reconstructPositions(file);
  return {positions:[...closed,...open],accountPayments:file.events.filter(e=>e.allocation==='account')};
}
const replay = (data,sample,limit='2',extra={}) => replayGuards({...data,sample,dailyBasis:'posted-cashflows',dailyLimit:limit,...extra}).scenarios;
const states = scenario=>Object.fromEntries(Object.entries(scenario.groups).flatMap(([state,list])=>list.map(r=>[r.position.events[0].id,state])));

test('posting-day replay keeps the previous partial loss on its day, books +10/-2 on this day, and uses the full account outside the sample',()=>{
  const data=imported([fill('main',day-hour,'buy','2','100'),fill('partial',day-100,'sell','1','97'),
    fill('final',day+100,'sell','1','110'),accountFee('fund',day+200,'2'),...pos('target',day+500,'BTC'),
    accountFee('large',day+1000,'18'),accountFee('recovery',day+2000,'-50'),...pos('after',day+2500,'ETH'),
    accountFee('B',day+300,'1000',{account:'another'})]);
  const sample=data.positions.filter(p=>p.symbol!=='SOL');
  const daily=replay(data,sample,'9').daily;
  assert.deepEqual(states(daily),{target:'clear',after:'hit'});
  assert.equal(daily.groups.hit[0].check.daily.amount,'-9'); // +8 + target net +1 - 18.
  assert.equal(daily.groups.hit[0].check.daily.time,day+1000);
});

test('same-time posting sources, cross-market order ambiguity, and a fill’s own fee remain separate',()=>{
  const data=imported([fill('buy1',day-1000,'buy','1','100'),fill('loss',day,'sell','1','92'),
    fill('buy2',day-1000,'buy','1','100',{symbol:'ETH'}),fill('win',day,'sell','1','110',{symbol:'ETH'}),
    ...pos('entry',day,'BTC'),...pos('next',day+1000,'BTC')]);
  const sample=data.positions.filter(p=>p.symbol==='BTC');
  assert.deepEqual(states(replay(data,sample,'7').daily),{entry:'held',next:'held'});
  assert.deepEqual(states(replay(data,sample,'9').daily),{entry:'clear',next:'clear'});
  const own=imported([fill('own',day,'buy','1','100',{fee:'12'}),fill('end',day+50,'sell','1','102'),...pos('other',day+1000,'BTC')]);
  const daily=replay(own,own.positions,'10').daily;
  assert.deepEqual(states(daily),{other:'hit',own:'clear'});
  assert.equal(daily.groups.hit[0].check.daily.amount,'-12');
});

test('missing conversion holds only from that receipt, a prior proved trigger stays latched, and cooldown remains independent',()=>{
  const unknown = time=>accountFee('no-usd',time,'1',{cash:{currency:'SOL',decimals:0}});
  const data=imported([...pos('early',day,'BTC'),unknown(day+200),fill('loss',day+300,'buy','1','100'),
    fill('settle',day+500,'sell','1','90'),...pos('late',day+1000,'ETH')]);
  const sample=data.positions.filter(p=>p.symbol!=='SOL');
  const result=replay(data,sample,'2',{lossThreshold:'5',cooldownMs:60000});
  assert.deepEqual(states(result.daily),{early:'clear',late:'held'});
  assert.deepEqual(states(result.either),{early:'clear',late:'hit'});
  const latched=imported([accountFee('hit',day,'5'),unknown(day+100),...pos('keep',day+200,'SOL')]);
  assert.deepEqual(states(replay(latched,latched.positions,'5').daily),{keep:'hit'});
});

test('local midnight during the New York fall-back resets the latch on the next civil day',()=>{
  const t=s=>Date.parse(s);
  const data=imported([accountFee('first',t('2026-11-01T01:45:00-04:00'),'5'),
    accountFee('recovery',t('2026-11-01T01:00:00-05:00'),'-50'),...pos('again',t('2026-11-01T01:05:00-05:00')),
    ...pos('newday',t('2026-11-02T00:00:00-05:00'),'BTC')]);
  assert.deepEqual(states(replay(data,data.positions,'5',{timeZone:'America/New_York'}).daily),{again:'hit',newday:'clear'});
});

function phoenix(id,openedAt,closedAt,profit,slot,symbol='SOL') {
  const nativeId='pos-'+id;
  return {native:true,nativeId,id:nativeId,venue:'phoenix',account:scope.account,subaccount:'PDA 0 / 0',
    openedAt,closedAt,symbol,side:'long',netExact:profit,costExact:'0',feesExact:'0',grossExact:profit,fundingExact:'0',
    events:[{id:slot+'/0/0',time:openedAt,action:'新規',fee:'0',reportedRealizedPnl:'0',intervalFunding:'0'},
      {id:(slot+1)+'/0/0',time:closedAt,action:'決済',fee:'0',reportedRealizedPnl:profit,intervalFunding:'0'}]};
}
test('Phoenix posting-day replay ranks native fills on the same instant and includes 21 earlier closes',()=>{
  const positions=Array.from({length:21},(_,i)=>phoenix(i,day+i*10,day+i*10+3,'-1',i*2+1));
  const target=phoenix('watch',day+203,day+1000,'3',44,'BTC');
  const daily=replay({positions:[...positions,target]},[target],'21').daily;
  assert.equal(daily.groups.hit.length,1);
  assert.equal(daily.groups.hit[0].check.daily.amount,'-21');
  assert.equal(daily.groups.hit[0].check.daily.time,target.openedAt);
});
test('Phoenix aggregate funding can leave the posting day unknown while the closing-day rule is verified',()=>{
  const p=phoenix('old',day-hour,day+1000,'-5',1), other=phoenix('other',day+200,day+300,'1',4,'BTC');
  for (const e of p.events) delete e.intervalFunding;
  p.fundingExact='2';
  p.netExact='-7';
  const data={positions:[p,other],sample:[other],dailyLimit:'2'};
  assert.equal(replayGuards({...data,dailyBasis:'posted-cashflows'}).scenarios.daily.groups.held.length,1);
  assert.equal(replayGuards({...data,dailyBasis:'closed-positions'}).scenarios.daily.groups.clear.length,1);
});
test('one original fill can supply both realized USD and fees without an artificial same-time drawdown',()=>{
  const records=imported([fill('open',day,'buy','1','100'),fill('close',day+1000,'sell','1','120',{fee:'15'}),
    ...pos('target',day+2000,'BTC')]);
  const sample=records.positions.filter(p=>p.symbol==='BTC');
  assert.equal(replay(records,sample,'10').daily.groups.clear.length,1);
});

test('the 23-hour spring-forward day ends at the next New York midnight',()=>{
  const t=Date.parse;
  const data=imported([accountFee('hit',t('2026-03-08T00:15:00-05:00'),'5'),
    ...pos('later',t('2026-03-08T23:15:00-04:00')),...pos('tomorrow',t('2026-03-09T00:00:00-04:00'),'BTC')]);
  assert.deepEqual(states(replay(data,data.positions,'5',{timeZone:'America/New_York'}).daily),{later:'hit',tomorrow:'clear'});
});

test('replay retains verified market order when an independent BTC posting shares the timestamp',()=>{
  for (const [amount,outcome] of [['1','hit'],['0','hit'],['-10','held']]) {
    const data = imported([
      fill('sol-entry',day,'buy','1','100',{sourceOrder:0,fee:'4'}),
      fill('sol-exit',day,'sell','1','110',{sourceOrder:1}),
      accountFee('btc-cost',day,amount,{symbol:'BTC'}), ...pos('next',day+1000,'ETH')
    ]);
    const sample = data.positions.filter(p=>p.symbol==='ETH');
    assert.deepEqual(states(replay(data,sample,'3').daily),{next:outcome});
  }
});
