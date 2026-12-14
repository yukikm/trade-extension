import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketOverview } from '../extension/click-market-overview.js';
import { clickCandle } from '../extension/click-candle.js';
import { capturePanelMarket, verifiedMarket } from '../extension/fundamentals-market.js';
import { installPublicReads } from '../extension/public-market-reads.js';
import { matchChartSelection } from '../extension/live-chart.js';
import { loadChartMinute, loadMarket } from '../extension/market.js';
import { spotSeries } from '../extension/spot-series.js';

const step = 300_000, minute = 60_000;
const start = Date.UTC(2026, 0, 1, 10), end = start + step;
const owner = { tabId:43, documentId:'abc', now:end + 1000 };
const base = { kind:'candle', start, minutes:5, asset:'SOL', venue:'bulk' };
const selected = { exchange:'BULK', symbol:'SOL-USD', start, minutes:5, open:100, high:103, low:98, close:99 };
const bars = (interval = step) => Array.from({length:13}, (_, i) => ({
  time:start + (i - 12) * interval, availableAt:start + (i - 11) * interval,
  open:100, high:103, low:98, close:101, volume:i === 12 ? 3 : 2,
}));

test('M1–3 use fixed-point rounding and one matched market across all three assets and five venues', async () => {
  for (const venue of ['bulk','jupiter','gmtrade','pacifica','phoenix']) {
    for (const asset of ['SOL','BTC','ETH']) {
      const spot = bars(), perp = [{...spot.at(-1), close:99.999999995}];
      spot.at(-1).close = 100.000000005;
      const target = {...base, venue, asset};
      const capture = capturePanelMarket(target, owner.tabId, owner.documentId);
      const {fundamentalsToken:token} = capture({spot,perp}, owner.now);
      const record = await verifiedMarket({...target,token,price:'9999999'}, owner);
      const usdc = ['pacifica','phoenix'].includes(venue);
      assert.deepEqual(record.market, {
        pool:spotSeries[asset].market, start, end, basis:'assumed', price:'0.00000001', volume:'1.5',
        venue:{
          basis:['jupiter','gmtrade'].includes(venue) ? 'oracle' : 'trade',
          unit:usdc ? 'USDC' : 'USD', change:'-0.00000001', spread:usdc ? null : '-0.00000001',
        },
      });
      assert.equal(record.history.length,12);
      assert.deepEqual(record.history[0],{start:start-12*step,end:start-11*step,volume:2});
      assert.equal(record.availableAt,end);
      assert.equal(record.retrievedAt,owner.now);
    }
  }
});

test('no shift to earlier bars, no post-close revisions, no negative zero or invented baseline', async () => {
  async function read(spot) {
    const {fundamentalsToken:token} = capturePanelMarket(base, owner.tabId, owner.documentId)({spot,perp:[]},owner.now);
    return verifiedMarket({...base, token},owner);
  }
  const rows = bars();
  assert.deepEqual(await read(rows.slice(0,-1)),{market:null});
  rows.at(-1).close = 99.999999996;
  rows.at(-1).availabilityBasis = 'observed';
  const record = await read([...rows.slice(1), {...rows.at(-1),close:102,availableAt:end+1}]);
  assert.equal(record.market.basis,'observed');
  assert.equal(record.market.price,'0');
  assert.equal(record.market.venue,null);
  assert.equal(record.market.volume,null);
  assert.equal((await read(rows.map(b=>({...b,volume:0})))).market.volume,null);
  rows.at(-1).availableAt++;
  assert.deepEqual(await read(rows),{market:null});
});

test('overview has an independent worker receipt without commentary and expires on the next boundary', async () => {
  const service = createMarketOverview({
    permitted:async()=>false, clock:()=>owner.now,
    fetcher: async url => url.includes('geckoterminal') ? pool(bars()) : new Response('',{status:503}),
  });
  const {overview} = await service.read(owner.tabId,owner.documentId,'bulk','SOL');
  assert.equal(overview.token,undefined);
  const target = {...base, kind:'overview', token:overview.fundamentalsToken};
  const record = await verifiedMarket(target,owner);
  assert.equal(record.market.price,'1');
  assert.equal(record.market.volume,'1.5');
  for (const patch of [{tabId:44},{documentId:'other'},{now:end+step}])
    assert.equal(await verifiedMarket(target,{...owner,...patch}),null);
  for (const patch of [{venue:'phoenix'},{asset:'BTC'},{start:start-step},{kind:'candle'}])
    assert.equal(await verifiedMarket({...target,...patch},owner),null);
  await service.read(owner.tabId,owner.documentId,'bulk','SOL');
  assert.equal(await verifiedMarket(target,owner),null);
});

