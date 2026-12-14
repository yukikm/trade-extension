import test from 'node:test';
import assert from 'node:assert/strict';
import { collectTrendContext, validTrendContext, validTrendPoints } from '../extension/trend-context.js';
import { validTrendInput, validTrendOutput } from '../extension/trend-review.js';
import { searchWindow } from '../extension/fundamentals.js';
import { points, stats, trendInput, trendOutput, trendJapanese } from './fixtures/trend-review.js';

const hour = 3_600_000, bar = 300_000, day = 24 * hour;
const end = Date.UTC(2025, 8, 1, 12);
const trade = {time:end + 1, asset:'SOL', action:'close', side:'long'};
const price = (at, priceUsd) => ({at, priceUsd, marketCapUsd:null, volume24hUsd:null});
const snapshot = query => ({
  asset:query.asset, tradeReview:true, reviewVersion:1, window:searchWindow(query),
  fetchedAt:end + 7*day, cursor:null, versions:[], exclusions:[], gaps:[], coveredIntervals:[],
  coinGecko:[price(end-hour, 90), price(end, 100), price(end+1, 1), price(end+bar-1, 1), price(end+bar, 95)],
  coinGeckoAfter:[price(end+bar+hour, 94)],
});
const signal = new AbortController().signal;

test('the fill bar is excluded and later exit moves use the original position side', async () => {
  const rows = [trade, {...trade, side:'short'}, {...trade, side:'short', action:'add'}];
  const ctx = await collectTrendContext(rows, async q => snapshot(q), signal);
  assert.equal(ctx.covered, 3);
  assert.equal(ctx.entries.opposedLaterFavorable, 1);
  assert.equal(ctx.exits.alignedLaterAdverse, 1);
  assert.equal(ctx.exits.opposedLaterFavorable, 1);
  assert.equal(ctx.exits.adverse, 1);
  assert.equal(ctx.exits.favorable, 1);
  const {stats:input} = globalThis.PerpAtlasTradeTrends.summarize(rows, {source:'screen', symbol:'SOL', now:end+day});
  assert.ok(validTrendContext(ctx, input));
  assert.ok(!validTrendContext({...ctx, exits:{...ctx.exits, alignedLaterFavorable:1}}, input));
  assert.ok(!validTrendContext({...ctx, priorNews:4}, input));
  assert.ok(!validTrendContext({...ctx, source:'url'}, input));
  assert.ok(!validTrendContext({...ctx, entries:{...ctx.entries, timestamp:end}}, input));
});

test('group lookups use at most three rounded searches, isolating missing markets and sparse observations', async () => {
  const seen = [];
  const result = await collectTrendContext(['BTC','SOL','ETH','ZEC','SOL'].map(asset => ({...trade, asset})), async query => {
    seen.push(query);
    if (query.asset !== 'SOL') throw Error('offline');
    return {...snapshot(query), coinGeckoAfter:null};
  }, signal);
  assert.deepEqual(seen.map(q => q.asset), ['SOL','BTC','ETH']);
  assert.deepEqual(seen[0], {asset:'SOL', bucketEnd:end + hour, version:1, reviewVersion:1, hours:25});
  assert.equal(result.covered, 2);
  assert.equal(result.exits.withMove, 2);
  assert.equal(result.exits.adverse + result.exits.favorable + result.exits.unchanged, 0);
  assert.equal(await collectTrendContext([trade], async () => null, signal), undefined);
  const abort = new AbortController();
  await assert.rejects(collectTrendContext([trade], async () => abort.abort(), abort.signal), {name:'AbortError'});
});

test('only eligible news on the correct side of the fill contributes to coverage', async () => {
  const topic = (id, publishedAt, revisedAt) => ({source:'crypto.news', title:'Solana staking report ' + id,
    url:'https://crypto.news/solana-report-' + id + '/', publishedAt, ...(revisedAt && {revisedAt})});
  const collect = archiveNews => collectTrendContext([trade], async q => ({
    ...snapshot(q), coinGecko:null, coinGeckoAfter:null, archiveReview:true, archiveNews,
  }), signal);
  assert.equal(await collect([topic(1,end-1,end+bar), topic(2,end+1), topic(3,end+day+1)]), undefined);
  const result = await collect([topic(1,end-1), topic(2,end+bar), topic(3,end+2*bar)]);
  assert.deepEqual([result.priorNews,result.laterNews,result.covered], [1,1,1]);
  assert.doesNotMatch(JSON.stringify(result), /https:|Solana|staking/);
});

test('worker lookup points and server counts are different contracts, including fixed duration labels', () => {
  assert.ok(validTrendPoints(points, stats));
  assert.ok(!validTrendPoints(points.toReversed(), stats));
  assert.ok(!validTrendPoints([{...points[0], wallet:'secret'}, ...points.slice(1)], stats));
  assert.ok(!validTrendInput({...trendInput, points}));
  assert.ok(validTrendOutput(trendInput, {...trendOutput, summary:'7 of 8 fills were within 5 minutes of the previous one.'}));
  assert.ok(validTrendOutput({...trendInput, locale:'ja'}, {...trendJapanese, summary:'8件中7件は5分以内の取引でした。'}));
  for (const summary of ['There were 5 fills.', 'There were 54 fills.', 'The move was 8%.', 'Trades were within 8 minutes.'])
    assert.ok(!validTrendOutput(trendInput, {...trendOutput, summary}));
});
