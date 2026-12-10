// Both ZIPs default to the same public candle adapter. Run the dashboard and
// the extension worker independently so their cache policies remain visible.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {loadMarket} from '../extension/market.js';
import {createLiveService} from '../extension/live-worker.js';
import {spotSeries} from '../extension/spot-series.js';
import {p95,venuePayload,venues} from './beta-market-load.mjs';

const end = Date.UTC(2026,11,4,12), step = 300_000, count = 864;
const stamps = Array.from({length:count},(_,i)=>end-(count-i)*step);
const markets = Object.keys(venues).flatMap(venue=>Object.values(spotSeries).map(pool=>({venue,pool})));

function tickerFixture(venue,symbol,now) {
  if (venue==='bulk') return {symbol:symbol+'-USD',lastPrice:'100',timestamp:String(BigInt(now)*1000000n)};
  if (venue==='pacifica') return {success:true,data:[{event_type:'fulfill_taker',symbol,price:'100',created_at:now}]};
  if (venue==='phoenix') return {hasMore:false,data:[{marketSymbol:symbol,price:'100',timestamp:new Date(now).toISOString()}]};
  return [{tokenSymbol:'SOL',tokenAddress:'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH',
    updatedAt:now,timestamp:Math.floor(now/1000),minPrice:'100000000000000000000000',maxPrice:'100000000000000000000000'}];
}

export async function publicMarketLoad(mix,surface,failCold=false) {
  let now=end+100, phase, marks, completeViews;
  function measure(name,ticker=false) {
    if (!marks.has(name)) marks.set(name,{granularity:ticker ? 'latest quote' : '5m',times:[],calls:0,
      requests:0,cacheHits:0,failureCacheHits:0,expected:0,missing:0,upstream429:0,http429:0,volumeMissing:0});
    return marks.get(name);
  }
  const clients=Array.from({length:20},(_,i)=>{
    const {venue,pool}=markets[mix==='concentrated'?0:i%markets.length];
    const spotName='GeckoTerminal/bars', candles=venue+'/bars', quote=venue+'/ticker';
    const sources=[spotName,candles];
    if (surface==='panel' && venue!=='jupiter' && (venue!=='gmtrade'||pool.symbol==='SOL')) sources.push(quote);
    const fetched=new Set(), pending=new Set(), available=new Map();
    let latest;
    async function request(url) {
      const u=new URL(url), isSpot=u.hostname==='api.geckoterminal.com';
      assert.ok(isSpot || u.hostname===venues[venue],'unexpected public source');
      const isTicker=!isSpot && (/\/ticker[s]?($|\/)|\/trades($|\/)/.test(u.pathname));
      const name=isSpot?spotName:isTicker?quote:candles;
      assert.ok(sources.includes(name));
      fetched.add(name);
      const stats=measure(name,isTicker);
      stats.calls++;
      const at=performance.now();
      await delay(5);
      let response;
      if ((phase==='coldFault' || phase==='withinBackoff') && (failCold!=='spot' || isSpot)) {
        stats.upstream429++;
        response=new Response(null,{status:429,headers:{'retry-after':'2'}});
      } else if (isSpot) {
        assert.equal(u.searchParams.get('limit'),String(count));
        assert.ok(u.pathname.includes('/'+pool.pool+'/'));
        response=Response.json({meta:{base:{address:pool.token,coingecko_coin_id:pool.coin},quote:{address:pool.counter,coingecko_coin_id:pool.counterCoin}},
          data:{attributes:{ohlcv_list:stamps.map(t=>[t/1000,100,100,100,100,2])}}});
      } else if (isTicker) response=Response.json(tickerFixture(venue,pool.symbol,now));
      else response=Response.json(venuePayload(venue,u,stamps));
      available.set(name,response.ok ? isTicker ? 1 : stamps.length : 0);
      if (response.status===429) stats.http429++;
      stats.times.push(performance.now()-at);
      return response;
    }
    function fetcher(url) {
      const task=request(url);
      pending.add(task);
      return task;
    }
    const panel=createLiveService({clock:()=>now,fetcher});
    return async () => {
      fetched.clear();
      const outage=phase==='coldFault' || phase==='withinBackoff';
      if (outage) latest=null;
      let result;
      if (surface==='panel') {
        try { result=await panel.refresh(venue,i+':fixture',pool.symbol); }
        catch (error) { if (!outage) throw error; }
        latest=await panel.cachedBars(venue,pool.symbol);
        if (!outage) assert.equal(result.historyError,null);
      } else {
        try { latest=await loadMarket(venue,{now,fetcher,symbol:pool.symbol}); }
        catch (error) { if (!outage) throw error; }
      }
      // loadMarket can reject on one failed parallel read before its sibling
      // finishes. Count both responses in the phase that initiated them.
      await Promise.all(pending);
      pending.clear();
      if (!outage) {
        assert.equal(latest?.spot.length,count);
        assert.equal(latest?.perp.length,count);
      }
      if (latest?.spot.length===count && latest?.perp.length===count) completeViews++;
      for (const name of sources) {
        const ticker=name===quote, stats=measure(name,ticker);
        stats.requests++;
        const cached=surface==='panel' && !fetched.has(name);
        if (cached) {
          if (!available.get(name)) stats.failureCacheHits++;
          else stats.cacheHits++;
        }
        if (phase==='warm' || phase==='withinBackoff') assert.equal(cached,surface==='panel');
        // A failed dashboard comparison can still receive a valid series from
        // the other provider. Track source delivery separately from the view.
        const received=available.get(name)??0;
        stats.expected+=ticker?1:count;
        stats.missing+=(ticker?1:count)-received;
        if (name===candles && ['gmtrade','jupiter'].includes(venue)) stats.volumeMissing+=received;
      }
    };
  });
  const report={};
  for (phase of failCold?['coldFault','withinBackoff','recovery']:['cold','warm']) {
    marks=new Map();
    completeViews=0;
    if (phase==='withinBackoff') now+=2_000;
    if (phase==='recovery') now+=16_000; // Past the worker's 10-second error backoff.
    const durations=await Promise.all(clients.map(async run=>{
      const at=performance.now(); await run(); return performance.now()-at;
    }));
    assert.equal(completeViews,['coldFault','withinBackoff'].includes(phase)?0:20);
    report[phase]={users:20,completeViews,markets:mix==='concentrated'?1:15,p95Ms:p95(durations),
      sources:Object.fromEntries([...marks].sort().map(([name,{times,...s}])=>{
        assert.ok(s.expected>0);
        const fails=['coldFault','withinBackoff'].includes(phase) && (failCold!=='spot' || name==='GeckoTerminal/bars');
        assert.equal(s.missing,fails?s.expected:0);
        assert.equal(s.calls,times.length);
        assert.equal(s.http429,fails?s.calls:0);
        return [name,{...s,p95Ms:times.length?p95(times):null,cacheHitPct:100*s.cacheHits/s.requests,
          missingPct:100*s.missing/s.expected}];
      }))};
  }
  return report;
}
