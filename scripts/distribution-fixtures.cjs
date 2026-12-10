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
function threeBooks() {
  const rows = [];
  for (const [index, {signal,small}] of three.entries()) {
    const entry = time(signal+2), exit = time(signal+3);
    rows.push({time:entry,observedAt:entry,bids:[['99','10']],asks:[['100',index===1 ? '1' : '10']],
      markLow:'100',markHigh:'100'});
    if (index === 2) continue;
    rows.push({time:exit,observedAt:exit,bids:index === 0 ? [['110','1'],['108','10']] : [[String(100+small.net),'10']],
      asks:[['120','10']],markLow:'100',markHigh:'110'});
  }
  return {version:1,venue:'bulk',symbol:'SOL',source:'Synthetic distribution regression, three independent signals',rows};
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
module.exports = { now, selected, bars, quotes, three, threeBooks, hundredBooks };
