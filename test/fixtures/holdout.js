// Complete synthetic position executions with original publication/receipt times.
// The ten-case distribution repeats identically in each evaluation half.
import { spotSeries } from '../../extension/spot-series.js';
export const hour=3_600_000,bar=300_000;
export function holdoutFixture(start=Date.UTC(2026,0,1)) {
  const rule={id:'bulk-sol/v1',source:'Synthetic calibration register v1',venue:'bulk',symbol:'SOL',side:'long',
    notionals:['100','200'],thresholdPct:'0.5',holdMinutes:15,trainingFrom:start,frozenAt:start+hour,
    evaluationFrom:start+hour,evaluationSplit:start+51*hour,evaluationTo:start+101*hour,
    validUntil:start+108*hour,minCount:100,maxMissingPct:'0',maxGapUsd:['0','0']};
  const source=spotSeries.SOL;
  rule.spotSeries={symbol:'SOL',market:source.market,network:source.network,pool:source.pool,base:source.token,counter:source.counter,
    priceKind:'spot',quote:'USD',intervalMs:bar,seriesId:source.market+':spot:usd:5m',version:'1'};
  rule.orderSource='Synthetic fills and all costs r1';
  rule.settlementSource='Synthetic exchange position receipts r1';
  const spot=[],windows=[],settlements=[];
  for (let i=0;i<=100;i++) {
    const time=start+i*hour+4*bar,entryTime=time+bar,exitTime=entryTime+3*bar;
    for (let j=0;j<4;j++) {
      const t=time-(j+1)*bar;
      spot.push({time:t,endAt:t+bar,availableAt:t+bar,basis:'published',observedAt:t+bar,publishedAt:t+bar,
        seriesId:rule.spotSeries.seriesId,version:'1',revision:'r1',close:j===0?'101':'100'});
    }
    const slot=(i+9)%10, profit=slot<6?18:slot<8?-13:slot<9?-12:-30;
    const liquidity=(at,price,size)=>({at,sequence:1,triggerReference:null,quoteUsd:'1',levels:[[String(price),String(size)]]});
    windows.push({entryTime,exitTime,orders:[1,2].map(q=>({notionalUsd:String(100*q),sizingPriceUsd:'100',type:'market',
      tick:'1',lot:'1',limit:null,trigger:null,deadline:entryTime+1000,knownAt:exitTime+500,
      terminal:{at:entryTime+500,filledQuantity:String(q)},entries:[liquidity(entryTime,100,q)],exits:[liquidity(exitTime,100+profit,q)],feeCashUsd:'0'}))});
    for (const qty of [1,2]) settlements.push({positionRef:'synthetic-'+i+'-'+qty,venue:rule.venue,symbol:rule.symbol,
      side:rule.side,entryTime,notionalUsd:String(100*qty),source:rule.settlementSource,knownAt:exitTime+500,
      fills:[
        {phase:'entry',at:entryTime,price:'100',quantity:String(qty),quoteUsd:'1',before:'0',after:String(qty),sequence:400},
        {phase:'exit',at:exitTime,price:String(100+profit),quantity:String(qty),quoteUsd:'1',before:String(qty),after:'0',sequence:401},
      ]});
  }
  return {version:2,dataset:'Fixture receipts and published spot closes r1',spotSource:{...rule.spotSeries},rule,spot,settlements,
    orders:{version:2,venue:'bulk',symbol:'SOL',quote:'USD',source:'Synthetic fills and all costs r1',side:'long',windows}};
}
export const assessmentContext = r=>({mode:'live',venue:r.venue,symbol:r.symbol,side:r.side,notional:r.notionals[0],
  compareNotional:r.notionals[1],holdMinutes:r.holdMinutes,thresholdPct:r.thresholdPct,asOf:r.evaluationTo});

// Pure assessment tests model a local registration separately from the file.
// Browser tests register through IndexedDB before the simulated evaluation begins.
export const testRegistration = rule=>({terms:JSON.stringify(rule),registeredAt:rule.evaluationFrom-1});
