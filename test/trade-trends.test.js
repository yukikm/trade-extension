import test from 'node:test';
import assert from 'node:assert/strict';
import '../extension/history-market.js';
import '../extension/trade-trends.js';

const { summarize, validStats, recentActivity } = globalThis.PerpAtlasTradeTrends;
const now = Date.UTC(2025, 8, 1);
const auto = { source:'auto', symbol:'SOL', now };
const close = { time:now, kind:'close', side:'long', pnl:219.85 };
const group = (count, wins = 0, losses = 0, flat = 0) => ({ count, wins, losses, flat });

test('recent losses include reductions and take priority over pace until they expire', () => {
  const loss = { ...close, pnl:-1 };
  const rows = [
    loss, { ...close, time:now-60_000 }, { ...loss, kind:'decrease', time:now-120_000 },
    { ...close, kind:'open', time:now-180_000 }, { ...close, kind:'increase', time:now-240_000 },
    { ...loss, time:now-30*60_000 },
  ];
  assert.deepEqual(recentActivity(rows, auto), { kind:'losses', count:3, minutes:30, latest:now, expires:now+1 });
  const pace = { kind:'pace', count:5, minutes:5, latest:now, expires:now+60_001 };
  assert.deepEqual(recentActivity(rows, { ...auto, now:now+1 }), pace);
  assert.deepEqual(recentActivity(rows, { ...auto, now:now+60_000 }), pace);
  assert.equal(recentActivity(rows, { ...auto, now:now+60_001 }), null);
});

test('recent screen losses require explicit realized P&L on reductions or closes', () => {
  const screen = { ...auto, source:'screen' };
  const row = { kind:'history', symbol:'SOL', action:'close', pnlKind:'realized', pnl:-1, time:now };
  const rows = [{ ...row, action:'reduce', time:now-600_000 }, { ...row, time:now-900_000 }];
  for (const change of [{pnlKind:'unknown'}, {pnlKind:'unrealized'}, {pnl:0}, {pnl:null}, {pnl:NaN},
    {action:'open'}, {action:'add'}, {action:null}, {time:now+1}, {time:null, bulkClock:{times:[now]}},
    {unfilled:true}, {kind:'funding'}, {activity:'funding'}, {symbol:'BTC'}])
    assert.equal(recentActivity([...rows, {...row, ...change}], screen), null);
  assert.deepEqual(recentActivity([row, ...rows], screen),
    { kind:'losses', count:3, minutes:30, latest:now, expires:now+900_001 });
});

test('recent activity requires distinct times but reports the eligible fill count', () => {
  const rows = Array.from({length:4}, (_,i) => ({ ...close, time:now-i*60_000 }));
  assert.equal(recentActivity([...rows, close, close], auto), null);
  assert.deepEqual(recentActivity([...rows, close, { ...close, time:now-300_000 }], auto),
    { kind:'pace', count:6, minutes:5, latest:now, expires:now+1 });
  const loss = { ...close, pnl:-1 };
  const losses = [loss, loss, { ...loss, time:now-60_000 }];
  assert.equal(recentActivity([...losses, { ...close, time:now-120_000 }], auto), null);
  assert.deepEqual(recentActivity([...losses, { ...loss, time:now-120_000 }], auto),
    { kind:'losses', count:4, minutes:30, latest:now, expires:now+1_680_001 });
});

test('automatic notices require a single selected market and an active preview source', () => {
  const rows = Array.from({length:5}, (_,i) => ({ ...close, time:now-i*60_000, symbol:'SOL' }));
  for (const change of [{source:'import'}, {source:'unknown'}, {symbol:null}, {symbol:'BTC'},
    {symbol:'SOL-USD'}, {now:NaN}]) assert.equal(recentActivity(rows, {...auto, ...change}), null);
  assert.equal(recentActivity([...rows.slice(1), {...close, symbol:'BTC'}], auto), null);
  assert.equal(recentActivity(null, auto), null);
  assert.equal(recentActivity([], auto), null);
});

test('recent sample filters before limiting, honors scope and preserves same-time fills', () => {
  const bad = [{ ...close, time:now+1 }, { ...close, time:null }, { ...close, unfilled:true },
    { ...close, kind:'funding' }, { ...close, symbol:'BTC' }, { ...close, symbol:'SOL-USD' }];
  assert.equal(summarize(bad, auto), null);
  assert.equal(summarize([close], { source:'auto', now }), null);
  const rows = Array.from({ length:50 }, (_, i) => ({ ...close, time:now - (50-i)*60_000, pnl:-2 }));
  const { points, stats } = summarize([...bad, ...rows, close, {...close, side:'short'}], auto);
  assert.equal(validStats(stats), true);
  assert.deepEqual(stats.total, group(50,2,48));
  assert.deepEqual(stats.newer, group(25,2,23));
  assert.deepEqual(stats.older, group(25,0,25));
  assert.equal(points.length, 50);
  assert.equal(points.at(-1).time, now-48*60_000);
  assert.deepEqual(points.slice(0,2).map(p => p.side), ['long','short']);
  assert.equal(stats.within5m.count, 48);
});

test('partial reductions are gross observations, opening P&L and unknowns are excluded', () => {
  const { stats, points } = summarize([close, { ...close, time:now-300_000, kind:'decrease', pnl:-3.35 },
    { ...close, time:now-600_001, kind:'increase', pnl:0 }, { ...close, time:now-900_001, kind:'open', side:'short' },
    { ...close, time:now-1_000_000, pnl:0, side:null }, { ...close, time:now-2_000_000, pnl:null }], auto);
  assert.deepEqual(points.map(p => p.action), ['close','reduce','add','open','close','close']);
  assert.equal(stats.basis, 'gross');
  assert.deepEqual(stats.total, group(6,1,1,1));
  assert.deepEqual(stats.long, group(4,1,1));
  assert.deepEqual(stats.reduce, group(1,0,1));
  assert.deepEqual(stats.sameSide, group(2,1,1));
  assert.deepEqual(stats.within5m, group(3,1));
  assert.equal(validStats(stats), true);
});

