import test from 'node:test';
import assert from 'node:assert/strict';
import { loadVenueMetrics } from '../extension/venue-metrics.js';
test('unverified books do not hide independent native SOL rate observations', async () => {
  const now = Date.now();
  const rows = await loadVenueMetrics('pacifica', {
    fetcher: async (href, opts) => {
      assert.equal(opts.credentials, 'omit');
      if (href.includes('book?'))
        return Response.json({
          success: true,
          data: { s: 'SOL', l: [[{ p: '80', a: '1' }], [{ p: '79', a: '2' }]], t: now },
        });
      return Response.json({
        success: true,
        data: [{ symbol: 'SOL', timestamp: now, mark: '80', funding: '-0.00002', next_funding: '0.0001' }],
      });
    },
  });
  assert.match(rows[0].error, /順序/);
  assert.equal(rows[1].observedAt, now);
  assert.ok(rows[1].lines.some((text) => text.includes('-0.002%')));
});
test('GMTrade fee schedule is sourced independently from a live oracle observation', async () => {
  const rows = await loadVenueMetrics('gmtrade', { fetcher: async () => Response.json({}, { status: 503 }) });
  assert.match(rows[0].lines[0], /503/);
  assert.match(rows[1].source, /docs\.gmtrade\.xyz/);
  assert.equal(rows[1].fetchedAt, undefined);
});
