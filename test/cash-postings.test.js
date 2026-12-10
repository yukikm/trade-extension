import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistory, previousOutcomes, reconstructPositions } from '../extension/review.js';
import { prepareDerived } from '../extension/derived-history.js';
import { mergeReversals, postings } from '../extension/guard-replay.js';
import { textAmount } from '../extension/decimal.js';
import { cashDays, cashPostings } from '../extension/cash-postings.js';

const start = Date.UTC(2026, 10, 16), day = start + 86400000;
const scope = { venue: 'pacifica', account: 'review-account', symbol: 'SOL' };
const fill = (id, time, side, quantity, price, extra) => ({ ...scope, id, type: 'fill', time, side, quantity, price, fee: '0', ...extra });
const cost = (id, time, amount, extra) => ({ ...scope, id, type: 'funding', time, amount, ...extra });
const parsed = events => parseHistory({ version: 1, startsFlat: true, events });
const simple = [fill('entry', start, 'buy', '2', '100'), fill('trim', start + 10, 'sell', '1', '97'),
  cost('fund', day + 10, '2'), fill('close', day + 20, 'sell', '1', '110')];
const published = async events => (await prepareDerived(null, parsed(events), { rebuild: true })).puts;
const comp = (list, type) => list.filter(p => p.key[2] === type).map(p => p.value);

test('day receipts follow each partial close and funding, separately from lifecycle P&L', async () => {
  const items = await published(simple);
  assert.deepEqual(comp(items, 'day').map(r => r.amount), ['-3','8']);
  assert.equal(comp(items, 'position')[0].netExact, '5');
  const funded = comp(items, 'posting').find(r => r.kind === 'funding');
  assert.deepEqual([funded.sourceId, funded.field, funded.postedAt, funded.currency, funded.originalAmount, funded.usdAmount],
    ['fund','amount',day + 10,'USD','-2','-2']);
});

test('reverse fees split at the original token quantum and conserve the receipt; fixed, observed and missing FX stay distinct', async () => {
  const exchange = { currency: 'USDC', decimals: 2, conversion: { kind: 'fixed', rate: '1', source: 'Fixture parity assumption' } };
  const time = day + 1, measured = { currency: 'SOL', decimals: 9,
    conversion: { kind: 'observed', rate: '50', source: 'Fixture oracle', market: 'SOL/USD', time } };
  const events = [fill('a', day, 'buy', '2', '100'), cost('interest', time, '0.01', { type: 'borrow', cash: measured }),
    fill('reverse', day + 2, 'sell', '3', '100', { fee: '0.05', cash: exchange }),
    fill('exit', day + 3, 'buy', '1', '100')];
  const docs = await published(events), postings = comp(docs, 'posting');
  assert.deepEqual(postings.filter(r => r.sourceId === 'reverse' && r.kind === 'tradeFee').map(r => [r.part, r.originalAmount, r.usdAmount]).sort(),
    [['close','-0.03','-0.03'], ['open','-0.02','-0.02']]);
  assert.equal(postings.find(r => r.kind === 'borrow').conversion.kind, 'observed');
  assert.equal(postings.find(r => r.sourceId === 'reverse').conversion.kind, 'fixed');
  assert.deepEqual(comp(docs, 'day').map(r => r.amount), ['-0.55']);
  const missing = await published(events.map(e => e.id === 'interest' ? { ...e, cash: { currency: 'SOL', decimals: 9 } } : e));
  const held = comp(missing, 'posting').find(r => r.kind === 'borrow');
  assert.deepEqual([held.originalAmount, held.currency, held.usdAmount, held.reason], ['-0.01','SOL',null,'unconverted']);
  assert.equal(comp(missing, 'day')[0].amount, null);
  assert.equal(comp(missing, 'position').find(p => p.side === 'long').netExact, null);
  assert.throws(() => parsed(events.map(e => e.id === 'interest' ? { ...e, cash: { ...measured,
    conversion: { ...measured.conversion, time: time - 1 } } } : e)), /observation time/);
});

