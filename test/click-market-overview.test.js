import assert from 'node:assert/strict';
import test from 'node:test';
import { createMarketOverview } from '../extension/click-market-overview.js';
const bar = 300_000;
const end = Date.UTC(2026, 10, 20, 12);

test('a preview belongs to one tab, document and market and sends its displayed numbers once', async () => {
  let now = end + 30_000, allowed = true;
  const requests = [];
  const service = createMarketOverview({
    permitted: async () => allowed,
    clock: () => now,
    ticker: async () => null,
    fetcher: async (url, options) => {
      if (url.startsWith('http://127.0.0.1:8787/')) {
        requests.push(JSON.parse(options.body));
        return Response.json({ text: 'Public spot observation', evidence: ['spotReturnPct'] });
      }
      if (url.includes('api.geckoterminal.com/')) {
        const rows = Array.from({length: 13}, (_, i) => [(end - (i + 1) * bar) / 1000, 90, 105, 89, 100, 20]);
        return Response.json({ data: { attributes: { ohlcv_list: rows } } });
      }
      return new Response('', {status: 429});
    },
  });
  const read = () => service.read(1, 'document', 'bulk', 'SOL');
  const submit = token => service.comment(1, 'document', 'bulk', 'SOL', token);
  const { market, overview } = await read();
  assert.equal(market, null);
  assert.equal(overview.spot.close, 100);
  assert.equal(overview.perpStatus, 'limited');
  assert.equal(requests.length, 0);
  for (const [tab, doc, venue, symbol] of [[2,'document','bulk','SOL'],[1,'old','bulk','SOL'],
    [1,'document','bulk','ETH'],[1,'document','phoenix','SOL']])
    assert.equal((await service.comment(tab, doc, venue, symbol, overview.token)).status, 'expired');
  allowed = false;
  assert.equal((await submit(overview.token)).status, 'disabled');
  allowed = true;
  const replacement = await read();
  assert.equal((await submit(overview.token)).status, 'expired');
  assert.equal((await submit(replacement.overview.token)).ok, true);
  assert.equal((await submit(replacement.overview.token)).status, 'expired');
  assert.deepEqual(requests, [overview.input]);
  const latest = await read();
  now = end + bar;
  assert.equal((await submit(latest.overview.token)).status, 'expired');
});
