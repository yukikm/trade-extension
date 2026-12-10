import test from 'node:test';
import assert from 'node:assert/strict';
import { parseHistory, reconstructPositions } from '../extension/review.js';
import { prepareDerived } from '../extension/derived-history.js';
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