test('account payments post once across markets, hold only ongoing candidates and retain the shared-timestamp ordering gap', async () => {
  const sameTime = day + 2;
  const file = parsed([
    fill('early', start, 'buy', '1', '5'), fill('done', start + 1, 'sell', '1', '6'),
    fill('sol', day, 'buy', '1', '10'), fill('eth', day, 'buy', '1', '20', { symbol: 'ETH' }),
    cost('shared', sameTime, '2', { symbol: undefined, allocation: 'account', type: 'liquidation' }),
    fill('sol-close', sameTime, 'sell', '1', '15'), fill('eth-close', day + 3, 'sell', '1', '20', { symbol: 'ETH' }),
    cost('reward', day + 4, '-0.01', { symbol: undefined, allocation: 'account', type: 'rebate' })]);
  const patch = await prepareDerived(null, file, { rebuild: true }), rows = comp(patch.puts, 'posting');
  assert.equal(rows.filter(r => r.sourceId === 'shared').length, 1);
  assert.equal(rows.find(r => r.sourceId === 'shared').positionId, null);
  const end = cashDays(rows).at(-1);
  assert.deepEqual([end.amount, end.complete, end.orderUnknown], ['3.01',true,true]);
  const p = comp(patch.puts, 'position');
  assert.equal(p.filter(item => item.cashHold === 'unallocated' && item.netExact === null).length, 2);
  assert.equal(p.find(item => item.closedAt < day).netExact, '1');
  assert.deepEqual(await prepareDerived(file, structuredClone(file)), { rebuild: false, puts: [], removes: [] });
  assert.equal(reconstructPositions(file).closed.filter(r => r.netExact === null).length, 2);
});

test('a direct Pacifica fill uses the venue P&L, fixed USDC parity, and a negative fee is a rebate', () => {
  const history = parsed([fill('in', start, 'buy', '1','90'), fill('out', day, 'sell','1','100', { reportedGross:'9.75', fee:'-0.01' })]);
  for (const row of history.events) row.importSource = 'exchange';
  const [p] = reconstructPositions(history).closed;
  const records = cashPostings([p]);
  assert.equal(p.netExact, '9.76');
  assert.deepEqual(records.filter(r => r.sourceId === 'out').map(r => [r.kind, r.usdAmount, r.currency, r.conversion.kind]),
    [['rebate','0.01','USDC','fixed'], ['realized','9.75','USDC','fixed']]);
});

test('partially reported Pacifica exits use the same remaining basis for the position and dated receipts', async () => {
  for (const [first, last, gross, daily] of [
    [undefined, '1.5', '2.5', ['1', '1.5']],
    ['0.5', undefined, '2.5', ['0.5', '2']],
    ['0', '0', '0', ['0', '0']],
  ]) {
    const events = [fill('entry', start, 'buy', '2', '100'),
      fill('trim', start + 1, 'sell', '1', '101', { reportedGross: first }),
      fill('exit', day, 'sell', '1', '102', { reportedGross: last })];
    const records = await published(events);
    assert.equal(comp(records, 'position')[0].netExact, gross);
    assert.deepEqual(comp(records, 'day').map(r => r.amount), daily);
  }
  const history = parsed([fill('enter', start, 'buy', '2', '100'), fill('trim', start + 1, 'sell', '1', '111', { reportedGross:'10' }),
    fill('increase', start + 2, 'buy', '1', '200'), fill('close', day, 'sell', '2', '160')]);
  const position = reconstructPositions(history).closed[0];
  assert.equal(position.grossExact, '30');
  assert.deepEqual(cashPostings([position]).filter(p => p.kind === 'realized').map(p => p.usdAmount), ['10','20']);
});

test('account payments use fractional timestamps at both ends of a holding period', async () => {
  for (const [subMs, expected] of [['01','2'], ['1', null], ['5', null], ['8', null], ['9','2']]) {
    const records = await published([fill('open', day, 'buy', '1', '100', { subMs: '1' }),
      fill('exit', day, 'sell', '1', '102', { subMs: '8' }),
      cost('fee', day, '1', { subMs, symbol: undefined, type: 'tradeFee', allocation: 'account' })]);
    const [p] = comp(records, 'position');
    assert.equal(p.netExact, expected);
    assert.equal(p.feesExact, expected === null ? null : '0');
    assert.deepEqual(comp(records, 'posting').filter(r => r.sourceId === 'fee').map(r => r.usdAmount), ['-1']);
  }
});

