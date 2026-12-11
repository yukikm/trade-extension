import assert from 'node:assert/strict';
import test from 'node:test';
import { decimal } from '../extension/decimal.js';
import { captureBook, mergeCapture, readClosedMarks, recordedEvidence } from '../extension/public-book-archive.js';
import { executionEstimate } from '../extension/execution-estimate.js';
import { phoenixBookFrame } from '../extension/phoenix-book.js';
import { loadVenueMetrics } from '../extension/venue-metrics.js';

const bar = 300_000, at = Date.UTC(2026, 0, 4, 12);
const levels = [[[decimal('99'), decimal('8')]], [[decimal('101'), decimal('9')]]];
const book = (venue, time, patch) => captureBook(venue, 'SOL', time - 4000, [
  { levels, observedAt: time - 4000, fetchedAt: time - 1000, source: 'book',
    ...(venue === 'bulk' && { observedAtNs: String(BigInt(patch?.observedAt ?? time - 4000) * 1_000_000n) }), ...patch },
  { markPrice: '101.01', observedAt: time - 2000, fetchedAt: time, source: 'ticker' },
]);
const mark = (time, high = '102') => ({ venue: 'pacifica', symbol: 'SOL', time,
  mark: { low: '97', high, fetchedAt: time + bar + 40, source: '/kline/mark' } });

test('recording preserves each native book level, publication timestamps, and point marks', async () => {
  for (const venue of ['bulk', 'pacifica', 'phoenix']) {
    const when = Math.floor(Date.now() / bar) * bar;
    const fetcher = async url => {
      const bids = [{ px: '99.123456789012345678901', sz: '7' }], asks = [{ px: '101', sz: '9' }];
      if (url.includes('l2book')) return Response.json({ symbol: 'SOL-USD', updateType: 'snapshot', timestamp: when, levels: [bids, asks] });
      if (url.includes('ticker/')) return Response.json({ symbol: 'SOL-USD', timestamp: when * 1e6, markPrice: '101.01', fundingRate: '0', openInterest: '300' });
      if (url.includes('book?')) return Response.json({ success: true, data: { s: 'SOL', t: when, l: [[{p:bids[0].px,a:'7'}],[{p:'101',a:'9'}]] } });
      if (url.includes('info/prices')) return Response.json({success:true,data:[{symbol:'SOL',timestamp:when,mark:'101.01',funding:'0',next_funding:'0'}]});
      if (url.includes('orderbook')) return Response.json({symbol:'SOL',slot:20,bids:[[bids[0].px,'7']],asks:[['101','9']]});
      return Response.json({symbol:'SOL',rates:[{timestamp:when/1000,fundingRatePercentage:0}]});
    };
    const response = await loadVenueMetrics(venue, { symbol: 'SOL', fetcher });
    const r = captureBook(venue, 'SOL', when, response);
    assert.equal(r.book.bids[0][0], decimal('99.123456789012345678901'));
    assert.match(r.book.source, /^https:/);
    if (venue === 'phoenix') { assert.equal(r.bookGap,'clock'); assert.equal(r.book.slot,20); }
    else { assert.equal(r.markPoint.value,'101.01'); assert.equal(r.book.observedAt,when); }
    assert.equal(r.mark, undefined);
  }
});

test('late, old, locked and contradicted books stay unavailable; duplicate snapshots never add depth', () => {
  const initial = book('bulk', at);
  const evidence = r => recordedEvidence('bulk','SOL',[r],at+bar).rows.get(at);
  assert.deepEqual(evidence(mergeCapture(initial, initial)).bids, levels[0]);
  for (const p of [{fetchedAt:at+1}, {observedAt:at-5001}, {observedAt:at+1}])
    assert.equal(evidence(book('bulk',at,p)).bids, undefined);
  assert.equal(book('bulk',at,{levels:[levels[1],levels[1]]}).bookGap,'crossed');
  const different = book('bulk',at,{levels:[[[decimal('98'),decimal('2')]],levels[1]]});
  const conflicting = mergeCapture(initial, different);
  assert.equal(evidence(mergeCapture(conflicting, initial)).bids, undefined);
  assert.deepEqual(evidence(mergeCapture(conflicting, book('bulk',at,{observedAt:at-1200}))).bids,levels[0]);
  assert.equal(evidence(initial).markLow, undefined);
});

