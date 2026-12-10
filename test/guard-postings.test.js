import test from 'node:test';
import assert from 'node:assert/strict';
import { postingDayEvidence, receiptValuations } from '../extension/guard-postings.js';
import { evaluateRules } from '../extension/order-control.js';
import { createGuardService } from '../extension/guard-evidence.js';
import { dayBounds } from '../extension/daily-pnl.js';

const owner = '11111111111111111111111111111111';
const day = Date.UTC(2026, 11, 1), now = day + 10_000;
const receipt = (id, time, amount, options) => ({ sourceId: id, sourceType: 'fill', postedAt: time, usdAmount: amount, symbol: 'SOL', ...options });
const config = { account: owner, dailyLimit: '3', dailyBasis: 'posted-cashflows', timeZone: 'UTC' };
const rule = rows => evaluateRules({ ...config, now, ...postingDayEvidence(rows, day, now) })[0];

test('a source receipt is atomic, simultaneous markets need a shared order, and later gaps cannot erase a verified hit', () => {
  assert.equal(rule([receipt('1', day, '-4'), receipt('1', day, '3')]).status, 'inactive');
  const a = receipt('1', day + 1, '-4', { sourceOrder: 1 }), b = receipt('2', day + 1, '4', { sourceOrder: 2, symbol: 'ETH' });
  assert.equal(rule([a,b]).status, 'unknown');
  assert.equal(rule([{ ...a, accountSequence: 1 }, { ...b, accountSequence: 2 }]).status, 'active');
  assert.equal(rule([{ ...a, accountSequence: 2 }, { ...b, accountSequence: 1 }]).status, 'inactive');
  assert.equal(rule([{ ...a, subMs: '7' }, { ...b, subMs: '1' }]).status, 'inactive');
  assert.equal(rule([{ ...a, subMs: '1' }, { ...b, subMs: '10' }]).status, 'unknown');
  const undatedZero = receipt('aggregate', null, '0', { reason: 'posting_time_unknown' });
  assert.equal(rule([undatedZero]).status, 'unknown');
  assert.equal(rule([{ ...undatedZero, singleReceipt: true }]).status, 'inactive');
  const missing = receipt('missing', null, null, { reason: 'unverified_claim', intervalStart: day + 3 });
  assert.equal(rule([a, missing]).status, 'active');
  assert.equal(rule([a, { ...missing, intervalStart: day }]).status, 'unknown');
  assert.equal(rule([receipt('1', now, '-4', { subMs:'9' })]).status, 'inactive');
});

test('posting-day runs from local midnight to the next local midnight over both DST transitions', () => {
  for (const [date, hours] of [['2026-03-08T15:00Z',23], ['2026-11-01T15:00Z',25]]) {
    const clock = Date.parse(date), zone = 'America/New_York', [from, until] = dayBounds(clock, zone);
    assert.equal(until - from, hours * 3600000);
    const { cashflows, dailyComplete } = postingDayEvidence([
      receipt('prior', from - 1, '-3'), receipt('today', from, '-3'), receipt('recover', from + 1, '5'),
    ], from, clock);
    const [hit] = evaluateRules({ ...config, timeZone: zone, dailyComplete, cashflows, now:clock });
    assert.deepEqual([hit.status, hit.time, hit.until], ['active', from, until]);
  }
});

test('Pacifica normal guard pulls all paginated markets and books previous-day partial loss separately from today’s +8', async () => {
  const calls = [], rows = [
    [1, 'SOL', day - 10, 'open_long', '2', '100', '0'],
    [2, 'SOL', day - 1, 'close_long', '1', '97', '-3'],
    [3, 'SOL', day + 2, 'close_long', '1', '110', '10'],
    [4, 'BTC', day + 3, 'open_short', '1', '10', '0'],
    [5, 'BTC', day + 4, 'close_short', '1', '10', '0'],
  ].map(([history_id,symbol,created_at,side,amount,price,pnl]) => ({account:owner,history_id,symbol,created_at,side,amount,price,pnl,fee:'0'}));
  let broken = false;
  const read = async url => {
    const {pathname,searchParams} = new URL(url); calls.push(pathname + '/' + (searchParams.get('cursor') ?? ''));
    const page = data => Response.json({success:true,data,has_more:false,next_cursor:null});
    if (pathname.endsWith('/info')) return page(['SOL','BTC'].map(symbol => ({symbol,instrument_type:'perpetual'})));
    if (pathname.endsWith('/trades/history') && !searchParams.get('cursor'))
      return Response.json({success:true,data:rows.slice(2),has_more:true,next_cursor:'older'});
    if (pathname.endsWith('/trades/history')) return broken ? Response.json({success:true,data:[],has_more:true,next_cursor:'older'}) : page(rows.slice(0,2));
    if (pathname.endsWith('/funding/history')) return page([{ account:owner, symbol:'SOL', history_id:6, created_at:day + 1, side:'bid', amount:'1', payout:'-2' }]);
    return page([]);
  };
  const lookup = createGuardService({clock:() => now, fetcher:read});
  const result = await lookup('pacifica', config);
  assert.deepEqual([result.daily.net, result.daily.basis, result.rules[0].status], ['8','posted-cashflows','inactive']);
  assert.ok(result.daily.valuations.length);
  assert.ok(result.daily.valuations.every(v => v.currency === 'USDC' && v.kind === 'fixed' && v.min.rate === '1'));
  assert.equal(result.daily.valuations.find(r => r.component === 'funding').original,'-2');
  const tracked = await lookup('pacifica',{account:owner,timeZone:'UTC',dailyOnly:true});
  assert.deepEqual([tracked.daily.net,tracked.rules,tracked.daily.basis],['8',[],'posted-cashflows']);
  assert.ok(calls.some(path => path.endsWith('trades/history/older')));
  assert.equal((await lookup('pacifica', { ...config, dailyLimit:'2' })).rules[0].time, day + 1);
  broken = true;
  await assert.rejects(lookup('pacifica', { ...config, ruleRevision:'new-version' }));
});

