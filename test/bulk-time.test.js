import test from 'node:test';
import assert from 'node:assert/strict';
import { estimateBulkTime } from '../extension/bulk-time.js';

const hour = 3_600_000, minute = 60_000;
const start = Date.UTC(2026,0,2,1), early = start + 7 * minute + 23_000, late = early + 9 * hour;
const now = late + hour;
const evidence = {symbol:'ZEC', side:'short', action:'open', price:123.46, priceDigits:2,
  quantity:1.23, quantityDigits:2, times:[late,early]};
function bar(time, value = 100) {
  const t = time - time % minute;
  return {t,T:t + minute,o:value,h:value,l:value,c:value,v:2,n:3};
}
const match = {...bar(early,123),h:123.455,v:'1.225'};
const other = bar(late);
const estimate = (rows, patch = {}) =>
  estimateBulkTime({...evidence,...patch},{now,fetcher:() => Response.json(rows)});

test('one public BULK read covers whole hours and returns only a candidate second marked as estimated', async () => {
  const calls = [];
  const result = await estimateBulkTime(evidence,{now, fetcher:(url,init) => {
    calls.push({url:new URL(url),init});
    return Response.json([other,bar(start),match]);
  }});
  assert.deepEqual(result,{time:early,estimated:true});
  assert.equal(calls.length,1);
  const [{url,init}] = calls;
  assert.equal(url.origin + url.pathname,'https://mainnet-api1.bulk.trade/api/v1/klines');
  assert.deepEqual(Object.fromEntries(url.searchParams),{symbol:'ZEC-USD',interval:'1m',startTime:String(start),
    endTime:String(start + 10 * hour - 1),limit:'600'});
  assert.equal(init.method,'GET');
  assert.equal(init.body,undefined);
  assert.equal(init.credentials,'omit');
  assert.equal(init.referrerPolicy,'no-referrer');
  assert.equal(init.redirect,'error');
  assert.equal(init.cache,'no-store');
  assert.deepEqual(await estimate([bar(early),bar(late,123.46)]),{time:late,estimated:true});
});

test('price and quantity use the original decimals, including exact ties', async () => {
  assert.deepEqual(await estimate([match,other]),{time:early,estimated:true});
  assert.equal(await estimate([{...match,h:'123.454999999999999999'},other]),null);
  assert.equal(await estimate([{...match,v:'1.224999999999999999'},other]),null);
  assert.equal(await estimate([bar(early,'123.465'),other]),null);
  assert.equal(await estimate([{...match,n:0,v:0},other]),null);
  assert.deepEqual(await estimate([match,{...other,n:5,v:0}]),{time:early,estimated:true});
  assert.equal(await estimate([{...match,n:5,v:0},other]),null);
  assert.equal(await estimate([bar(early),other]),null);
});

test('ambiguous price ranges, missing minutes and partial DST coverage do not resolve', async () => {
  const overlap = {...bar(late,123.46),v:0.01};
  for (const rows of [[match],[other],[match,match,other],[match,overlap],[overlap,match],[match,bar(late,123.46)]])
    assert.equal(await estimate(rows),null);
  const dst = {times:[late,early,early + hour]};
  assert.equal(await estimate([match,other],dst),null);
  assert.deepEqual(await estimate([match,other,bar(early + hour)],dst),{time:early,estimated:true});
});

test('invalid bar metadata, malformed responses and service failures fail closed', async () => {
  for (const patch of [{t:other.t - 1},{T:other.T - 1},{v:-1},{v:null},
    {o:101},{h:99},{l:0},{c:99},{s:'SOL-USD'},{symbol:'BTC-USD'},{i:'5m'},{interval:'1h'}])
    assert.equal(await estimate([match,{...other,...patch}]),null,JSON.stringify(patch));
  for (const response of [Response.json([match,other],{status:206}),Response.json([match,other],
    {headers:{'content-range':'bytes 0-1/10'}}),Response.json({data:[match,other]}),new Response('bad')])
    assert.equal(await estimateBulkTime(evidence,{now,fetcher:() => response}),null);
  assert.equal(await estimateBulkTime(evidence,{now,fetcher:() => { throw Error('offline'); }}),null);
});

test('unknown scope, oversized windows and unfinished candidate candles do not trigger a public request', async () => {
  let requests = 0;
  const fetcher = () => { requests++; return Response.json([]); };
  for (const patch of [{symbol:'ZEC-USD'},{account:'never'},{price:0},{quantity:Infinity},{action:'reduce'},{side:'buy'},
    {priceDigits:1},{quantityDigits:-1},{times:[]},{times:[early]},{times:[late,late]},{times:[late,early + 1]},
    {times:[late,early + 1000]},{times:[early - 8 * hour,late]}])
    assert.equal(await estimateBulkTime({...evidence,...patch},{now,fetcher}),null);
  assert.equal(await estimateBulkTime(evidence,{now:other.T - 1,fetcher}),null);
  assert.equal(await estimateBulkTime(evidence,{now,fetcher,signal:AbortSignal.abort()}),null);
  assert.equal(requests,0);
});