test('later locked, crossed or malformed exchange snapshots disqualify earlier valid books in either arrival order', async () => {
  const evidence = (venue, row) => recordedEvidence(venue, 'SOL', [row], at + bar).rows.get(at);
  for (const venue of ['bulk', 'pacifica']) {
    const prior = book(venue, at), nativeTime = at - 1000;
    for (const [size, ask, gap] of [['8', '99', 'crossed'], ['8', '98', 'crossed'], ['0', '101', 'invalid']]) {
      const fetcher = async url => {
        if (url.includes('l2book')) return Response.json({ symbol: 'SOL-USD', updateType: 'snapshot', timestamp: nativeTime,
          levels: [[{ px: '99', sz: size }], [{ px: ask, sz: '8' }]] });
        if (url.includes('book?')) return Response.json({ success: true, data: { s: 'SOL', t: nativeTime,
          l: [[{ p: '99', a: size }], [{ p: ask, a: '8' }]] } });
        return new Response('', { status: 503 });
      };
      const [depth] = await loadVenueMetrics(venue, { symbol: 'SOL', fetcher });
      assert.equal(depth.errorCode, gap);
      assert.equal(depth.observedAt, nativeTime);
      assert.ok(Number.isSafeInteger(depth.fetchedAt));
      const rejected = captureBook(venue, 'SOL', nativeTime, [{ ...depth, fetchedAt: nativeTime + 50 }]);
      const recovered = book(venue, at, { observedAt: nativeTime + 200, fetchedAt: at - 100 });
      for (const [first, second] of [[prior, rejected], [rejected, prior]]) {
        const merged = mergeCapture(first, second);
        assert.equal(merged.book.observedAt, nativeTime);
        assert.equal(merged.bookGap, gap);
        assert.equal(evidence(venue, merged).bids, undefined);
        assert.deepEqual(evidence(venue, mergeCapture(merged, recovered)).bids, levels[0]);
        assert.deepEqual(evidence(venue, mergeCapture(recovered, merged)).bids, levels[0]);
      }
      const tied = book(venue, at, { observedAt: nativeTime });
      assert.equal(evidence(venue, mergeCapture(rejected, tied)).bids, undefined);
      assert.equal(evidence(venue, mergeCapture(tied, rejected)).bids, undefined);
    }
  }
});

test('native BULK nanoseconds preserve the cutoff and the ordering of updates in a single millisecond', async t => {
  const ms = 1_000_000n, boundary = BigInt(at) * ms;
  t.mock.method(Date, 'now', () => at);
  const observe = async (timestamp, bid = '99') => {
    const raw = `{"symbol":"SOL-USD","updateType":"snapshot","timestamp":${timestamp},` +
      `"levels":[[{"px":"${bid}","sz":"8"}],[{"px":"101","sz":"8"}]]}`;
    const metrics = await loadVenueMetrics('bulk', { fetcher: url => url.includes('l2book')
      ? new Response(raw) : new Response('', { status: 503 }) });
    return captureBook('bulk', 'SOL', at, metrics);
  };
  const bid = row => recordedEvidence('bulk','SOL',[row],at).rows.get(at).bids?.[0][0];
  const early = await observe(boundary - 900_000n), late = await observe(boundary - 100_000n, '98');
  assert.equal(early.book.observedAt, late.book.observedAt);
  assert.equal(early.book.observedAtNs, String(boundary - 900_000n));
  assert.equal(late.book.observedAtNs, String(boundary - 100_000n));
  assert.equal(bid(mergeCapture(early, late)), decimal('98'));
  assert.equal(bid(mergeCapture(late, early)), decimal('98'));
  const after = await observe(boundary + 900_000n, '97');
  assert.equal(bid(after), undefined);
  assert.equal(bid(mergeCapture(early, after)), decimal('99'));
  assert.equal(bid(mergeCapture(after, late)), decimal('98'));
  assert.equal(bid(await observe(boundary)), decimal('99'));
  assert.equal(bid(await observe(boundary - 5000n*ms)), decimal('99'));
  assert.equal(bid(await observe(boundary - 5000n*ms - 1n)), undefined);
  const conflict = await observe(boundary - 100_000n, '96');
  assert.equal(bid(mergeCapture(late, conflict)), undefined);

  // Old native millisecond responses remain usable. Already persisted BULK
  // records lacking the input digits could have been truncated nanoseconds.
  const millis = await observe(at);
  assert.equal(bid(millis), decimal('99'));
  const withoutPrecision = row => {
    const legacy = structuredClone(row);
    delete legacy.book.observedAtNs;
    return legacy;
  };
  assert.equal(bid(withoutPrecision(millis)), undefined);
  const legacy = withoutPrecision(early);
  assert.equal(bid(legacy), decimal('99'));
  for (const merged of [mergeCapture(late,legacy), mergeCapture(legacy,late)]) {
    assert.equal(merged.bookGap, 'conflict');
    assert.equal(bid(mergeCapture(merged, await observe(boundary - 1n))), undefined);
    assert.equal(bid(mergeCapture(merged, millis)), decimal('99'));
  }
});

