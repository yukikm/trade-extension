import test from 'node:test';
import assert from 'node:assert/strict';
import { loadMarket } from '../extension/market.js';
import { parseArchive } from '../extension/archive.js';

// API-shaped responses through the production exporter; never pass them off as real market data.
const from = Date.UTC(2026, 11, 4);
const until = Date.UTC(2026, 11, 7);
const step = 300_000;
async function snapshot() {
  return loadMarket('bulk', {
    endTime: until,
    now: until + 1000,
    fetcher: async (href) => {
      const bar = [from, 100, 102, 99, 101, 2500];
      return Response.json(
        href.includes('geckoterminal')
          ? { data: { attributes: { ohlcv_list: [[from / 1000, ...bar.slice(1)]] } } }
          : [bar]
      );
    },
  });
}

test('validates saved public API format, strips raw attributes, retains the knowledge limit', async () => {
  const sample = await snapshot();
  sample.knownThrough = from + step;
  sample.perp[0].url = 'https://example.org/';
  const result = parseArchive(JSON.stringify(sample));
  assert.equal(result.mode, 'archive');
  assert.equal(result.knownThrough, from + step);
  assert.equal(result.missingSpot, 863);
  assert.equal(result.spot[0].availableAt, from + step);
  assert.ok(!('spotUrl' in result) && !('perpUrl' in result) && !('url' in result.perp[0]));
  delete sample.knownThrough;
  assert.equal(parseArchive(sample).knownThrough, sample.fetchedAt);
});

test('rejects altered labels, duplicate URL parameters and wrong market, mode, interval or time', async () => {
  const sample = await snapshot();
  for (const override of [
    { mode: 'demo' },
    { exchange: 'pacifica' },
    { intervalMs: 60000 },
    { symbol: 'BTC' },
    { from: from + step },
    { spotSource: 'Synthetic' },
    { spotUrl: sample.spotUrl + '&currency=usd' },
    { perpUrl: sample.perpUrl.replace('mainnet-api1.bulk.trade', 'example.org') },
    { spotUrl: sample.spotUrl.replace('currency=usd', 'currency=btc') },
    { knownThrough: from },
    { fetchedAt: until + 9999 },
    { availabilityBasis: 'synthetic' },
    { missingSpot: 0 },
  ])
    assert.throws(() => parseArchive({ ...sample, ...override }));
});

test('rejects malformed prices, volume, gaps in association, duplicate bars and synthetic bars', async () => {
  const sample = await snapshot();
  for (const override of [
    { low: 105 },
    { close: '101' },
    { high: null },
    { open: -1 },
    { volume: -1 },
    { time: from + 1 },
    { availabilityBasis: 'synthetic' },
    { availableAt: from + step - 1 },
  ]) {
    assert.throws(() => parseArchive({ ...sample, spot: [{ ...sample.spot[0], ...override }] }));
  }
  assert.throws(() => parseArchive({ ...sample, spot: [sample.spot[0], sample.spot[0]] }));
  assert.throws(() =>
    parseArchive({
      ...sample,
      perp: [{ ...sample.perp[0], time: from + step, availableAt: from + 2 * step }],
    })
  );
  assert.throws(() => parseArchive('{'));
});
