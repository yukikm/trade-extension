// Synthetic providers only. Exercise the production candle adapters and the loopback HTTP API.
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {setTimeout as delay} from 'node:timers/promises';
import {createMarketServer} from '../server/market-api.js';
import {loadMarket} from '../extension/market.js';
import {spotSeries} from '../extension/spot-series.js';

const step = 300_000, count = 13, end = Date.UTC(2026,11,4,12), start = end-count*step;
export const venues = {bulk:'mainnet-api1.bulk.trade',pacifica:'api.pacifica.fi',phoenix:'perp-api.phoenix.trade',
  jupiter:'perps-api.jup.ag',gmtrade:'gmtrade-web-backend.gmtrade.xyz'};
const times = Array.from({length:count},(_,i)=>start+i*step);
const pools = Object.values(spotSeries);
export const p95 = measurements => Math.round([...measurements].sort((a,b)=>a-b)[Math.ceil(measurements.length*0.95)-1]*10)/10;

export function venuePayload(venue, url, stamps) {
  const query = url.searchParams, symbol = query.get('symbol');
  if (venue === 'jupiter') return {s:'ok',symbol,resolution:'5',t:stamps.map(t=>t/1000),
    ...Object.fromEntries(['o','h','l','c'].map(key=>[key,stamps.map(()=>100)]))};
  if (venue === 'gmtrade') return {period:'5m',tokenSymbol:query.get('tokenSymbol'),candles:stamps.map(t=>[t/1000,100,100,100,100])};
  if (venue === 'phoenix') return {symbol:url.pathname.split('/').at(-1),timeframe:'5m',from:Number(query.get('from')),to:Number(query.get('to')),
    bars:stamps.map(time=>({time,open:100,high:100,low:100,close:100,volume:2,isFinal:true}))};
  const data = stamps.map(t=>({t,T:t+step,o:100,h:100,l:100,c:100,v:2,n:1,s:symbol,i:'5m'}));
  return venue === 'pacifica' ? {success:true,data} : data;
}

async function listen(server) {
  await new Promise((ok,fail)=>server.once('error',fail).listen(0,'127.0.0.1',ok));
  return 'http://127.0.0.1:'+server.address().port;
}
const close = server => new Promise(ok=>server.close(ok));

