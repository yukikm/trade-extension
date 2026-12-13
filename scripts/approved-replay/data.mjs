// Build only the reviewed market metadata, ordinals and coarse numerical
// measures for the replay. Keep original identifiers and amounts private.
import { decimal, UNIT } from '../../extension/decimal.js';
import { isMarketSymbol } from '../../extension/markets.js';
import { compareReplay } from './comparison.mjs';

export const bucketMs = 30 * 60 * 1000;
const venues = ['bulk','pacifica','phoenix','jupiter','gmtrade'];
export function requireData(ok, message) {
  if (!ok) throw Error(message);
}
function fields(value,keys) {
  requireData(value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key=>Object.hasOwn(value,key)), 'Unexpected or missing fields in private replay data');
}
function exact(value) {
  requireData(typeof value==='string' && /^-?\d{1,15}(?:\.\d{1,15})?$/.test(value), 'Expected a decimal amount');
  return decimal(value);
}
function positive(value) {
  const n=exact(value);
  requireData(n>0n, 'Expected a positive amount');
  return n;
}
const round = (n,d) => n<0n ? -((-n+d/2n)/d) : (n+d/2n)/d;
function integer(value) {
  const n=Number(value);
  requireData(Number.isSafeInteger(n),'Normalized value outside the supported range');
  return n;
}
function quarter(time) {
  const date=new Date(time);
  return date.getUTCFullYear()+' Q'+(Math.floor(date.getUTCMonth()/3)+1);
}
function series(items, size) {
  return Array.isArray(items) && items.length>0 && items.length<=size;
}

