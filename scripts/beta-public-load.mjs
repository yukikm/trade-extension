// Both ZIPs default to the same public candle adapter. Run the dashboard and
// the extension worker independently so their cache policies remain visible.
import assert from 'node:assert/strict';
import {setTimeout as delay} from 'node:timers/promises';
import {loadMarket,loadSpotWindow} from '../extension/market.js';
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
  let now=end+100, phase, marks, completeViews, priceKinds, fallbackViews;
  function measure(name,ticker=false) {
    if (!marks.has(name)) marks.set(name,{granularity:ticker ? 'latest quote' : '5m',times:[],calls:0,
      requests:0,cacheHits:0,failureCacheHits:0,expected:0,valid:0,missing:0,http200:0,upstream429:0,http429:0,volumeMissing:0});
    return marks.get(name);
  }
  const clients=Array.from({length:20},(_,i)=>{
    const {venue,pool}=markets[mix==='concentrated'?0:i%markets.length];
    const spotName='GeckoTerminal/bars', candles=venue+'/bars', quote=venue+'/ticker';
    const sources=[spotName,candles];
    if (surface==='panel' && venue!=='jupiter' && (venue!=='gmtrade'||pool.symbol==='SOL')) sources.push(quote);
    const fetched=new Set(), pending=new Set(), replies=new Map();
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
      // Omit one requested candle, repeat another: the adapter must return
      // 862 distinct closed bars from 863 raw records, even with HTTP 200.
      const bars=phase==='invalid200' ? [stamps[2],...stamps.slice(2)] : stamps;
      if ((phase==='coldFault' || phase==='withinBackoff') && (failCold!=='spot' || isSpot)) {
        stats.upstream429++;
        response=new Response(null,{status:429,headers:{'retry-after':'2'}});
      } else if (isSpot) {
        assert.equal(u.searchParams.get('limit'),String(count));
        assert.ok(u.pathname.includes('/'+pool.pool+'/'));
        response=Response.json({meta:{base:{address:pool.token,coingecko_coin_id:pool.coin},quote:{address:pool.counter,coingecko_coin_id:pool.counterCoin}},
          data:{attributes:{ohlcv_list:bars.map(t=>[t/1000,100,100,100,100,2])}}});
      } else if (isTicker) {
        let payload=tickerFixture(venue,pool.symbol,now);
        if (phase==='invalid200' || phase==='invalidTicker') payload=[{},[],tickerFixture(venue,pool.symbol,now-65_000)][i%3];
        response=Response.json(payload);
      } else response=Response.json(venuePayload(venue,u,bars));
      if (!isTicker) replies.set(name,response.clone());
      if (response.status===200) stats.http200++;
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
      const degraded=outage || phase==='invalid200' || phase==='invalidTicker';
      latest=null;
      let result;
      if (surface==='panel') {
        try { result=await panel.refresh(venue,i+':fixture',pool.symbol); }
        catch (error) { if (!degraded) throw error; }
        latest=await panel.cachedBars(venue,pool.symbol);
        if (!outage) assert.equal(result.historyError,null);
      } else {
        try { latest=await loadMarket(venue,{now,fetcher,symbol:pool.symbol}); }
        catch (error) { if (!degraded) throw error; }
      }
      // loadMarket can reject on one failed parallel read before its sibling
      // finishes. Count both responses in the phase that initiated them.
      await Promise.all(pending);
      pending.clear();
      if (!degraded) {
        assert.equal(latest?.spot.length,count);
        assert.equal(latest?.perp.length,count);
      }
      if (latest?.spot.length===count && latest?.perp.length===count) completeViews++;
      const kind=result?.market.priceKind;
      if (surface==='panel') {
        const label=kind??'unavailable';
        priceKinds[label]=(priceKinds[label]??0)+1;
        if (sources.includes(quote) && kind==='candle-close') fallbackViews++;
      }
      // A product view can withhold its entire comparison on one bad source.
      // Re-read only the captured response bytes with the production adapters
      // to measure independently usable bars without issuing another request.
      let series=latest;
      if (!series && (replies.get(spotName)?.ok || replies.get(candles)?.ok)) {
        const replay=url=>replies.get(new URL(url).hostname==='api.geckoterminal.com' ? spotName : candles).clone();
        try { series=await loadMarket(venue,{symbol:pool.symbol,now,fetcher:replay,allowPerpOnly:true}); }
        catch {
          const spot=await loadSpotWindow(end,{asset:pool.symbol,now,fetcher:replay}).catch(()=>[]);
          series={spot:spot.filter(r=>r.time>=stamps[0]),perp:[]};
        }
      }
      for (const name of sources) {
        const ticker=name===quote, stats=measure(name,ticker);
        stats.requests++;
        const cached=surface==='panel' && !fetched.has(name);
        const bars=name===spotName ? series?.spot : series?.perp;
        const received=ticker ? Number(kind==='last-trade' || kind==='oracle-mid') : (bars?.length??0);
        if (cached) {
          if (!received) stats.failureCacheHits++;
          else stats.cacheHits++;
        }
        if (phase==='warm' || phase==='withinBackoff') assert.equal(cached,surface==='panel');
        // A failed dashboard comparison can still receive a valid series from
        // the other provider. Track source delivery separately from the view.
        stats.valid+=received;
        stats.expected+=ticker?1:count;
        stats.missing+=(ticker?1:count)-received;
        if (!ticker) stats.volumeMissing+=bars?.filter(row=>row.volume==null).length??0;
      }
    };
  });
  const report={};
  for (phase of failCold==='ticker'?['invalidTicker']:failCold==='quality'?['invalid200']:failCold?['coldFault','withinBackoff','recovery']:['cold','warm']) {
    marks=new Map();
    completeViews=0;priceKinds={};fallbackViews=0;
    if (phase==='withinBackoff') now+=2_000;
    if (phase==='recovery') now+=16_000; // Past the worker's 10-second error backoff.
    const durations=await Promise.all(clients.map(async run=>{
      const at=performance.now(); await run(); return performance.now()-at;
    }));
    assert.equal(completeViews,['coldFault','withinBackoff','invalid200'].includes(phase)?0:20);
    if (['invalid200','invalidTicker'].includes(phase) && surface==='panel') {
      assert.equal(priceKinds['candle-close'],20);
      assert.equal(fallbackViews,15);
    }
    report[phase]={users:20,completeViews,...(surface==='panel' && {priceKinds,fallbackViews}),markets:mix==='concentrated'?1:15,p95Ms:p95(durations),
      sources:Object.fromEntries([...marks].sort().map(([name,{times,...s}])=>{
        assert.ok(s.expected>0);
        const fails=['coldFault','withinBackoff'].includes(phase) && (failCold!=='spot' || name==='GeckoTerminal/bars');
        const missing=phase==='invalidTicker' && name.endsWith('/ticker') ? s.expected : phase==='invalid200' ? (name.endsWith('/ticker') ? s.expected : 2*s.requests) : fails?s.expected:0;
        assert.equal(s.missing,missing);
        assert.equal(s.valid+s.missing,s.expected);
        if (phase==='invalid200') assert.equal(s.http200,s.calls);
        assert.equal(s.calls,times.length);
        assert.equal(s.http429,fails?s.calls:0);
        return [name,{...s,p95Ms:times.length?p95(times):null,cacheHitPct:100*s.cacheHits/s.requests,
          missingPct:100*s.missing/s.expected}];
      }))};
  }
  return report;
}