test('a missing conversion makes only the affected cost bucket and the preceding outcome unknown', async () => {
  for (const [type, bucket] of [['fill','fees'],['tradeFee','fees'],['borrow','borrow'],['funding','funding']]) {
    const cash = { currency: 'ETH', decimals: 18 };
    const events = [fill('entry', start, 'buy', '1', '100', type === 'fill' ? { fee: '1', cash } : {}),
      ...(type === 'fill' ? [] : [cost('fee', start + 1, '1', { type, cash })]),
      fill('closed', start + 2, 'sell', '1', '102'), fill('next', day, 'buy', '1', '100'),
      fill('done', day + 1, 'sell', '1', '100')];
    const positions = reconstructPositions(parsed(events)).closed;
    const [next, p] = positions;
    assert.equal(p.grossExact, '2');
    assert.equal(p.costExact, null);
    assert.equal(p.netExact, null);
    assert.equal(p[bucket], null);
    assert.equal(p[bucket + 'Exact'], null);
    assert.equal(previousOutcomes(positions).get(next.id), 'unknown');
    const rows = await published(events);
    assert.equal(comp(rows, 'position').find(r => r.id === p.id)[bucket + 'Exact'], null);
    assert.deepEqual(comp(rows, 'day').map(r => r.amount), [null, '0']);
  }
});

test('a reversal posts its exact whole receipt even when neither USD allocation fits the position ledger', async () => {
  const exchangeRate = '1.000000000000000005';
  const terms = rate => ({ currency: 'USDC', decimals: 6, ...(rate != null && {
    conversion: { kind: 'observed', rate, market: 'USDC/USD', source: 'Venue observation', time: day + 1 },
  }) });
  for (const [fee, rate, expected, positionFees] of [
    ['0.2', exchangeRate, '-0.200000000000000001', null],
    ['-0.2', exchangeRate, '0.200000000000000001', null],
    ['0.2', '1', '-0.2', '0.1'],
    ['0.2', '1.000000000000000001', null, null],
    ['0.2', null, null, null],
  ]) {
    const events = [fill('entry', day, 'buy', '1', '10'),
      fill('reverse', day + 1, 'sell', '2', '10', { fee, cash: terms(rate) }),
      fill('exit', day + 2, 'buy', '1', '10')];
    const positions = reconstructPositions(parsed(events)).closed;
    assert.deepEqual(positions.map(p => p.feesExact), [positionFees, positionFees]);
    const receipts = cashPostings(positions);
    const inverse = cashPostings([...positions].reverse());
    const feeRows = rows => rows.filter(r => r.sourceId === 'reverse' && r.kind !== 'realized');
    assert.equal(cashDays(receipts)[0].amount, expected);
    assert.equal(cashDays(inverse)[0].amount, expected);
    assert.equal((await published(events)).find(r => r.key[2] === 'day').value.amount, expected);
    if (rate === exchangeRate) {
      assert.ok(positions.every(p => p.netExact === null && p.cashHold === 'allocation-precision'));
      assert.deepEqual(feeRows(receipts), feeRows(inverse));
      const rows = feeRows(receipts);
      assert.equal(rows.length, 1);
      assert.deepEqual([rows[0].positionId, rows[0].part, rows[0].originalAmount, rows[0].currency, rows[0].usdAmount,
        rows[0].conversion.rate, rows[0].allocationReason], [null, null, fee === '0.2' ? '-0.2' : '0.2',
        'USDC', expected, rate, 'precision']);
      assert.ok(positions.every(p => p.events.find(e => e.id === 'reverse').originalCost === (fee === '0.2' ? '0.1' : '-0.1')));
    } else {
      assert.equal(feeRows(receipts).length, 2);
      assert.ok(feeRows(receipts).every(r => r.positionId && (r.usdAmount === null) === (expected === null)));
    }
    const replay = positions.flatMap(p => postings(p));
    mergeReversals(replay);
    const flip = replay.find(r => r.event.id === 'reverse' && r.entry);
    assert.equal(flip.amount == null ? null : textAmount(flip.amount), expected);
    assert.equal(replay.find(r => r.event.id === 'reverse' && r.closing).amount, 0n);
  }
});