export function prepareReplay(source) {
  const custom=Object.hasOwn(source,'checkInputs');
  fields(source,['kind','version','venue','symbol','marketSource','basis','bars','positions',...(custom?['checkInputs']:[])]);
  requireData(['actual','synthetic-test'].includes(source.kind) && /^v[1-9]\d{0,4}$/.test(source.version) &&
    venues.includes(source.venue) && isMarketSymbol(source.symbol) &&
    ['venue-candles','geckoterminal'].includes(source.marketSource) && source.basis==='linear-usd', 'Unsupported provenance, version or market');
  requireData(series(source.bars,1000) && source.bars.length>=3 && series(source.positions,1000),'Missing or oversized replay');
  const start=source.bars[0].time;
  requireData(Number.isSafeInteger(start) && start>=Date.UTC(2000,0) && start<=Date.UTC(2100,0) && start%bucketMs===0,'Invalid start of 30-minute series');
  const base=positive(source.bars[0].open);
  const priceIndex=value=>integer(round(value*100n,base));
  const bars=source.bars.map((bar,i)=>{
    fields(bar,['time','open','high','low','close']);
    const [o,h,l,c]=[bar.open,bar.high,bar.low,bar.close].map(positive);
    requireData(bar.time===start+i*bucketMs && h>=o && h>=c && l<=o && l<=c,'Missing or inconsistent market candle');
    return [o,h,l,c].map(priceIndex);
  });
  const positionIds=new Set(), fillIds=new Set();
  const unique=(ids,id)=>{
    requireData(typeof id==='string' && id.length>0 && id.length<=256 && !ids.has(id),'Missing or repeated private identifier');
    ids.add(id);
  };
  const positions=source.positions.map(position=>{
    fields(position,['id','side','fills','fundingUsd','borrowUsd','netUsd']);
    unique(positionIds,position.id);
    requireData(['long','short'].includes(position.side) && series(position.fills,200) && position.fills.length>=2,'Incomplete position');
    let held=0n, added=0n, entry=0n, exit=0n, fees=0n, lastTime=0;
    const fills=position.fills.map((fill,i)=>{
      fields(fill,['id','phase','time','quantity','price','feeUsd']);
      unique(fillIds,fill.id);
      requireData(Number.isSafeInteger(fill.time) && fill.time>lastTime && fill.time>=start && fill.time<start+bars.length*bucketMs,'Ambiguous or out-of-range fill time');
      lastTime=fill.time;
      const qty=positive(fill.quantity), price=positive(fill.price);
      requireData(fill.phase==='entry'||fill.phase==='exit','Unknown fill phase');
      if (fill.phase==='entry') {added+=qty;held+=qty;entry+=price*qty;}
      else {held-=qty;exit+=price*qty;}
      requireData(i===position.fills.length-1 ? held===0n : held>0n,'Incomplete flat-to-flat lifecycle');
      fees+=exact(fill.feeUsd);
      return {phase:fill.phase,bar:Math.floor((fill.time-start)/bucketMs),index:priceIndex(price),qty};
    });
    const gross=position.side==='long' ? exit-entry : entry-exit;
    const funding=exact(position.fundingUsd), borrow=exact(position.borrowUsd);
    const originalNet=exact(position.netUsd);
    requireData(gross-(fees+funding+borrow)*UNIT===originalNet*UNIT,'Position settlement does not reconcile');
    // Component rounding is visible as its own row. Round per 10,000 USD of
    // entry notional so the original quantities and USD amounts stay private.
    const bp=value=>integer(round(value*10000n,entry));
    const parts={gross:bp(gross),fees:bp(fees*UNIT),funding:bp(funding*UNIT),borrow:bp(borrow*UNIT),net:bp(originalNet*UNIT)};
    parts.rounding=integer(BigInt(parts.net)-BigInt(parts.gross)+BigInt(parts.fees)+BigInt(parts.funding)+BigInt(parts.borrow));
    requireData(BigInt(Math.abs(parts.net))*100000000n <= BigInt(Number.MAX_SAFE_INTEGER)*10000n,'Settlement exceeds the supported comparison range');
    // Round the cumulative amount in each phase, then report each fill's
    // increment. Equal-sized split fills still sum to 100% on each side.
    const cumulative={entry:0n,exit:0n}, shown={entry:0,exit:0};
    const shares=fills.map(({phase,bar,index,qty})=>{
      cumulative[phase]+=qty;
      const total=integer(round(cumulative[phase]*20n,added)*5n);
      const sharePct=total-shown[phase];
      shown[phase]=total;
      return {phase,bar,index,sharePct};
    });
    return {first:position.fills[0].time,last:lastTime,sourceId:position.id,side:position.side,cashBps:parts,fills:shares};
  });
  positions.sort((a,b)=>a.first-b.first || a.last-b.last || (a.sourceId<b.sourceId?-1:1));
  const data={schema:1,kind:source.kind,version:source.version,venue:source.venue,symbol:source.symbol,marketSource:source.marketSource,
    period:[quarter(start),quarter(start+bars.length*bucketMs-1)],bucketMinutes:30,bars,
    positions:positions.map(({side,cashBps,fills},i)=>{
      const id='P'+(i+1);
      return {id,side,cashBps,fills:fills.map((fill,j)=>({id:id+'-F'+(j+1),...fill}))};
    })};
  // These inputs enter the private review copy and every signatory's digest.
  // They can be chosen in the source before any candidate is approved.
  let bar,principalCents;
  if (custom) {
    fields(source.checkInputs,['bar','principalCents']);
    ({bar,principalCents}=source.checkInputs);
    requireData(Array.isArray(principalCents) && principalCents.length===2 && principalCents[0]!==principalCents[1],
      'Choose two different comparison principals');
    for (const size of principalCents) requireData(compareReplay(data,bar,size).ids.length>0,'No similar closed trades on the selected candle');
  } else {
    principalCents=[10000,20000];
    bar=bars.findLastIndex((_,i)=>compareReplay(data,i,principalCents[0]).ids.length>0);
    requireData(bar>=0,'No candle has a comparable closed trade');
  }
  return {...data,checkInputs:{bar,principalCents:[...principalCents]}};

}