test('only the correct closed mark series and period qualifies; conflicting revisions are withheld', async () => {
  const candle = {s:'SOL',i:'5m',t:at,T:at+bar,o:'99',l:'97',h:'102',c:'100',v:'0.000'};
  const other = { ...candle, t: at + bar, T: at + 2*bar };
  const rows = [candle, {...candle, v:'2'}, {...other,i:'1m'}, {...other,s:'ETH'}, {...other, v:'-2'},
    {...other, T:at+2*bar+1}, {...other,h:'98'}, {...other,t:at+2*bar,T:at+3*bar}];
  const results = await readClosedMarks('SOL',at,at+2*bar,{ fetcher: async (url, init) => {
    const u = new URL(url);
    assert.equal(u.pathname,'/api/v1/kline/mark');
    assert.equal(u.searchParams.get('end_time'),String(at+2*bar-1));
    assert.equal(init.credentials,'omit');
    return Response.json({success:true,data:rows});
  } });
  assert.equal(results.length,1);
  assert.equal(results[0].mark.high,'102');
  const revised = mergeCapture(results[0], mark(at,'103'));
  assert.equal(revised.markConflict,true);
  assert.equal(recordedEvidence('pacifica','SOL',[revised],at+bar).rows.get(at).markLow,undefined);
  assert.equal(recordedEvidence('pacifica','SOL',results,at+bar-1).rows.get(at).markLow,undefined);
  await assert.rejects(readClosedMarks('SOL',at,at+2*bar,{ fetcher: async () => new Response('',{status:429}) }),/429/);
});

test('replay requires books at entry and exit and verified marks throughout the hold; no carry across gaps', () => {
  const records = [mergeCapture(book('pacifica',at),mark(at)),mark(at+bar),book('pacifica',at+2*bar)];
  const sim = { cases:[{time:at-bar,entryTime:at,exitTime:at+2*bar}],signals:1,missingSpot:0,period:{holdoutStart:at+3*bar} };
  const run = entries => executionEstimate(sim,{side:'long',notional:100,compareNotional:200,feeBps:0,carryBpsPerHour:0},
    recordedEvidence('pacifica','SOL',entries,at+3*bar),{venue:'pacifica',symbol:'SOL',asOf:at+3*bar,mode:'live'});
  assert.equal(run(records).count,1);
  assert.equal(run(records).quote,'USDC');
  for (let i=0; i<3; i++) {
    const result=run(records.filter((_,index)=>index!==i));
    assert.equal(result.missing,1);
    assert.equal(result.count,0);
  }
  assert.equal(run([book('pacifica',at),...records.slice(1)]).missing,1);
  assert.equal(run([records[0],records[1],book('phoenix',at+2*bar)]).missing,1);
});