test('only the already selected overview receipt can be rechecked across a bar boundary', async () => {
  const target = { ...base, kind:'overview' };
  const capture = () => capturePanelMarket(target, owner.tabId, owner.documentId)({ spot:bars(), perp:[] }, owner.now);
  const selection = { ...target, token:capture().fundamentalsToken };
  const original = await verifiedMarket(selection, owner);
  assert.equal(original.market.start, start);
  const later = { ...owner, now:end + step };
  const recheck = { ...later, selected:true };
  assert.equal(await verifiedMarket(selection, later), null);
  assert.equal(await verifiedMarket({ ...selection, selected:true }, later), null);
  assert.equal(await verifiedMarket(selection, recheck), original);
  assert.equal(await verifiedMarket({ ...selection, token:crypto.randomUUID() }, recheck), null);
  assert.equal(await verifiedMarket(selection, { ...recheck, documentId:'other' }), null);
  capture();
  assert.equal(await verifiedMarket(selection, recheck), null);
});

function pool(spot) {
  return Response.json({data:{attributes:{ohlcv_list:spot.map(b=>[
    b.time/1000,b.open,b.high,b.low,b.close,b.volume,
  ])}}});
}

function fixtures(url) {
  const stepMs = url.includes('aggregate=1') ? minute : step;
  return url.includes('geckoterminal') ? pool(bars(stepMs)) : Response.json([[start,100,103,98,99,50]]);
}

test('an exact minute from the panel does not fall back to a five-minute simulation', async () => {
  const candle = await clickCandle('bulk',{...selected,minutes:1},{...owner,fetcher:fixtures});
  const target = {...base,minutes:1,token:candle.fundamentalsToken};
  const record = await verifiedMarket(target,owner);
  assert.equal(record.market.end,start+minute);
  assert.equal(record.history.at(-1).start,start-minute);
  assert.equal(record.market.price,'1');
  assert.equal(record.market.venue.change,'-1');
  assert.equal(await verifiedMarket({...target,minutes:5},owner),null);
  const old = capturePanelMarket(target,owner.tabId,owner.documentId);
  capturePanelMarket(target,owner.tabId,owner.documentId);
  assert.deepEqual(old({spot:bars(minute),perp:[]},owner.now),{});
  assert.equal(await verifiedMarket(target,owner),null);
});

test('wire prices just inside the half-way boundary stay flat for spot and venue candles', async () => {
  const close = '100.0000000049999999999', open = '100.0000000000000000001';
  for (const minutes of [1, 5]) {
    const fetcher = async url => url.includes('geckoterminal')
      ? new Response(`{"data":{"attributes":{"ohlcv_list":[[${start / 1000},100,103,98,${close},2]]}}}`)
      : new Response(`[[${start},${open},103,98,100.000000005,2]]`);
    const candle = await clickCandle('bulk', {...selected,minutes,close:100.000000005}, {...owner,fetcher});
    assert.equal(candle.spot.close,Number(close));
    assert.equal(candle.perp.open,Number(open));
    const record = await verifiedMarket({...base,minutes,token:candle.fundamentalsToken},owner);
    assert.equal(record.market.price,'0');
    assert.equal(record.market.venue.change,'0');
    assert.equal(record.spot.close,close);
    assert.equal(record.perp.open,open);
  }
});

test('spot revisions that differ beyond Number precision cannot share an evidence receipt', async () => {
  const fetcher = async url => url.includes('geckoterminal')
    ? new Response(`{"data":{"attributes":{"ohlcv_list":[
        [${start / 1000},100,103,98,100.0000000049999999999,2],
        [${start / 1000},100,103,98,100.000000005,2]
      ]}}}`)
    : fixtures(url);
  const candle = await clickCandle('bulk',selected,{...owner,fetcher});
  assert.equal(candle.spot,null);
  const record = await verifiedMarket({...base,token:candle.fundamentalsToken},owner);
  assert.equal(record.market,null);
});

test('a direct Pacifica kline keeps the source digits for the native interval change', async () => {
  const until = start + 3 * step, close = '99.9999999950000000001';
  const fetcher = async url => {
    if (String(url).includes('geckoterminal'))
      return pool([0,1,2].map(i => ({...bars().at(-1),time:start+i*step})));
    if (new URL(url).searchParams.get('interval') === '5m') return Response.json({success:true,data:[]});
    return new Response(`{"success":true,"data":[{"s":"SOL","i":"15m","t":${start},"T":${until},
      "o":100,"h":103,"l":98,"c":${close},"v":2}]}`);
  };
  const bar = {...selected,minutes:15,exchange:'Pacifica',symbol:'SOL',close:Number(close)};
  const options = {...owner,now:until,fetcher};
  const candle = await clickCandle('pacifica',bar,options);
  assert.equal(candle.perp.close,Number(close));
  const record = await verifiedMarket({...base,venue:'pacifica',minutes:15,token:candle.fundamentalsToken},options);
  assert.equal(record.market.venue.change,'0');
  assert.equal(record.perp.close,close);
});

