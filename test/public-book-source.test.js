// Replay original public responses offline. Fetch completion and venue clock
// are distinct, just as they are during a recording on the dashboard.
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { loadVenueMetrics } from '../extension/venue-metrics.js';
import { phoenixBookFrame } from '../extension/phoenix-book.js';
import { bookInterval as bar, captureBook, mergeCapture, readClosedMarks, recordedEvidence,
  encodeRecordedBooks, restoreRecordedBooks } from '../extension/public-book-archive.js';
import { executionEstimate } from '../extension/execution-estimate.js';

const sourceFile = new URL('./fixtures/public-books-sol.json', import.meta.url);

test('captured SOL books and holding marks replay across restart, with the original currency and known gaps', async t => {
  const archive = JSON.parse(await readFile(sourceFile, 'utf8'));
  let clock = archive.asOf;
  t.mock.method(Date, 'now', () => clock);
  const { firstBoundary: first, asOf } = archive;
  assert.ok(asOf >= first + 3 * bar);
  const draft = { side: 'long', notional: 100, compareNotional: 200, feeBps: 0, carryBpsPerHour: 0 };
  for (const venue of ['bulk', 'pacifica', 'phoenix']) {
    const rows = new Map(), source = archive.venues[venue];
    function save(row) {
      rows.set(row.time, mergeCapture(rows.get(row.time), row));
    }
    for (const book of source.books) {
      assert.ok(book.startedAt <= book.fetchedAt && book.fetchedAt <= asOf);
      clock = book.fetchedAt;
      let depth;
      if (book.url.startsWith('wss:')) {
        assert.equal(book.request.subscription.channel, 'l2Book');
        assert.equal(book.request.subscription.coin, 'SOL');
        depth = phoenixBookFrame(book.body, 'SOL', book.fetchedAt);
      } else {
        [depth] = await loadVenueMetrics(venue, { symbol: 'SOL', fetcher: async url =>
          url === book.url ? new Response(book.body, { status: book.status }) : new Response('', { status: 503 }) });
      }
      assert.equal(depth.source, book.url);
      assert.ok(depth.levels?.every(side => side.length > 0));
      const row = captureBook(venue, 'SOL', book.startedAt, [depth]);
      assert.equal(row.book?.fetchedAt, book.fetchedAt);
      save(row);
      save(row);
    }
    for (const point of source.points ?? []) {
      clock = point.fetchedAt;
      const [, ticker] = await loadVenueMetrics(venue, { symbol: 'SOL', fetcher: async url =>
        url === point.url ? new Response(point.body) : new Response('', { status: 503 }) });
      const row = captureBook(venue, 'SOL', point.startedAt, [null, ticker]);
      const rawNs = /"timestamp"\s*:\s*(\d+)/.exec(point.body)?.[1];
      assert.equal(row.markPoint.observedAtNs, rawNs);
      save(row);
    }
    for (const page of source.markHistory ?? []) {
      assert.ok(first + 2 * bar <= page.startedAt && page.startedAt <= page.fetchedAt && page.fetchedAt <= asOf);
      clock = page.fetchedAt;
      const updates = await readClosedMarks('SOL', first, first + 2 * bar, { venue, fetcher: async url => {
        assert.equal(url, page.url);
        return new Response(page.body, { status: page.status });
      } });
      assert.equal(updates.length, 2);
      for (const row of updates) save(row);
    }
    const captures = [...rows.values()];
    assert.equal(captures.length, 3);
    const evidence = recordedEvidence(venue, 'SOL', captures, asOf);
    const restored = restoreRecordedBooks(encodeRecordedBooks(venue, 'SOL', asOf, captures), venue, 'SOL', asOf);
    assert.deepEqual(restored, evidence);
    const coverage = captures.filter(row => row.book?.bids && !row.bookGap).length;
    assert.equal(coverage, source.expected.books);
    assert.equal(captures.filter(row => row.mark && !row.markConflict).length, source.expected.marks);
    // Include a known missing entry and the two contiguous recorded holding windows.
    const cases = [-1, 0, 1].map(index => ({time: first + (index - 1) * bar,
      entryTime: first + index * bar, exitTime: first + (index + 1) * bar}));
    const calculate = (data, entries = cases) => executionEstimate({ cases: entries, signals: entries.length,
      missingSpot: 0, period: { holdoutStart: first + 3 * bar } }, draft, data, { venue, symbol: 'SOL', asOf, mode: 'live' });
    const result = calculate(evidence);
    assert.equal(result.quote, venue === 'bulk' ? 'USD' : 'USDC');
    assert.equal(result.count, source.expected.matched);
    assert.equal(result.missing, 3 - source.expected.matched);
    assert.deepEqual(result.estimates.map(row => row.mean), source.expected.mean);
    assert.equal(calculate(evidence, cases.slice(0,1)).count, 0);
    assert.deepEqual(calculate(restored), result);
  }
});