test('basis and saved version fence cached evidence; a missing forward receipt cannot cancel an independent cooldown', async () => {
  const reads = [];
  const lookup = createGuardService({clock:() => now, readPosition:async () => '0', readHistory:async (...args) => {
    reads.push(args[7]);
    return { dailyComplete:true, cashflows:[{time: day + 1,amount:null}], closesComplete:false, closes:[{time: now - 1,pnl:'-5'}] };
  }});
  const settings = { ...config, lossThreshold:'4', cooldownMs:60000, ruleRevision:'v1' };
  const result = await lookup('phoenix', settings);
  assert.deepEqual(result.rules.map(r => r.status), ['unknown', 'active']);
  assert.equal(result.daily.status, 'unknown');
  await lookup('phoenix', { ...settings, dailyBasis:'closed-positions' });
  await lookup('phoenix', { ...settings, ruleRevision:'v2' });
  assert.deepEqual(reads, ['posted-cashflows','closed-positions','posted-cashflows']);
});

test('Pacifica verifies same-market simultaneous fills by exact history ID and never orders different markets by those IDs', async () => {
  const when = day + 1000;
  const open = {history_id:'9007199254740992',account:owner,symbol:'SOL',created_at:when,side:'open_long',amount:'1',price:'100',pnl:'0',fee:'4'};
  const close = {...open,history_id:'9007199254740993',side:'close_long',price:'110',pnl:'10',fee:'0'};
  async function evaluate(rows) {
    const fetcher = async url => {
      const {pathname} = new URL(url);
      const data = pathname.endsWith('/info') ? ['SOL','BTC'].map(symbol => ({symbol,instrument_type:'perpetual'})) :
        pathname.endsWith('/trades/history') ? rows : [];
      return Response.json({success:true,data,has_more:false,next_cursor:null});
    };
    return createGuardService({clock:() => now,fetcher})('pacifica', config);
  }
  const verified = await evaluate([close,open]);
  assert.deepEqual([verified.daily.net,verified.rules[0].status,verified.rules[0].time],['6','active',when]);
  const other = {...close,history_id:'9007199254740995',symbol:'BTC'};
  const mixed = await evaluate([other,close,open,{...open,history_id:'9007199254740994',symbol:'BTC',created_at:day-1,fee:'0'}]);
  assert.equal(mixed.rules[0].status,'unknown');
  for (const pnl of ['-1','0','10']) {
    const btc = {...other,pnl,price:String(100+Number(pnl))};
    const first = {...open,history_id:'9007199254740994',symbol:'BTC',created_at:day-1,fee:'0'};
    for (const rows of [[close,btc,open,first], [first,open,btc,close]]) {
      const result = await evaluate(rows);
      assert.equal(result.daily.net,String(6+Number(pnl)));
      assert.equal(result.rules[0].status,pnl === '10' ? 'unknown' : 'active');
      if (pnl !== '10') assert.equal(result.rules[0].time,when);
    }
  }
});

test('a daily receipt summary preserves signed native amounts and its observed per-receipt oracle range',()=>{
  const converted=(at,rate,usd) => ({postedAt:at,kind:'borrow',currency:'WSOL',originalAmount:'-0.25',usdAmount:usd,
    conversion:{kind:'observed',market:'SOL-USD',source:'collateral oracle',time:at,rate}});
  const rows=[converted(day+1,'80','-20'),converted(day+2,'120','-30'),converted(now+1,'400','-100')];
  const [audit]=receiptValuations(rows,day,now);
  assert.deepEqual([audit.currency,audit.original,audit.usd,audit.kind,audit.min,audit.max],
    ['WSOL','-0.5','-50','observed',{at:day+1,rate:'80'},{at:day+2,rate:'120'}]);
});