test('a review fetch discloses only UTC buckets, and only the selected point contributes', async () => {
  const requests = [], time = end + 54_321;
  const target = {...base, kind:'position',mode:'live',time,owner:{account:'private',positionId:'private'}};
  const fetcher = async (url, options) => {
    requests.push(url);
    assert.equal(options.credentials,'omit');
    assert.equal(options.redirect,'error');
    assert.equal(options.referrerPolicy,'no-referrer');
    return fixtures(url);
  };
  const options = {...owner,fetcher,now:end+4_000_000};
  for (const patch of [{asset:'NEAR/..'},{mode:'demo'},{mode:'archive'},{minutes:1},{start:start+step*20}])
    assert.equal(await verifiedMarket({...target,...patch},options),null);
  assert.equal(requests.length,0);
  const record = await verifiedMarket(target,options);
  assert.equal(record.market.end,end);
  assert.equal(record.market.volume,'1.5');
  assert.equal(record.market.venue.change,'-1');
  assert.equal(requests.length,2);
  assert.ok(requests.every(url=> !url.includes('private') && !url.includes(String(time))));
  const query = new URL(requests.find(url=>url.includes('geckoterminal'))).searchParams;
  assert.equal(query.get('limit'),'25');
  assert.equal(query.get('before_timestamp'),String((start+3_600_000)/1000-1));
  assert.equal(Object.hasOwn(record,'owner'),false);
  requests.length = 0;
  await verifiedMarket({...target, time:start, subMs:'1', start:start-step}, options);
  const justAfter = new URL(requests.find(url=>url.includes('geckoterminal'))).searchParams;
  assert.equal(justAfter.get('before_timestamp'),query.get('before_timestamp'));
});

// Run the real dashboard -> MV3 channel; replace only Chrome ports and HTTP.
function dashboard(t, fetcher) {
  const saved = { fetch:globalThis.fetch, chrome:globalThis.chrome, document:globalThis.document, location:globalThis.location };
  t.after(() => Object.assign(globalThis,saved));
  const runtime = {id:'atlas',getURL:s=>'chrome-extension://atlas/'+s,onConnect:{addListener:f=>runtime.open=f}};
  installPublicReads(runtime);
  globalThis.fetch = fetcher;
  globalThis.chrome = {runtime};
  globalThis.document = {};
  globalThis.location = new URL(runtime.getURL('dashboard.html'));
  runtime.connect = ({name}) => {
    let receive, reply;
    const onDisconnect = {addListener(){}};
    runtime.open({ name, onDisconnect,
      sender:{id:runtime.id,tab:{id:owner.tabId},documentId:owner.documentId,frameId:0,url:runtime.getURL('dashboard.html')},
      onMessage:{addListener:f=>receive=f,removeListener(){}}, postMessage:message=>reply(message),
    });
    return {onDisconnect,disconnect(){},onMessage:{addListener:f=>reply=f},postMessage:message=>receive(message)};
  };
}

test('dashboard replays only worker observations for that document; archive and fabricated values are ineligible', async t => {
  dashboard(t,fixtures);
  const {fundamentalsReads:reads} = await loadChartMinute('bulk',start,{now:owner.now});
  const target = {...base,mode:'live',kind:'dashboard',minutes:1,bar:{...selected,minutes:1},reads};
  const one = await verifiedMarket(target,owner);
  assert.equal(one.market.end,start+minute);
  assert.equal(one.market.price,'1');
  assert.equal(await verifiedMarket(target,{...owner,documentId:'other'}),null);
  for (const patch of [{mode:'archive'}, {reads:undefined}, {reads:{...reads,tokens:['abc']}},
    {bar:null}, {asset:'ETH'}, {bar:{...target.bar,close:101}}])
    assert.equal(await verifiedMarket({...target,...patch},owner),null);
  const data = await loadMarket('bulk',{now:owner.now,chartMinutes:15});
  const five = await verifiedMarket({...target,minutes:5,bar:null,until:end,reads:data.fundamentalsReads,spot:[{close:1000}]},owner);
  assert.equal(five.market.end,end);
  assert.equal(five.market.price,'1');
  assert.equal(five.market.venue.change,'-1');
});

