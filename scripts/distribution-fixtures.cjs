// Fixed synthetic inputs. No exchange account, position or real market history.
const interval = 300_000;
const bars = 864;
const now = Date.UTC(2026, 11, 8, 12);
const start = now - bars * interval;
const selected = 850;
const time = index => start + interval * index;
const outcomes = [...Array(60).fill(18),...Array(20).fill(-13),...Array(10).fill(-12),...Array(10).fill(-30)];
// The three recorded outcomes are intentionally separate from price snapshots.
// An unfilled order with a confirmed zero fee cannot be inferred from a shallow book.
const three = [
  { signal:80, small:{net:10}, large:{net:18} },
  { signal:380, small:{net:6}, large:{filled:0,fee:0,net:0} },
  { signal:700, small:{net:-4}, large:{fee:null,net:null} },
];
function quotes(scenario) {
  const cases = scenario === 'three' ? three.map(x=>[x.signal,x.small.net]) : outcomes.map((n,i)=>[20 + 8*i,n]);
  const spots = new Set(cases.map(([i])=>i));
  spots.add(selected);
  const exit = new Map(cases.map(([i,n])=>[i+3,100+n]));
  const spot = [], perp = [];
  for (let i=0;i<bars;i++) {
    const changed = scenario === 'future' && i > selected;
    const close = changed ? 140 : spots.has(i) ? 101 : 99;
    const price = changed ? 245 : (exit.get(i) ?? 100);
    spot.push([time(i)/1000,100,Math.max(close,100),Math.min(close,100),close,changed ? 2100 : 100]);
    const insufficient = scenario === 'insufficient' && spots.has(i-2);
    const volume = insufficient || (scenario === 'missing' && i === cases[0][0]+2) ? 0 : 100;
    perp.push([time(i),price,price,price,price,volume]);
  }
  return {spot:{data:{attributes:{ohlcv_list:spot.toReversed()}}},perp};
}
function threeReceipts() {
  const orders=[];
  for (const [i,{signal}] of three.entries()) for (const large of [false,true]) {
    const id='attempt-'+signal+'-'+(large?'large':'small');
    const entry=time(signal+2), exit=time(signal+3);
    const quantity=large?'2':'1';
    const executed=large?['1.5','0','1'][i]:'1';
    const exitOrderId=executed==='0'?null:id+'-exit';
    const exitPrice=large?['112','106','96'][i]:['110','106','96'][i];
    const fill=(orderId,side,at,price)=>({id:orderId+'-fill',orderId,side,time:at,quantity:executed,price});
    const terminalAt=entry+1000;
    orders.push({orderId:id,type:'market',side:'buy',signalAt:time(signal+1),submittedAt:entry,
      deadline:terminalAt,terminalAt,observedAt:exit+1,exitAt:exit,referencePrice:'100',
      quantity,executedQuantity:executed,status:executed===quantity?'filled':'expired',
      entryFills:executed==='0'?[]:[fill(id,'buy',entry,'100')],exitOrderId,
      exitFills:executed==='0'?[]:[fill(exitOrderId,'sell',exit,exitPrice)],
      costs:large && i===2 ? null : {id:id+'-costs',orderId:id,exitOrderId,through:executed==='0'?terminalAt:exit,
        currency:'USD',complete:true,signedTotalUsd:'0',postings:[]}});
  }
  return {version:2,venue:'bulk',symbol:'SOL',account:'wallet-A',source:'Synthetic market-order and final USD statements',orders};
}
function hundredBooks() {
  const rows = [];
  for (const [i,net] of outcomes.entries()) {
    const entry = time(22+i*8), exit = entry + interval, exitBid = 100 + net - 1;
    rows.push({time:entry,observedAt:entry,bids:[['99','10']],asks:[['100','10']],markLow:'100',markHigh:'100'},
      {time:exit,observedAt:exit,bids:[[String(exitBid),'10']],asks:[[String(exitBid+1),'10']],markLow:'100',markHigh:'100'});
  }
  return {version:1,venue:'bulk',symbol:'SOL',source:'Synthetic books: $1 less per unit at exit',rows};
}
module.exports = { now, selected, bars, quotes, three, threeReceipts, hundredBooks };
