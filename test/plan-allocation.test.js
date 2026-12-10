import test from 'node:test';
import assert from 'node:assert/strict';
import { decimal, textAmount } from '../extension/decimal.js';
import { scenario, scenarioSettlement } from '../extension/analysis.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { applyOrderLinks, confirmPlanOrder, indexPlanFills, orderIndex, retainOrderLinks } from '../extension/plan-link.js';
import { compareExecution } from '../extension/plan-review.js';

const time = Date.UTC(2026,11,1);
const terms = {mode:'live',venue:'bulk',account:'owner',symbol:'SOL',side:'long',time,
  inputUnit:'SOL',inputValue:2,notional:200,entryPrice:100,takeProfitPrice:110,stopLossPrice:90,feeBps:0,slippageBps:0,carryBpsPerHour:0,holdMinutes:15};
const plan = (id,patch={}) => {const p={...terms,...patch,id};return {...p,exits:scenario(p)};};
const plans=[plan('A'),plan('B',{notional:120,inputValue:1,entryPrice:120,takeProfitPrice:130,stopLossPrice:110})];
const base={type:'fill',account:'owner',venue:'bulk',symbol:'SOL-USD',idScope:'receipt'};
const fill=(id,side,quantity,price,fee,planId,orderId,extra)=>({...base,id,time:time+100*Number(id),side,quantity,price,fee,planId,orderId,...extra});
const ref=(fillId,quantity,extra)=>({fillId,idScope:'receipt',quantity,...extra});
const opens=[fill('1','buy','0.5','100','0.1','A','entry-a'),fill('2','buy','0.5','104','0.1','A','entry-a'),
  fill('3','buy','1','120','0.2','B','entry-b')];
const trim=fill('4','sell','1','110','0.4',null,'trim',{entryAllocations:[ref('1','0.5'),ref('2','0.5')]});
const last=fill('6','sell','2','130','0.6',null,'flip');
const fee={...base,id:'5',time:time+550,type:'tradeFee',amount:'0.7',entryAllocations:[{fillId:'1',idScope:'receipt',amount:'0.7'}]};
function run(events, ps=plans) {
  const h=parseHistory(JSON.stringify({version:1,startsFlat:true,events}));
  const positions=reconstructPositions(h), orders=orderIndex(positions), claims=indexPlanFills(positions,ps,'live',orders);
  const reports=new Map();
  for (const [p,group] of claims) for (const [id,claim] of group) reports.set(id,claim.reason ? claim : compareExecution(p,claim.plan,claim.fills,claim.reversal));
  return {positions,h,orders,reports};
}
function verified(report,net) {
  assert.equal(report.reason,undefined);
  assert.equal(report.scenarios.length,2);
  for (const r of report.scenarios) {
    assert.equal(r.net.actual,net);
    assert.equal(Object.values(r.attribution).reduce((n,x)=>n+decimal(x),0n),decimal(r.net.delta));
  }
}
test('two plans, split fills, a partial close, late fee receipt and a reversing close reconcile exactly',()=>{
  const events=[...opens,trim,last];
  const first=run(events);
  verified(first.reports.get('A'),'7.4');
  const {positions,reports}=run([...events,fee]);
  const a=reports.get('A'), b=reports.get('B');
  verified(a,'6.7'); verified(b,'9.5');
  assert.equal(a.quantity.actual,'1');assert.equal(a.price.actual,'102');assert.equal(a.quantity.delta,'-1');
  assert.equal(a.allocation.cost,'1.3');assert.equal(b.allocation.cost,'0.5');
  assert.equal(decimal(a.allocation.net)+decimal(b.allocation.net),decimal(positions.closed[0].netExact));
  assert.equal(positions.open[0].events[0].fee,'0.3');
});
test('unmatched entries stay distinct and a multi-owner exit needs identified fee portions',()=>{
  const events=[...opens.slice(0,2),{...opens[2],planId:null}];
  const exit=fill('6','sell','2','130','0.6',null,'close',{entryAllocations:[
    ref('1','0.5',{feeUsd:'0.1'}),ref('2','0.5',{feeUsd:'0.1'}),ref('3','1',{feeUsd:'0.4'})]});
  verified(run([...events,exit]).reports.get('A'),'27.6');
  for (const allocations of [undefined, [ref('1','1'),ref('3','1')], [ref('1','0.5'),ref('1','0.5'),ref('3','1')],
    [ref('unknown','1'),ref('3','1')],exit.entryAllocations.map((r,i)=>i===1?{...r,idScope:'other'}:r),
    exit.entryAllocations.map((r,i)=>i===2?{...r,feeUsd:'0.1'}:r)]) {
    const report=run([...events,{...exit,entryAllocations:allocations}]).reports.get('A');
    assert.ok(report.reason);assert.equal(report.scenarios.length,0);assert.ok(report.allocation.pending.some(e=>e.id==='6'));
    assert.equal(report.quantity.actual,'1');
  }
});
test('a reversal order joins the two portions only for a captured reversal plan',()=>{
  const reverse=plan('R',{side:'short',inputValue:3,notional:390,entryPrice:130,takeProfitPrice:120,stopLossPrice:140,
    capture:{purpose:'reverse',rawQuantity:'3'},observation:{account:'owner'}});
  const evaluated=scenarioSettlement({...reverse,notional:130});
  reverse.positionComparison={symbol:'SOL',mode:'net',current:{purpose:'reverse',side:'short',unit:'SOL',
    quantity:'3',closed:'2',added:'1',realized:'60',openingNotional:'130',openingFee:'0',
    exits:Object.fromEntries(Object.entries(evaluated).map(([k,v])=>[k,{net:textAmount(v.net),exitFee:'0',carry:'0'}]))}};
  const reverseFill=fill('6','sell','3','130','0.6','R','flip');
  const cover=fill('7','buy','1','120','0.1',null,'cover');
  const open=fill('1','buy','2','100','0','A','enter');
  const {reports}=run([open,reverseFill,cover],[plans[0],reverse]);
  const r=reports.get('R');
  verified(r,'9.7'); verified(reports.get('A'),'59.6');
  assert.equal(r.reversal.closingNet,'59.6'); assert.equal(r.reversal.closed.actual,'2');
  assert.equal(r.reversal.opened.actual,'1');assert.equal(r.reversal.quantity.actual,'3');
  const {positions,orders,h}=run([open,{...reverseFill,planId:null},cover],[plans[0],reverse]);
  const p=positions.closed.find(p=>p.side==='short');
  const link=confirmPlanOrder(reverse,p,'flip',orders,h,[]);
  assert.equal(retainOrderLinks([link],orders).length,1);applyOrderLinks([link],orders);
  const claim=indexPlanFills(positions,[plans[0],reverse],'live',orders).get(p).get('R');
  verified(compareExecution(p,reverse,claim.fills,claim.reversal),'9.7');
  assert.throws(()=>confirmPlanOrder({...reverse,capture:{purpose:'increase'}},p,'flip',orders,h,[]));
});

test('an unconverted fee with an exact reference holds only the affected plan',()=>{
  const unconverted={...fee,amount:'0.9',cash:{currency:'COIN',decimals:1},
    entryAllocations:[{fillId:'3',idScope:'receipt',amount:'0.9'}]};
  const {reports}=run([...opens,trim,last,unconverted]);
  verified(reports.get('A'),'7.4');
  assert.equal(reports.get('B').scenarios.length,0);
  assert.ok(reports.get('B').allocation.pending.some(e=>e.id==='5'));
});