test('ambiguous on-screen P&L, unresolved BULK times and private fields stay out', () => {
  const row = { kind:'history', symbol:'SOL', action:'open', side:'long', quantity:12345,
    id:'private', account:'wallet', bulkClock:{times:[now, now-3_600_000]}, pnl:-99999, time:null };
  const opts = { source:'screen', now };
  assert.equal(summarize([row], opts), null);
  const { stats, points } = summarize([{ ...row, time:now }, { ...row, time:now-1, symbol:'BTC', action:'close' }], opts);
  assert.deepEqual(points[0], {time:now,asset:'SOL',action:'open',side:'long'});
  assert.equal(stats.basis, 'none');
  assert.deepEqual(stats.total, group(2));
  assert.deepEqual(stats.sameSide, group(0));
  assert.deepEqual(stats.within5m, group(0));
  assert.equal(validStats(stats), true);
  assert.doesNotMatch(JSON.stringify(stats), /private|wallet|12345|99999|SOL|BTC|\d{13}/);
});

test('only explicit realized exit amounts on screen contribute to outcome counts', () => {
  const opts = { source:'screen', symbol:'SOL', now };
  const row = { kind:'history', side:'short', action:'close', pnlKind:'realized', pnl:1234.56 };
  const rows = [
    row, { ...row, action:'reduce', pnl:-1234.56 }, { ...row, action:null, exit:120, pnl:0 },
    { ...row, action:'add', pnl:-1 }, { ...row, action:'open', pnl:0 },
    { ...row, pnlKind:'unrealized' }, { ...row, pnlKind:'unknown' }, { ...row, pnl:null },
    { ...row, action:null }, { ...row, pnl:NaN },
  ].map((r, index) => ({ ...r, time:now - index * 60_000 }));
  const { stats, points } = summarize(rows, opts);
  assert.equal(validStats(stats), true);
  assert.equal(stats.basis, 'realized');
  assert.deepEqual(stats.total, group(10,1,1,1));
  assert.deepEqual(stats.short, stats.total);
  assert.deepEqual(stats.close, group(6,1,0,1));
  assert.deepEqual(stats.reduce, group(1,0,1));
  assert.deepEqual(stats.open, group(1));
  assert.deepEqual(stats.add, group(1));
  assert.deepEqual(stats.newer, group(5,1,1,1));
  assert.doesNotMatch(JSON.stringify({stats, points}), /1234\.56|pnl/i);
  for (const basis of ['gross','tradeNet','net','none']) assert.equal(validStats({...stats, basis}), false);
  assert.equal(validStats({...stats, source:'auto'}), false);
  const missing = summarize(rows.slice(3), opts).stats;
  assert.equal(validStats(missing), true);
  assert.equal(missing.basis, 'none');
  assert.equal(validStats({...missing, basis:'realized'}), false);
});

test('imported closes respect fractional cutoff, holding buckets and exact settled outcomes', () => {
  const row = { venue:'bulk', symbol:'SOL-USD', closedAt:now, side:'short', netExact:'-0.00000000000000000001' };
  const { stats, points } = summarize([{ ...row, openedAt:now-900_000 }, { ...row, closedAt:null },
    { ...row, closedAfterMs:true }, { ...row, symbol:'SOL/EUR' },
    { ...row, closedAt:now-1, openedAt:now-900_000, netExact:null, net:42 },
    { ...row, closedAt:now-2, openedAt:now-3_600_002, netExact:'0' }], {source:'import', now});
  assert.equal(validStats(stats), true);
  assert.equal(stats.basis, 'net');
  assert.deepEqual(stats.total, group(3,0,1,1));
  assert.deepEqual(stats.newer, group(2,0,1));
  assert.deepEqual(stats.older, group(1,0,0,1));
  assert.deepEqual(stats.under15m, group(1));
  assert.deepEqual(stats.from15mTo1h, group(1,0,1));
  assert.deepEqual(stats.atLeast1h, group(1,0,0,1));
  assert.deepEqual(points[0], { time:now, asset:'SOL', side:'short', action:'close' });
});

test('GMTrade net and journal net never contribute to a shared outcome count', () => {
  const opts = { source:'import', symbol:'SOL', now };
  const trade = { closedAt:now, side:'long', tradeNetExact:'0.1', net:null };
  const { stats } = summarize([trade, { ...trade, tradeNetExact:null, gross:-1 }], opts);
  assert.equal(stats.basis, 'tradeNet');
  assert.deepEqual(stats.total, group(2,1));
  assert.equal(validStats(stats), true);
  const mixed = summarize([trade, { closedAt:now-1, net:2 }], opts);
  assert.equal(mixed.stats.basis, 'none');
  assert.deepEqual(mixed.stats.total, group(2));
});

test('model input rejects additional keys, unsupported bases and impossible count partitions', () => {
  const { stats } = summarize([close, { ...close, time:now-1 }], auto);
  for (const change of [
    { source:'screen' }, { basis:'net' }, { time:now }, { total:null }, { total:group(51) },
    { close:{...stats.close, quantity:1} }, { long:group(1.25) }, { older:group(0) },
    { within5m:group(2,2) }, { sameSide:group(1,0,1) }, { short:group(1,1) }, { close:group(2,1) },
    { under15m:group(1,1) }, { close:group(0), open:group(2,2) },
  ]) assert.equal(validStats({ ...stats, ...change }), false, JSON.stringify(change));
  assert.equal(validStats(null), false);
});