export async function marketLoad(scenario, shared, faults = false) {
  let clock = end+100, phase = 'cold', marks = new Map();
  const servers = [];
  function row(source) {
    if (!marks.has(source)) marks.set(source,{times:[],calls:0,upstream429:0,http429:0,hit:0,coalesced:0,miss:0,
      expected:0,missing:0,stale:0,volumeMissing:0,unmapped:0,liveSpotMissing:0});
    return marks.get(source);
  }
  const sourceFor = route=>'CoinGecko/'+route;
  function observeCache(route, state) { row(sourceFor(route))[state]++; }
  async function coin(url) {
    assert.equal(url.hostname,'pro-api.coingecko.com');
    const path = url.pathname;
    const route = path.endsWith('/coins/markets') ? 'snapshot' : path.endsWith('/news') ? 'materials' : 'bars';
    const stats = row(sourceFor(route));
    stats.calls++;
    await delay(5);
    if (phase === 'coldFault' || phase === 'fault' && route === 'bars') {
      stats.upstream429++;
      return new Response(null,{status:429,headers:{'Retry-After':'2'}});
    }
    if (route === 'snapshot') return Response.json([{id:url.searchParams.get('ids'),current_price:100,
      total_volume:phase === 'fault' ? null : 1000,last_updated:new Date(clock).toISOString()}]);
    if (route === 'materials') return Response.json([start-step,start+step].map((time,i)=>({type:'news',title:'Fixture',
      source_name:'Fixture',url:'https://example.invalid/'+i,posted_at:new Date(time).toISOString(),related_coin_ids:[url.searchParams.get('coin_id')]})));
    const pool = pools.find(p=>path.includes('/'+p.pool+'/'));
    assert.ok(pool);
    return Response.json({meta:{base:{address:pool.token,coingecko_coin_id:pool.coin},quote:{address:pool.counter,coingecko_coin_id:pool.counterCoin}},
      data:{attributes:{ohlcv_list:times.filter(t=>t/1000<=Number(url.searchParams.get('before_timestamp'))).map(t=>[t/1000,100,100,100,100,2])}}});
  }
  try {
    const venueServer = createServer(async (req,res)=>{
      const u = new URL(req.url,'http://localhost'), venue = u.pathname.split('/')[1];
      if (!Object.hasOwn(venues,venue)) {res.writeHead(404).end(); return;}
      const stats = row(venue); stats.calls++;
      await delay(5);
      if (phase === 'coldFault' || phase === 'fault' && venue === 'phoenix') {
        stats.upstream429++; res.writeHead(429,{'Retry-After':'2'}).end(); return;
      }
      const stamps = phase === 'fault' ? times.filter((_,i)=>i!==1) : times;
      res.writeHead(200,{'content-type':'application/json'}).end(JSON.stringify(venuePayload(venue,u,stamps)));
    });
    servers.push(venueServer);
    const venueOrigin = await listen(venueServer);
    const clients = [];
    for (let i=0;i<(shared?1:20);i++) {
      const api = createMarketServer({now:()=>clock,fetcher:coin,observeCache,
        proKey:'synthetic',demoKey:null,modelKey:null,invitesFile:null,extensionOrigin:null,pairingCode:null,
        commentaryEnabled:false,explanationsEnabled:false});
      servers.push(api);
      clients.push(await listen(api));
    }
    const marketKeys = Object.keys(venues).flatMap(v=>pools.map(p=>[v,p]));
    const phases = faults === 'cold' ? ['coldFault','recovery'] : faults ? ['cold','fault','recovery'] : ['cold','warm'];
    const report = {};
    for (phase of phases) {
      marks = new Map();
      if (phase === 'fault' || phase === 'recovery') clock+=61_000;
      const symbols = new Set();
      const userTimes = [];
      await Promise.all(Array.from({length:20}, async (_,i)=>{
        const [venue,pool] = marketKeys[scenario==='concentrated' ? 0 : i%marketKeys.length];
        symbols.add(venue+'/'+pool.symbol);
        const api = clients[shared?0:i];
        async function measured(url, options={}) {
          const u = new URL(url), local = u.origin === 'http://127.0.0.1:8787';
          assert.ok(local || u.hostname === venues[venue], 'unregistered source');
          const source = local ? sourceFor(u.pathname.split('/').at(-1)) : venue;
          const target = (local ? api : venueOrigin+'/'+venue)+u.pathname+u.search;
          const stats = row(source), at = performance.now();
          const units = local ? (source.endsWith('bars') ? count : source.endsWith('snapshot') ? 2 : 1) : 0;
          stats.expected += units;
          let response, bytes;
          try {
            response = await fetch(target, options);
            bytes = await response.arrayBuffer();
          } catch (error) {
            stats.missing += units;
            stats.times.push(performance.now()-at);
            throw error;
          }
          stats.times.push(performance.now()-at);
          if (response.status===429) stats.http429++;
          if (!response.ok) stats.missing += units;
          if (local && response.ok) {
            const data = JSON.parse(new TextDecoder().decode(bytes));
            if (data.freshness==='stale') stats.stale++;
            if (source.endsWith('bars')) {stats.missing+=count-data.data.length;}
            if (source.endsWith('snapshot')) {
              stats.missing+=2-data.data.length;
              stats.unmapped+=data.gaps.filter(g=>g.reason==='contract_unmapped').length;
            }
            if (source.endsWith('materials')) {stats.missing+=Number(data.coverage!=='complete');}
          }
          return new Response(bytes,{status:response.status,headers:response.headers});
        }
        const path = 'http://127.0.0.1:8787/v1/markets/'+pool.market+'/';
        const at = performance.now();
        const [market,snapshot,materials] = await Promise.allSettled([
          loadMarket(venue,{fetcher:measured,now:clock,endTime:end,symbol:pool.symbol,spotProvider:'local',chartOnly:true,allowPerpOnly:true}),
          measured(path+'snapshot?quote=USD'),
          measured(path+'materials?'+new URLSearchParams({from:start,to:end,knownThrough:clock})),
        ]);
        if (phase==='coldFault') {
          for (const item of [snapshot,materials]) assert.equal(item.value?.status,429);
        }
        if (phase!=='coldFault' && (phase!=='fault' || venue!=='phoenix')) {
          assert.equal(market.status,'fulfilled',market.reason?.message);
          assert.equal(market.value.perp.length,phase==='fault' ? count-1 : count);
          assert.equal(market.value.spot.length,phase==='fault' ? 0 : count);
        } else assert.equal(market.status,'rejected');
        // A stale API series can have complete historical bars while being
        // ineligible for the current comparison. Count both outcomes.
        row(sourceFor('bars')).liveSpotMissing+=count-(market.value?.spot.length ?? 0);
        const stats = row(venue), bars = market.value?.perp ?? [];
        stats.expected+=count;stats.missing+=count-bars.length;
        stats.volumeMissing+=bars.filter(b=>b.volume==null).length;
        userTimes.push(performance.now()-at);
      }));
      assert.equal(symbols.size,scenario==='concentrated'?1:15);
      report[phase]={users:20,markets:symbols.size,p95Ms:p95(userTimes),sources:Object.fromEntries([...marks].sort().map(([source,stats])=>{
        const {times,...counts}=stats;
        const cached=source.startsWith('CoinGecko/');
        const granularity=source.endsWith('/snapshot') ? 'observation/24h volume' : source.endsWith('/materials') ? 'publication time' : '5m';
        assert.equal(times.length,cached ? counts.hit+counts.coalesced+counts.miss : counts.calls);
        if (phase==='warm' && cached) assert.equal(counts.hit,times.length);
        if (phase==='coldFault') {
          assert.ok(counts.expected>0);
          assert.equal(counts.missing,counts.expected);
          assert.equal(counts.http429,times.length);
        }
        if (phase==='recovery') assert.equal(counts.stale+counts.missing+counts.upstream429,0);
        return [source,{requests:times.length,p95Ms:p95(times),granularity,cacheHitPct:cached ? 100*counts.hit/times.length : null,
          missingPct:Math.round(10000*counts.missing/counts.expected)/100,...counts}];
      }))};
    }
    return report;
  } finally { await Promise.all(servers.map(close)); }
}