test('a sparse Pacifica native chart is provable from its direct receipt without a simulation', async t => {
  const requests = [], until = start + 3 * step;
  const bar = {...selected,exchange:'Pacifica',symbol:'SOL',minutes:15};
  dashboard(t, url => {
    requests.push(url);
    if (url.includes('geckoterminal'))
      return pool([...bars(),...bars().slice(-2).map((b,i)=>({...b,time:start+(i+1)*step}))]);
    const i = new URL(url).searchParams.get('interval');
    return Response.json({success:true,data:i === '5m' ? [] : [
      {s:'SOL', i, t:start, T:until, o:100,h:103,l:98,c:99,v:2},
    ]});
  });
  const data = await loadMarket('pacifica',{now:until,allowPerpOnly:true,chartMinutes:15});
  assert.equal(data.perp.length,0);
  await matchChartSelection(bar,data);
  assert.equal(data.fundamentalsReads.tokens.length,3);
  const target = {...base,venue:'pacifica',mode:'live',kind:'dashboard',minutes:15,bar,until,reads:data.fundamentalsReads};
  const result = await verifiedMarket(target,{...owner,now:until+1});
  assert.equal(requests.length,3);
  assert.equal(result.market.end,until);
  assert.equal(result.market.venue.unit,'USDC');
  assert.equal(result.market.venue.change,'-1');
  assert.equal(result.market.venue.spread,null);
  assert.equal(result.market.volume,null);
  assert.equal(await verifiedMarket({...target,bar:null,minutes:5},owner),null);
});

test('a daily receipt retains thirteen UTC days across pages and a manual 5m reselection uses its own close', async t => {
  const day = 86_400_000, at = Date.UTC(2026,0,2), until = at + day;
  const bar = {...selected,start:at,minutes:1440};
  let requests = 0;
  dashboard(t, url => {
    requests++;
    const params = new URL(url).searchParams, count = Number(params.get('limit'));
    if (!url.includes('geckoterminal')) {
      const from = Number(params.get('startTime'));
      return Response.json(Array.from({length:count}, (_,i)=>[from+i*step,100,103,98,99,2]));
    }
    const to = (Number(params.get('before_timestamp')) + 1) * 1000;
    return pool(Array.from({length:count}, (_,i)=>{
      const time = to - (i+1)*step;
      return {time,open:100,high:103,low:98,close:time===at ? 98 : 101,volume:time>=at ? 3 : 2};
    }));
  });
  const data = await loadMarket('bulk',{now:until,chartMinutes:1440});
  assert.equal(data.fundamentalsReads.tokens.length,5);
  const target = {...base,mode:'live',kind:'dashboard',start:at,bar,minutes:1440,until,reads:data.fundamentalsReads};
  const source = {...owner,now:until+1};
  const daily = await verifiedMarket(target,source);
  assert.deepEqual(daily.history[0],{start:at-12*day,end:at-11*day,volume:576});
  assert.equal(daily.market.price,'1');
  assert.equal(daily.market.volume,'1.5');
  const manual = await verifiedMarket({...target,bar:null,minutes:5},source);
  assert.equal(manual.market.end,at+step);
  assert.equal(manual.market.price,'-2');
  assert.equal(requests,5);
});

test('dynamic pool AI evidence requires both the discovery and OHLCV worker receipts for this symbol', async t => {
  const asset = 'OTHER', requests = [];
  const token = (id, symbol, coin) => ({ id: 'test_' + id, type: 'token',
    attributes: { symbol, address:id, coingecko_coin_id:coin } });
  const included = [token('other', asset, 'other'), token('payment', 'USDC', 'usd-coin')];
  const ref = ({ id, type }) => ({ data: { id, type } });
  dashboard(t, url => {
    requests.push(url);
    if (url.includes('/search/pools')) return Response.json({ included, data: [{
      id:'test_verified', type:'pool', attributes:{address:'verified',reserve_in_usd:'200'},
      relationships:{base_token:ref(included[0]), quote_token:ref(included[1])},
    }] });
    if (url.includes('/pools/verified/')) return Response.json({
      meta:{base:included[0].attributes, quote:included[1].attributes},
      data:{attributes:{ohlcv_list:[[start/1000,100,103,98,101,2]]}},
    });
    return Response.json([[start,100,103,98,99,2]]);
  });
  const { fundamentalsReads:reads } = await loadMarket('bulk',{now:owner.now,symbol:asset});
  assert.equal(reads.tokens.length, 3);
  const target = { ...base, kind:'dashboard', mode:'live', until:end, asset, reads };
  const verified = await verifiedMarket(target,owner);
  assert.equal(verified.market.pool,'gt:OTHER:test:verified');
  assert.equal(verified.market.price,'1');
  for (const token of reads.tokens) {
    const partial = { ...reads, tokens:reads.tokens.filter(t => t !== token) };
    const missing = await verifiedMarket({ ...target, reads:partial, spotSpec:{symbol:asset,market:'forged'} },owner);
    assert.ok(!missing?.market);
  }
  assert.equal(requests.length,3);
});
