import test from 'node:test';
import assert from 'node:assert/strict';
import { candleReplay } from '../extension/candle-replay.js';
import { createLiveService } from '../extension/live-worker.js';

const step = 300_000;
const end = Date.UTC(2026, 11, 3, 14);
const context = { venue: 'bulk', symbol: 'SOL' };
const bar = {
  exchange: 'BULK', symbol: 'SOL-USD', start: end - step, minutes: 5,
  open: 100, high: 102, low: 99, close: 101,
};
const fetcher = async url => {
  const { hostname, searchParams } = new URL(url);
  if (hostname === 'api.geckoterminal.com') {
    const rows = Array.from({ length: 36 }, (_, i) =>
      [(end - (36 - i) * step) / 1000, 100, 102, 99, i % 12 === 0 ? 100 : 101, 50]);
    return Response.json({ data: { attributes: { ohlcv_list: rows } } });
  }
  if (searchParams.get('interval') === '1m') return Response.json([[end, 100, 102, 99, 101, 10]]);
  // Deliberately include future prices. Only completed 5m candles count.
  return Response.json(Array.from({ length: 48 }, (_, i) =>
    [end - (36 - i) * step, 100, 102, 99, 101, 10]));
};

test('unlinked replay matches past spot direction and volume through the selected close only', async () => {
  const result = await candleReplay(context, { ...bar, notional: 99 }, { now: end + step, fetcher });
  assert.deepEqual(result.terms, {
    side: 'long', notional: 1000, compareNotional: 500, signalMode: 'similar', thresholdPct: 0.5,
    holdMinutes: 15, feeBps: 3.5, slippageBps: 2, carryBpsPerHour: 0, targetPct: 2, stopPct: 1, exitMode: 'time',
  });
  assert.equal(result.asOf, end);
  assert.equal(result.results.evaluated, 17);
  assert.equal(result.results.period.end, end - step);
  assert.equal(result.current.wins, 0);
  assert.ok(result.current.mean < result.comparison.mean && result.comparison.mean < 0);
  assert.equal(result.current.winMean, null);
  assert.equal(result.current.lossMean, result.current.worstDecileMean);
  assert.deepEqual(Object.keys(result.results.split), ['earlier', 'later']);
  assert.ok(!('cases' in result.results));
});

test('a selected minute is verified independently of the last completed 5m replay candle', async () => {
  const minute = { ...bar, start: end, minutes: 1 };
  const reads = [];
  const result = await candleReplay(context, minute, { now: end + step, fetcher: async url => {
    const { hostname, searchParams } = new URL(url);
    if (hostname === 'mainnet-api1.bulk.trade')
      reads.push([searchParams.get('interval'), Number(searchParams.get('endTime')) + 1]);
    return fetcher(url);
  } });
  assert.deepEqual(reads, [['1m', end + 60_000], ['5m', end]]);
  assert.equal(result.asOf, end + 60_000);
  assert.equal(result.results.evaluated, 17);
  await assert.rejects(candleReplay(context, { ...minute, high: 103 }, { now: end + step, fetcher }), /四本値/);
});

test('daily backtests validate all component candles without re-fetching a thirteen-day volume baseline', async () => {
  const start = Date.UTC(2026, 11, 2), close = start + 86400000;
  const reads = [];
  const replay = await candleReplay(context, { ...bar, start, minutes:1440 }, {
    now:close, fetcher:async href => {
      const url = new URL(href);
      const spot = url.hostname === 'api.geckoterminal.com';
      const count = Number(url.searchParams.get('limit'));
      reads.push([spot ? 'spot' : 'perp', count]);
      const rows = Array.from({length:count}, (_, i) =>
        [(close - (count - i) * step) / (spot ? 1000 : 1), 100, 102, 99, 101, 50]);
      return Response.json(spot ? {data:{attributes:{ohlcv_list:rows}}} : rows);
    },
  });
  assert.deepEqual(reads.sort(), [['perp',864], ['spot',864]]);
  assert.equal(replay.asOf, close);
  assert.ok(replay.results.evaluated > 0);
});

