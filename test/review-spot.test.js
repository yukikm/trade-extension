import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSpotWindow } from '../extension/market.js';
import { reviewSpotCache, reviewSpotWindows, backfillReviewSpot } from '../extension/review-spot.js';
import { spotContext } from '../extension/review.js';

const bar = 300000, window = 864 * bar;
const start = Math.floor(Date.UTC(2026, 10, 20) / window) * window;
const now = start + 10 * window;
const pos = (openedAt, symbol='SOL') => ({ openedAt, symbol });

test('time windows coalesce nearby SOL entries, including the twelve prior bars at a window boundary', async () => {
  const a = pos(start + bar + 1), b = pos(start + bar * 10, 'SOL-PERP');
  const covered = pos(start + window * 2);
  const positions = [a, a, b, pos(start, 'BTC'), covered, pos(now + window)];
  const windows = reviewSpotWindows(positions, (p) => p === covered ? { volumeRatio: 1 } : null, now);
  assert.equal(windows.length, 1);
  assert.equal(windows[0][0], start + window);
  assert.deepEqual([...windows[0][1]], [start,start + bar * 9]);
  const first = start - bar * 12;
  const rows = Array.from({length: 864 + 13}, (_, i) => [(first + i * bar)/1000, 100, 102, 99, 101, 10]);
  const observed = [];
  const result = await backfillReviewSpot(windows, { onWindow: (bars) => observed.push(...bars),
    load: async until => loadSpotWindow(until, {now, fetcher: async (href, options) => {
      const url = new URL(href);
      assert.equal(url.searchParams.get('before_timestamp'), String((start + window) / 1000 - 1));
      assert.equal(url.searchParams.get('limit'), '876');
      assert.equal(options.credentials, 'omit');
      return Response.json({ data: { attributes: { ohlcv_list: rows } } });
    }})});
  assert.equal(result.completed, 1);
  const context = spotContext(observed);
  assert.equal(context(a).time, start);
  assert.equal(context(a).volumeRatio, 1);
  assert.equal(context(b).time, start + bar * 9);
  assert.ok(observed.every(x => x.time < b.openedAt));
  assert.deepEqual(reviewSpotWindows([a,b], context, now), []);
});

test('rate limiting keeps successful windows available and stops subsequent requests', async () => {
  const positions = [1,2,3].map(i => pos(start + i * window));
  const windows = reviewSpotWindows(positions, () => null, now);
  const kept = [];
  const result = await backfillReviewSpot(windows, { onWindow: (b) => kept.push(...b), load: async (until) => {
    if (until === windows[1][0]) throw Object.assign(Error('HTTP 429'), {status:429});
    return [{time: [...windows[0][1]][0]}];
  }});
  assert.equal(kept.length, 1);
  assert.deepEqual(result, {completed:1, failed:1, remaining:1, lastError:'HTTP 429'});
  const controller = new AbortController();
  controller.abort();
  const cancelled = await backfillReviewSpot(windows,{signal:controller.signal, onWindow(){assert.fail();},load(){assert.fail();}});
  assert.equal(cancelled.completed,0);
});

test('wrapped-token OHLC identity and cutoff are checked before matching a BULK asset', async () => {
  const {reviewMarkets,spotReferenceAsset} = await import('../extension/review-markets.js');
  assert.equal(spotReferenceAsset({venue:'bulk',symbol:'NEAR-USD'}), 'NEAR');
  assert.equal(spotReferenceAsset({venue:'other',symbol:'NEAR-USD'}), null);
  assert.equal(spotReferenceAsset({venue:'bulk',symbol:'NVDA-USD'}), 'NVDA');
  assert.equal(spotReferenceAsset({venue:'bulk',symbol:'NEAR/SOL'}), null);
  const token = reviewMarkets.NEAR;
  const meta = {base:{address:token.token,coingecko_coin_id:token.coin},
                quote:{address:token.counter,coingecko_coin_id:token.counterCoin}};
  const bars=[[(start-bar)/1000,2,3,1,2,10]];
  async function read(metadata) {
    return loadSpotWindow(start,{now,asset:'NEAR',fetcher:async href => {
      const url=new URL(href);
      assert.equal(url.searchParams.get('token'),token.token);
      assert.equal(url.searchParams.get('currency'),'usd');
      return Response.json({meta:metadata,data:{attributes:{ohlcv_list:bars}}});
    }});
  }
  assert.equal((await read(meta))[0].close, 2);
  await assert.rejects(read({base:meta.quote,quote:meta.base}), /形式/);
  const position = {id:'selected',symbol:'NEAR-USD',venue:'bulk',openedAt:start+bar,events:[{time:start+9*bar}]};
  const windows=reviewSpotWindows([position],(p)=>p.openedAt===position.openedAt ? {volumeRatio:1} : null,now,'NEAR',position.id);
  assert.deepEqual([...windows[0][1]],[start+8*bar]);
});

test('after a successful window, a rate-limited read resumes once at the provider delay', async () => {
  const listed = [[start,new Set([start-bar])],[start+window,new Set([start+window-bar])]];
  const got = [], waits = [];
  let calls = 0;
  const result = await backfillReviewSpot(listed,{spacingMs:0,
    onWindow:bars=>got.push(bars.length),onRateLimit:(ms,completed)=>waits.push([ms,completed]),
    load:async until=>{
      if (++calls === 2) throw Object.assign(Error('rate limited'),{status:429,retryAfterMs:5});
      return [{time:until-bar}];
    }});
  assert.deepEqual(got,[1,1]);
  assert.deepEqual(waits,[[5,1]]);
  assert.equal(result.completed,2);
});

test('backfilled context is shared for one market load but cannot override a late observed source', () => {
  const cache = reviewSpotCache();
  const bars = Array.from({length:13}, (_, i) => ({
    time:start+i*bar, open:100, close:102, high:105, low:99, volume:12,
  }));
  const entry = { symbol:'SOL', openedAt:start+13*bar };
  const last = bars.at(-1);
  const delayed = [{ ...last, close:99, availableAt:entry.openedAt+1 }];
  cache.setSource([]);
  cache.add(bars, 'SOL', new Set([last.time]));
  assert.equal(cache.context([])(entry).volumeRatio, 1);
  assert.equal(cache.context([])(entry).move, 1);
  cache.setSource(delayed);
  cache.add(bars, 'SOL', new Set([last.time]));
  const lookup = cache.context(delayed);
  assert.equal(lookup(entry), null);
  assert.equal(lookup({...entry, openedAt:entry.openedAt+1}).move, -1);
  assert.deepEqual(cache.checked.get('SOL'), new Set([last.time]));
  assert.equal(reviewSpotCache().context([])(entry), null);
});