test('Phoenix L2 source seconds and native slot order survive duplicate or reordered capture', () => {
  const make = (slot, slotIndex, bid, patch = {}) => {
    const frame = { channel: 'l2Book', coin: 'SOL', timestamp: (at - 1000) / 1000, slot, slotIndex,
      bids: [[bid, '42']], asks: [['101', '13']], ...patch };
    const row = phoenixBookFrame(JSON.stringify(frame), 'SOL', at - 100);
    return row && captureBook('phoenix', 'SOL', at - 1500, [row]);
  };
  const early = make(42, 3, '99'), late = make(42, 4, '100');
  for (const ordered of [[early, late], [late, early]]) {
    const row = mergeCapture(...ordered);
    assert.equal(row.book.bids[0][0], decimal('100'));
    assert.equal(row.bookGap, undefined);
    assert.deepEqual(mergeCapture(row, row).book, row.book);
  }
  assert.equal(mergeCapture(early, make(42, 3, '98')).bookGap, 'conflict');
  for (const unknown of [make(42, undefined, '99'), make(42, undefined, '98')]) {
    for (const pair of [[unknown, early], [early, unknown]]) {
      const merged = mergeCapture(...pair);
      assert.equal(merged.book.slotIndex, undefined);
      assert.equal(mergeCapture(merged, late).bookGap, 'conflict');
      assert.equal(mergeCapture(merged, make(43, 0, '100')).bookGap, undefined);
    }
  }
  // The unindexed observation can arrive before or after two differently
  // priced indexed updates, including when it matches the highest index.
  const unindexedLatestPrice = make(42, undefined, '100');
  for (const [a,b,c] of [[early,late,unindexedLatestPrice], [late,early,unindexedLatestPrice],
    [unindexedLatestPrice,early,late], [late,unindexedLatestPrice,early],
    [early,unindexedLatestPrice,late], [unindexedLatestPrice,late,early]]) {
    assert.equal(mergeCapture(mergeCapture(a,b),c).bookGap, 'conflict');
  }
  const nextSecond = make(45, 0, '100');
  for (const earlier of [make(46, 0, '99', { timestamp: at / 1000 - 2 }),
    make(45, 0, '98', { timestamp: at / 1000 - 2 })]) {
    for (const pair of [[earlier, nextSecond], [nextSecond, earlier]]) {
      const conflict = mergeCapture(...pair);
      assert.equal(conflict.bookGap, 'conflict');
      assert.equal(mergeCapture(conflict, make(46, 4, '100')).bookGap, 'conflict');
    }
    const firstSeen = mergeCapture(nextSecond, make(47, 0, '100'));
    assert.equal(mergeCapture(firstSeen, earlier).bookGap, 'conflict');
  }
  assert.equal(make(45, 0, '99', { timestamp: at / 1000 }).bookGap, 'stale');
  assert.equal(make(45, 0, '99', { timestamp: at / 1000 - 6 }).bookGap, 'stale');
  assert.equal(make(45, 0, '99', { timestamp: at / 1000 - 5 }).bookGap, undefined);
  assert.equal(make(42, 0, '99', { coin: 'BTC' }), null);
  assert.equal(make(42, 0, '99', { bypassExecutionBand: true }), null);
});

test('Phoenix accepts only the native final mark OHLC for the requested period', async () => {
  const first = { time: at, isFinal: true, markOpen: 99, markLow: 97, markHigh: 101, markClose: 100,
    open: 150, low: 145, high: 158, close: 155 };
  const read = (bars, patch = {}) => readClosedMarks('SOL', at, at + bar, { venue: 'phoenix',
    fetcher: async url => {
      const parsed = new URL(url);
      assert.equal(parsed.pathname, '/v1/candles_v2/SOL');
      assert.equal(parsed.searchParams.get('to'), String(at + bar));
      assert.equal(parsed.searchParams.get('includePartial'), 'false');
      return Response.json({ symbol:'SOL', timeframe:'5m', from: at, to: at + bar,
        page: { hasMore: false }, bars, ...patch });
    } });
  assert.equal((await read([first]))[0].mark.low, '97');
  assert.equal((await read([{ ...first, markLow: null }, { ...first, externalSource: 'another exchange' },
    { ...first, isFinal: false }, { ...first, markHigh: 98 }])).length, 0);
  await assert.rejects(read([first], { symbol: 'BTC' }), /Invalid mark/);
  await assert.rejects(read([first], { page: { hasMore: true } }), /Invalid mark/);
});