test('when no hourly threshold is crossed, unlinked candles still evaluate matched setups and linked rules stay explicit', async () => {
  const flat = async url => {
    if (new URL(url).hostname !== 'api.geckoterminal.com') return fetcher(url);
    const rows = Array.from({ length: 36 }, (_, i) =>
      [(end - (36 - i) * step) / 1000, 100, 102, 99, 101, 50]);
    return Response.json({ data: { attributes: { ohlcv_list: rows } } });
  };
  const options = { now:end, fetcher:flat };
  const unlinked = await candleReplay(context, bar, options);
  assert.ok(unlinked.results.evaluated > 0);
  assert.ok(unlinked.current.mean < 0, 'flat fills still incur simulated fees and slippage');
  const draft = { ...unlinked.terms, signalMode:'threshold' };
  const linked = await candleReplay(context, bar, { ...options, readDraft:async () => draft });
  assert.deepEqual(linked.terms, draft);
  assert.equal(linked.results.evaluated, 0);
  assert.equal(linked.current.mean, null);
});

test('a linked replay revalidates the same tab receipt after loading and exposes only replay terms', async () => {
  let clock = end;
  const service = createLiveService({ clock: () => clock });
  const { estimate } = await service.estimate('bulk', '1:document', {
    unit: 'SOL', value: 3, side: 'short', entryPrice: 120, compareRatio: 0.25, signalMode: 'similar',
  });
  const readDraft = () => service.pendingDraft('1:document', estimate.id);
  const result = await candleReplay(context, bar, { now: end, fetcher, readDraft });
  assert.equal(result.terms.notional, 360);
  assert.equal(result.terms.compareNotional, 90);
  assert.equal(result.terms.side, 'short');
  assert.equal(result.terms.signalMode, 'similar');
  assert.ok(result.results.evaluated > 0);
  assert.doesNotMatch(JSON.stringify(result), /orderIntent|entryPrice|inputValue|dailyProjection|quote|account|case[s]"/);
  const expire = url => { clock = estimate.validUntil; return fetcher(url); };
  await assert.rejects(candleReplay(context, bar, { now: end, fetcher: expire, readDraft }), /試算を更新/);
});

test('venue-specific candle replays preserve direction and distinguish oracle simulations from trade prices', async () => {
  const times = Array.from({ length:36 }, (_, i) => end - (36 - i) * step);
  const series = [
    ['pacifica', 'Pacifica', 'SOL', () => ({success:true, data:times.map(t =>
      ({ s:'SOL', i:'5m', t, T:t + step, o:100, h:102, l:99, c:101, v:10 }))})],
    ['phoenix', 'Phoenix', 'SOL', q => ({ symbol:'SOL', timeframe:'5m', from:Number(q.get('from')), to:end,
      bars:times.map(time => ({ time, open:100, high:102, low:99, close:101, volume:10, isFinal:true })) })],
    ['jupiter', 'Jupiter Perps', 'SOLUSD', () => ({ s:'ok', t:times.map(t => t / 1000),
      o:times.map(() => 100), h:times.map(() => 102), l:times.map(() => 99), c:times.map(() => 101) })],
    ['gmtrade', 'GMX', 'SOL/USD', () => ({ tokenSymbol:'SOL', period:'5m',
      candles:times.map(t => [t / 1000, 100, 102, 99, 101]) })],
  ];
  for (const [venue, exchange, symbol, response] of series) {
    const side = venue === 'jupiter' ? 'short' : 'long';
    const result = await candleReplay({ ...context, venue, side }, { ...bar, exchange, symbol }, {
      now:end, fetcher:async href => {
        const url = new URL(href);
        return url.hostname === 'api.geckoterminal.com' ? fetcher(href) : Response.json(response(url.searchParams));
      },
    });
    assert.equal(result.terms.side, side, venue);
    assert.equal(result.priceBasis, venue === 'jupiter' || venue === 'gmtrade' ? 'oracle' : 'trade', venue);
    assert.equal(result.results.evaluated, 17, venue);
    assert.equal(result.current.wins, 0, venue);
    assert.ok(result.current.mean < 0, venue);
  }
});

test('incorrect source, unfinished bars and canceled reads cannot start a replay', async () => {
  let requests = 0;
  const options = { now: end, fetcher: () => requests++ };
  for (const patch of [{ symbol:'ETH-USD' }, { provisional:true }, { start:end }])
    await assert.rejects(candleReplay(context, { ...bar, ...patch }, options));
  await assert.rejects(candleReplay(context, bar, { ...options, signal: AbortSignal.abort() }));
  assert.equal(requests, 0);
  await assert.rejects(candleReplay(context, { ...bar, high:103 }, { now: end, fetcher }), /四本値/);
});
