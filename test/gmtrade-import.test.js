import test from 'node:test';
import { nativeCashPostings } from '../extension/native-cash-postings.js';
import { decimal as cashDecimal, textAmount as cashText } from '../extension/decimal.js';
import assert from 'node:assert/strict';
import { gmtradeImport, gmtradeOwnerPage, gmtradeOwnerChanges, gmtradePositions, gmtradeReviewDetails, renderGmtrade } from '../extension/gmtrade.js';
import { groupReview, reviewPopulation } from '../extension/review-breakdown.js';
import { summarizeTrades } from '../extension/similar-trades.js';
import { mergeNativePositions, checkedNativePositions } from '../extension/native-history.js';
import { reviewPositions } from '../extension/review-history.js';
import { paymentFixture } from './fixtures/gmtrade-funding.js';
import { indexedEvents } from '../scripts/gmtrade-rpc-fixture.cjs';

const account = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const store = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const market = '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const position = '11111111111111111111111111111111';
const unit = 10n ** 20n;
function record(slot, id, before, after, price, pnl = 0n) {
  return {
    user: account, store, marketToken: market, position, order: account,
    id: String(slot).padStart(12, '0') + '-Abcde-000001-000000-000001',
    slot: String(slot), ts: new Date(Date.UTC(2026, 11, 1) + slot * 1000).toISOString(),
    flags: after > before ? '5' : '1', tradeId: String(id),
    beforeTradeId: String(id - 1), afterTradeId: String(id),
    beforeSizeInTokens: String(before * 1e9), afterSizeInTokens: String(after * 1e9),
    beforeSizeInUsd: String(BigInt(before) * 100n * unit), afterSizeInUsd: String(BigInt(after) * 100n * unit),
    executionPrice: String(price * 1e11), pnlPnl: String(pnl), pnlUncappedPnl: String(pnl),
    priceImpactValue: '0', priceImpactDiff: '0', pricesLongMin: '10800000000000', pricesShortMin: '100000000000000',
    feesOrderFeeForReceiverAmount: '100', feesOrderFeeForPoolAmount: '250', feesLiquidationFeeAmount: '50',
    feesLiquidationFeeForReceiverAmount: '10', feesTotalBorrowingFeeAmount: '400', feesBorrowingFeeForReceiverAmount: '100',
    feesFundingFeeAmount: '200', feesClaimableFundingFeeLongTokenAmount: '7', feesClaimableFundingFeeShortTokenAmount: '3',
  };
}

const rows = [record(1, 1, 0, 2, 100), record(2, 2, 2, 3, 106), record(3, 3, 3, 3, 0),
  record(4, 4, 3, 1, 105, 6n * unit), record(5, 5, 1, 0, 108, -unit - 1n)];
const payload = records => Response.json({ data: { tradeEvents: [...records].reverse() } });
const events = async records => (await gmtradeOwnerPage(account, { fetcher: async () => payload(records) })).events;

test('GMTrade imports complete closes with exact event P&L, separate estimates and no settled net', async () => {
  const result = gmtradeImport(gmtradePositions(await events(rows)));
  assert.equal(result.excluded, 0);
  const [p] = result.positions;
  assert.equal(p.account, account);
  assert.equal(p.historySource, 'indexer');
  assert.equal(p.symbol, 'SOL');
  assert.equal(p.entryQty, 3);
  assert.equal(p.avgEntry, 102);
  assert.equal(p.avgExit, 106);
  assert.equal(p.grossExact, '4.99999999999999999999');
  assert.equal(p.feeEstimates.order, '0.00175');
  assert.equal(p.afterCosts, '4.99499999999999999999');
  assert.equal(p.feeEstimates.claimShort, '0.000015');
  assert.equal(p.net, null);
  assert.equal(p.netExact, null);
  assert.equal(p.costExact, null);
  assert.equal(summarizeTrades([p]).count, 0);
  assert.deepEqual(p.events.map(e => e.action), ['新規', '増玉', '担保等の変更', '部分決済', '最終決済']);
  assert.ok(p.events.every(e => e.type === 'gmtrade' && e.id === e.recordId));
  assert.equal(JSON.parse(JSON.stringify(p)).events[0].executionUsd, '100');
});

test('GMTrade distinguishes reused position addresses and resolves matching RPC and indexer identities', async () => {
  const series = await events([...rows, record(6, 1, 0, 3, 100), record(7, 2, 3, 0, 102)]);
  const result = gmtradeImport(gmtradePositions(series));
  assert.equal(new Set(result.positions.map(p => p.id)).size, 2);
  const rpc = series.map(({recordId, ...e}) => ({ ...e, signature: '1'.repeat(64), instruction: '0.' + e.slot }));
  const network = gmtradeImport(gmtradePositions(rpc), 'rpc');
  assert.ok(network.positions.every(p => p.historySource === 'rpc'));
  assert.deepEqual(network.positions.map(p => p.id), result.positions.map(p => p.id));
  const mixed = gmtradePositions(series);
  mixed[1].user = store;
  assert.deepEqual(gmtradeImport(mixed), { positions: [], excluded: 2 });
});

test('GMTrade keeps both lifecycles when a close and counter reset share a slot', async () => {
  const series = await events([
    record(1, 1, 0, 1, 100), record(2, 2, 1, 0, 101, unit),
    { ...record(2, 1, 0, 1, 200), id: '000000000002-Abcde-000002-000000-000001' },
    record(3, 2, 1, 0, 198, -2n * unit),
  ]);
  const summaries = items => gmtradeImport(gmtradePositions(items)).positions.map(
    p => [p.avgEntry, p.avgExit, p.grossExact]);
  const expected = [[200, 198, '-2'], [100, 101, '1']];
  assert.deepEqual(summaries([...series].reverse()), expected);
  const rpc = series.map(({ recordId, ...e }, index) => ({
    ...e, signature: 'sig-' + e.slot, instruction: '1.' + (8 + index),
  }));
  assert.deepEqual(summaries([...rpc].reverse()), expected);
  const saved = gmtradeImport(gmtradePositions(series)).positions;
  const reread = gmtradeImport(gmtradePositions(rpc.slice(2)), 'rpc').positions;
  assert.deepEqual(mergeNativePositions(saved, reread, 'gmtrade'), saved);
  const rpcSaved = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  assert.deepEqual(mergeNativePositions(rpcSaved, saved.slice(0, 1), 'gmtrade'), rpcSaved);
  // Two separate signatures do not prove which same-slot event came first.
  rpc[2].signature = 'different-tx';
  assert.deepEqual(summaries(rpc), []);
  assert.deepEqual(summaries([...rpc].reverse()), []);
});

test('GMTrade previews the most recent same-slot close first and rejects contradictory block IDs', async () => {
  const sameSlot = [record(1, 1, 0, 1, 100), record(1, 2, 1, 0, 101, unit),
    record(1, 1, 0, 1, 200), record(1, 2, 1, 0, 198, -2n * unit)].map((row, i) => ({
      ...row, order: i < 2 ? account : store, id: '000000000001-Abcde-00000' + (i + 1) + '-000000-000001',
    }));
  const preview = gmtradePositions(await events(sameSlot));
  assert.deepEqual(preview.map(p => p.gross), ['-2', '1']);
  const nativePositions = gmtradeImport(preview).positions.reverse();
  const file = { events: [], nativePositions };
  assert.deepEqual(reviewPositions(file).closed.map(p => p.grossExact), ['-2', '1']);
  const { keyedClickHistory, candleActivity } = await import('../extension/click-history.js');
  const indexed = (await keyedClickHistory(file)).get('gmtrade/SOL');
  const time = nativePositions[0].openedAt;
  assert.deepEqual(candleActivity(indexed, time, time + 1, time + 1).items.map(i => i.price), [100, 101, 200, 198]);
  assert.doesNotMatch(JSON.stringify(indexed), /Abcde/);
  const separate = (await events(sameSlot.slice(0, 2))).map(({ recordId, ...e }, i) => ({
    ...e, signature: 'rpc-tx', instruction: '0.' + i, position: store, executionUsd: String(300 + i),
  }));
  const [rpc] = gmtradeImport(gmtradePositions(separate), 'rpc').positions;
  const mixed = { events: [], nativePositions: [nativePositions[1], rpc, nativePositions[0]] };
  const combined = (await keyedClickHistory(mixed)).get('gmtrade/SOL');
  const prices = candleActivity(combined, time, time + 1, time + 1).items.map(i => i.price);
  assert.deepEqual(prices.filter(price => price < 300), [100, 101, 200, 198]);
  assert.deepEqual(prices.filter(price => price >= 300), [300, 301]);
  sameSlot[3].id = sameSlot[3].id.replace('Abcde', 'Fghij');
  await assert.rejects(events(sameSlot), /ブロックID/);
});

test('a partial indexer refresh preserves a chain of same-slot RPC closes across page boundaries', async () => {
  const nextOpen = slot => ({ ...record(slot, 1, 0, 1, 100), id: String(slot).padStart(12, '0') + '-Abcde-000002-000000-000001' });
  const series = await events([record(1, 1, 0, 1, 100), record(2, 2, 1, 0, 101), nextOpen(2),
    record(3, 2, 1, 0, 102), nextOpen(3), record(4, 2, 1, 0, 103)]);
  const rpc = series.map(({ recordId, ...e }, i) => ({ ...e, signature: 'tx-' + e.slot, instruction: '1.' + i }));
  const saved = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  const indexed = gmtradeImport(gmtradePositions(series)).positions;
  assert.equal(saved.length, 3);
  assert.deepEqual(mergeNativePositions(saved, indexed.slice(0, 2), 'gmtrade'), saved);
  assert.deepEqual(mergeNativePositions(saved, indexed, 'gmtrade'), indexed);
});

test('separate GMTrade imports cannot claim the same event or disagree on a block', async () => {
  const positions = async items => gmtradeImport(gmtradePositions(await events(items))).positions;
  const saved = await positions(rows);
  for (const block of ['Abcde', 'Fghij']) {
    const next = await positions(rows.map(row => ({ ...row, position: store, id: row.id.replace('Abcde', block) })));
    assert.throws(() => mergeNativePositions(saved, next, 'gmtrade'));
    assert.throws(() => checkedNativePositions([...saved, ...next]));
  }
});

test('GMTrade refuses conflicting copies of an event and partial HTTP responses', async () => {
  const series = await events(rows);
  const first = { ...series[0], continuous: false };
  assert.equal(gmtradePositions([...series, first]).length, 1);
  assert.throws(() => gmtradePositions([...series, { ...first, pnl: '123' }]), /同じID/);
  await assert.rejects(gmtradeOwnerPage(account, { fetcher: async () =>
    Response.json({ data: { tradeEvents: [] } }, { status: 206 }) }), /206/);
});

test('GMTrade rejects indexer values that would overflow the corresponding Store fields', async () => {
  for (const invalid of [
    { pnlPnl: String(2n ** 127n) }, { pnlPnl: String(-(2n ** 127n) - 1n) },
    { executionPrice: String(2n ** 128n) },
    { tradeId: String(2n ** 64n), afterTradeId: String(2n ** 64n) },
  ]) {
    await assert.rejects(events([{ ...rows[0], ...invalid }]), /記録範囲/);
  }
  await assert.doesNotReject(events([{ ...rows[0], pnlPnl: String(-(2n ** 127n)) }]));
});

test('GMTrade excludes partial history, gaps, open positions and chronological conflicts', async () => {
  for (const records of [rows.slice(1), rows.slice(0, -1), rows.filter(r => r.tradeId !== '3'),
    rows.map((r,i) => i === 3 ? { ...r, ts: rows[0].ts } : r)]) {
    assert.deepEqual(gmtradeImport(gmtradePositions(await events(records))), { positions: [], excluded: 1 });
  }
});

test('GMTrade retains unknown pools in atom units and never turns unavailable USD amounts into zero', async () => {
  const records = rows.map(r => ({ ...r, marketToken: position, pricesShortMin: '0' }));
  const [p] = gmtradeImport(gmtradePositions(await events(records))).positions;
  assert.equal(p.symbol, position);
  assert.equal(p.entryQty, null);
  assert.equal(p.avgExit, null);
  assert.equal(p.feeEstimates.order, null);
  assert.equal(p.afterCosts, null);
  assert.equal(p.events[0].deltaAtoms, '2000000000');
});

function mount(t, onNativeImport, getHistory) {
  const node = tag => ({
    tag, children: [], style: {}, isConnected: true,
    append(...items) { this.children.push(...items); },
    replaceChildren(...items) { this.children = items; },
    setAttribute(key, value) { this[key] = value; },
  });
  globalThis.document = { createElement: node };
  t.after(() => { delete globalThis.document; });
  t.mock.method(globalThis, 'fetch', async () => payload(rows));
  const container = node('div');
  renderGmtrade(container, { onNativeImport, getHistory });
  const controls = container.children[2].children;
  const save = controls.find(el => el['data-native-import'] === 'gmtrade');
  const address = controls[1].children[1];
  address.value = account;
  return { address, load: controls[2], save, status: controls.at(-1), controls, result: container.children[3], body:container.children[5] };
}

test('GMTrade saves only on request, reuses event details offline and cancels a stale save', async t => {
  let finish, pending, attempts = 0;
  const { address, load, save, status } = mount(t, (result, current) => {
    attempts++;
    pending = current;
    const [p] = JSON.parse(JSON.stringify(result.positions));
    const sections = gmtradeReviewDetails(p).children.filter(n => n.tag === 'details');
    assert.equal(sections.filter(n => n.className === 'gmtrade-funding').length, 1);
    assert.equal(sections.filter(n => n.className !== 'gmtrade-funding').length, 5);
    return new Promise(resolve => { finish = resolve; });
  });
  await load.onclick();
  assert.equal(save.hidden, false);
  assert.equal(attempts, 0);
  const saving = save.onclick();
  await save.onclick();
  assert.equal(attempts, 1);
  assert.equal(pending(), true);
  address.value = store;
  address.oninput();
  assert.equal(pending(), false);
  finish();
  await saving;
  assert.equal(save.hidden, true);
  assert.equal(status.textContent, '');
});

test('GMTrade permits a retry after a failed save and shows the number imported', async t => {
  let attempts = 0;
  const { load, save, status } = mount(t, async () => {
    if (++attempts === 1) throw Error('quota');
  });
  await load.onclick();
  await save.onclick();
  assert.equal(status.textContent, 'quota');
  assert.equal(save.disabled, false);
  await save.onclick();
  assert.match(status.textContent, /1件取り込み/);
});

test('view-only owner lookups cannot publish or restore events after an account or source switch', async t => {
  const { address, controls, save, result } = mount(t,() => assert.fail('Unexpected import'));
  const preview = controls.find(c => c.textContent === '保存せずに履歴を見る');
  const source = controls[0].children[0];
  let answer;
  let start;
  const started = new Promise(resolve => { start = resolve; });
  globalThis.fetch.mock.mockImplementationOnce((_url, {signal}) => new Promise(resolve => {
    answer = () => resolve(payload(rows));
    start(signal);
  }));
  const reading = preview.onclick();
  const signal = await started;
  address.value = store;
  await address.oninput();
  assert.ok(signal.aborted);
  answer();
  await reading;
  assert.equal(result.textContent,'');
  assert.equal(save.hidden,true);
  address.value = account;
  await address.oninput();
  await preview.onclick();
  assert.match(result.textContent,/閲覧のみ.*約定 5件/);
  assert.equal(save.hidden,true);
  await save.onclick();
  source.value = 'position';
  source.onchange();
  assert.equal(preview.hidden,true);
  assert.equal(address.value,'');
  assert.equal(result.textContent,'');
});

for (const first of ['page','funding']) {
  test('GMTrade preserves verified funding across an older page request, starting with '+first, async t => {
    const { address, controls, body, save } = mount(t, () => assert.fail('Unexpected import'));
    const preview = controls.find(c => c['data-history-preview'] === '');
    const more = controls.find(c => c.textContent === 'さらに古い履歴を取得');
    const check = controls.find(c => c.textContent === '注文の資金調達の受払をSolana RPCで照合');
    const fixture = paymentFixture(true);
    address.value = fixture.event.user;
    controls[5].children[0].value = 'all';
    const page = [...fixture.indexed, ...indexedEvents(97).map(row => ({...row, user:address.value}))];
    const started = Promise.withResolvers(), release = Promise.withResolvers();
    const requests = [];
    globalThis.fetch.mock.mockImplementation(async (url,init) => {
      const { query, variables } = JSON.parse(init.body);
      if (query && variables.before === '~') return payload(page);
      const operation = query ? 'page' : 'funding';
      requests.push(operation);
      if (requests.length === 1) {
        started.resolve();
        await release.promise;
      }
      return query ? payload([]) : fixture.fetcher(url,init);
    });
    const fundingText = () => body.children.flatMap(row => row.children)
      .find(detail => detail.className === 'gmtrade-funding')?.children[0].textContent;
    await preview.onclick();
    assert.equal(more.hidden,false);
    assert.equal(check.hidden,false);
    assert.match(fundingText(),/USD換算済み 0\/2/);
    const [a,b] = first === 'page' ? [more,check] : [check,more];
    const pending = a.onclick();
    await started.promise;
    assert.equal(b.disabled,true);
    await b.onclick();
    assert.deepEqual(requests,[first]);
    release.resolve();
    await pending;
    assert.equal(b.disabled,false);
    if (first === 'funding') assert.match(fundingText(),/USD換算済み 3\/3/);
    await b.onclick();
    assert.equal(more.hidden,true);
    assert.match(fundingText(),/USD換算済み 3\/3/);
    assert.equal(save.hidden,true);
  });
}

test('GMTrade source changes cannot replace network evidence with a conflicting local close', async () => {
  const positions = gmtradePositions(await events(rows));
  const [network] = gmtradeImport(positions).positions;
  const local = { ...network, historySource: 'file', events: network.events.map(
    ({recordId, ...e}) => ({ ...e, id: 'tx/' + e.slot, signature: 'private', instruction: String(e.slot) })) };
  assert.deepEqual(mergeNativePositions([network], [local], 'gmtrade'), [network]);
  assert.deepEqual(mergeNativePositions([local], [network], 'gmtrade'), [network]);
  const changed = structuredClone(local);
  changed.events[0].pnl = '10';
  assert.throws(() => mergeNativePositions([network], [changed], 'gmtrade'), /矛盾/);
});

test('GMTrade SOL candle legs preserve details without inventing net P&L or disclosing identifiers', async () => {
  const { candleActivity, clickSummary, keyedClickHistory, resolveClickPosition } = await import('../extension/click-history.js');
  const nativePositions = gmtradeImport(gmtradePositions(await events(rows))).positions;
  const file = { events: [], nativePositions };
  const index = (await keyedClickHistory(file)).get('gmtrade/SOL');
  assert.equal(clickSummary(index), null);
  const {openedAt, closedAt} = nativePositions[0];
  const activity = candleActivity(index, openedAt, closedAt + 1, closedAt + 1);
  assert.deepEqual(activity.items.map(e => e.action), ['新規', '増玉', '部分決済', '決済']);
  const last = activity.items.at(-1);
  assert.equal(last.quantity, 1);
  assert.equal(last.unverifiedNet, true);
  assert.equal(activity.net, null);
  assert.equal(last.net, undefined);
  assert.ok(!JSON.stringify(activity).includes(account));
  const match = await resolveClickPosition(file, {venue:'gmtrade', symbol:'SOL', openedAt, closedAt, matchKey:last.matchKey}, closedAt + 1);
  assert.equal(match.id, nativePositions[0].id);
});

// These indexer-only cases have no funding charge on reductions. A paid
// reduction requires the additional finalized execution evidence tested below.
const priced = rows.map((row,i) => ({
  ...row, feesFundingFeeAmount:['200','800','0','0','0'][i], pricesLongMax: '11000000000000', pricesShortMax: '100000000000001',
  feesClaimableFundingFeeLongTokenAmount: '0', feesClaimableFundingFeeShortTokenAmount: '0',
}));
const nativeTrade = async records => gmtradeImport(gmtradePositions(await events(records))).positions[0];

test('overall review counts confirmed GMTrade trade net and the four signed fee categories', async () => {
  const confirmed = await nativeTrade(priced);
  const held = await nativeTrade(rows);
  const context = new Map();
  const report = reviewPopulation([confirmed,held],[confirmed,held],context);
  assert.equal(report.confirmed,1);
  assert.deepEqual(report.rows,[confirmed]);
  assert.deepEqual(report.exclusions.get('settlement'),[held]);
  const [result] = groupReview([confirmed],report.rows,context,'all');
  assert.equal(result.total,'4.99499999999999999999');
  assert.equal(result.cost,'0.005');
  assert.equal(result.maxLoss,'0');
  for (const [kind,field] of [['tradeFee','order'],['liquidation','liquidation'],['borrow','borrowing'],['funding','funding']])
    assert.equal(result.cash[kind],cashText(-cashDecimal(confirmed.feeEstimates[field])));
  assert.equal(result.cash.unclassified,'0');
});

test('GMTrade values the four recorded charges once per fill without converting the result to a wallet settlement', async () => {
  const [preview] = gmtradePositions(await events(priced));
  const [p] = gmtradeImport([preview]).positions;
  assert.equal(preview.tradeNetExact, '4.99499999999999999999');
  assert.equal(p.tradeNetExact, preview.tradeNetExact);
  assert.equal(p.tradeCostExact, '0.005');
  assert.equal(p.tradeHoldReason, null);
  assert.equal(p.netExact, null);
  assert.equal(p.costExact, null);
  assert.equal(summarizeTrades([p]).count, 0);
  assert.deepEqual(checkedNativePositions([p]), [p]);
  const long = await nativeTrade(priced.map(row => ({ ...row,
    marketToken: 'BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW',
    flags: String(Number(row.flags) | 2),
  })));
  assert.equal(long.tradeCostExact, '0.00054');
  assert.equal(long.tradeNetExact, '4.99945999999999999999');
  assert.equal(long.events[0].feeOracle.token, 'long');
  const differentRates = await nativeTrade(priced.with(0, { ...priced[0], pricesShortMin: '90000000000000' }));
  assert.equal(differentRates.tradeCostExact, '0.0049');
});

test('GMTrade withholds scoped P&L on unclaimed funding, ambiguous collateral or oracle gaps', async () => {
  for (const [change, reason] of [
    [{ feesClaimableFundingFeeShortTokenAmount: '1' }, 'claim'],
    [{ feesClaimableFundingFeeLongTokenAmount: '1' }, 'claim'],
    [{ pricesShortMin: '0' }, 'oracle'],
    [{ pricesShortMax: null }, 'oracle'],
    [{ pricesShortMax: '99999999999999' }, 'oracle'],
    [{ flags: '7' }, 'oracle'],
    [{ pnlPnl: '1' }, 'history'],
  ]) {
    const p = await nativeTrade(priced.with(1, { ...priced[1], ...change }));
    assert.equal(p.tradeNetExact, null);
    assert.equal(p.tradeCostExact, null);
    assert.equal(p.tradeHoldReason, reason);
  }
  const unidentified = await nativeTrade(priced.map(row => ({ ...row, marketToken: position })));
  assert.equal(unidentified.tradeHoldReason, 'market');
  const rpc = (await events(priced)).map(({ recordId, ...e }) => ({
    ...e, signature: '1'.repeat(64), instruction: '0.' + e.slot,
  }));
  const [file] = gmtradeImport(gmtradePositions(rpc), 'file').positions;
  const [network] = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  assert.equal(file.tradeHoldReason, 'source');
  assert.equal(file.tradeNetExact, null);
  assert.equal(network.tradeNetExact, '4.99499999999999999999');
  assert.deepEqual(mergeNativePositions([network], [file], 'gmtrade'), [network]);
});

test('GMTrade replays exact charges on load and can upgrade old records without losing stronger evidence', async () => {
  const p = await nativeTrade(priced);
  const old = structuredClone(p);
  for (const e of old.events) delete e.feeOracle;
  delete old.tradeNetExact;
  delete old.tradeCostExact;
  delete old.tradeHoldReason;
  assert.deepEqual(checkedNativePositions([old]), [old]);
  assert.deepEqual(mergeNativePositions([old], [p], 'gmtrade'), [p]);
  assert.throws(() => mergeNativePositions([p], [old], 'gmtrade'));
  for (const change of [
    row => row.tradeNetExact = '4.995',
    row => row.tradeCostExact = '0.006',
    row => row.feeEstimates.order = '0',
    row => row.events[0].fees.order.atoms = '0',
    row => row.events[1].feeOracle.min = '0',
    row => row.events[1].previousId = '0',
    row => row.events[2].fees.claimLong.atoms = '1',
    row => row.events.at(-1).tradeId = '0',
    row => row.events.at(-1).tradeId = String(2n ** 64n),
    row => row.events.at(-1).recordId = 'not-an-id',
    row => row.events.at(-1).id = 'contradicted',
    row => row.events.at(-1).slot++,
    row => row.events[1].action = '最終決済',
    row => row.events[1].deltaAtoms = '1',
    row => row.events[1].quantitySol = '2',
    row => row.events[1].executionUsd = '99',
    row => row.events[2].fees.claimLong.valueUsd = '1',
    row => row.historySource = 'file',
  ]) {
    const changed = structuredClone(p);
    change(changed);
    assert.throws(() => checkedNativePositions([changed]));
  }
  const conflictingRange = await nativeTrade(priced.map(row => ({ ...row, pricesShortMax: '100000000000002' })));
  assert.throws(() => mergeNativePositions([p], [conflictingRange], 'gmtrade'), /矛盾/);
});

test('GMTrade stored RPC evidence must refer to the original signature and instruction', async () => {
  const rpc = (await events(priced)).map(({ recordId, ...e }) => ({
    ...e, signature: '1'.repeat(64), instruction: '0.' + e.slot,
  }));
  const [position] = gmtradeImport(gmtradePositions(rpc), 'rpc').positions;
  assert.ok(position.tradeNetExact);
  assert.deepEqual(checkedNativePositions([position]), [position]);
  for (const change of [{ instruction: '1.1' }, { signature: 'invalid' }, { id: 'contradicted' },
    { recordId: priced[0].id }, { instruction: '1.invalid', id: '1'.repeat(64) + '/1.invalid' }]) {
    const altered = structuredClone(position);
    Object.assign(altered.events[0], change);
    assert.throws(() => checkedNativePositions([altered]));
  }
});

test('GMTrade recognizes BTC and ETH pool denominations without inventing a SOL quantity', async () => {
  for (const [marketToken, symbol] of [
    ['7RNev94wKusSmFEqo3gvv1d1zMweP6sa2LtjJjroAvym', 'BTC'],
    ['5KSsaGZebQSAxZcYuzRz5JWCxoYztWYcfTcRBWLCwoMX', 'ETH'],
  ]) {
    const p = await nativeTrade(priced.map(row => ({ ...row, marketToken })));
    assert.equal(p.symbol, symbol);
    assert.ok(p.marketName.startsWith(symbol + '/USD'));
    assert.equal(p.tradeCostExact, '0.005');
    assert.equal(p.entryQty, null);
    assert.equal(p.events[0].quantitySol, undefined);
    const old = { ...p, symbol: marketToken, marketName: undefined, tradeNetExact: null, tradeCostExact: null };
    assert.deepEqual(mergeNativePositions([old], [p], 'gmtrade'), [p]);
  }
});

test('GMTrade candle summary separates scoped results and counts excluded closes', async () => {
  const { candleActivity, keyedClickHistory } = await import('../extension/click-history.js');
  const p = await nativeTrade(priced);
  const unpriced = await nativeTrade(rows.map((r, i) => ({ ...r,
    slot: String(i + 20), id: r.id.replace(/^\d+/, String(i + 20).padStart(12, '0')),
    ts: new Date(Date.parse(r.ts) + 20000).toISOString(),
  })));
  const file = { events: [], nativePositions: [p, unpriced] };
  const index = (await keyedClickHistory(file)).get('gmtrade/SOL');
  const activity = candleActivity(index, p.openedAt, unpriced.closedAt + 1, unpriced.closedAt + 1);
  assert.equal(activity.closes, 0);
  assert.equal(activity.net, null);
  assert.equal(activity.tradeCloses, 1);
  assert.equal(activity.tradeGrossOnly, 1);
  assert.equal(activity.tradeNetLabel, '+$4.99');
  assert.equal(activity.items[3].tradeNetLabel, '+$4.99');
  assert.equal(activity.items.at(-1).unverifiedNet, true);
  assert.ok(!JSON.stringify(activity).includes(account));
});

test('GMTrade indexer refresh rechecks the saved close, follows the exact page cursor and reconstructs an older opening', async () => {
  const anchor = [record(50, 1, 0, 1, 100), record(51, 2, 1, 0, 90, -10n * unit)];
  const history = { revision: 'before', nativePositions: [await nativeTrade(anchor)] };
  const other = (slot, id, before, after) => ({ ...record(slot, id, before, after, 100), position: store });
  const older = Array.from({ length: 150 }, (_, i) => ({ ...record(1, 1, 0, 1, 100), position: account,
    id: '000000000001-Abcde-000001-000000-' + String(i + 1).padStart(6, '0') }));
  const rows = [...older, other(3, 1, 0, 1), ...anchor, other(52, 2, 1, 0)];
  for (let slot = 53; slot <= 154; slot += 2)
    rows.push(record(slot, 1, 0, 2, 100), record(slot + 1, 2, 2, 0, 101, 2n * unit));
  const cursors = [];
  const { events: delta, examined } = await gmtradeOwnerChanges(account, history, {
    fetcher: async (_url, init) => {
      const { variables: { owner, before } } = JSON.parse(init.body);
      assert.equal(owner, account);
      cursors.push(before);
      return payload(rows.filter(r => r.id < before).slice(-100));
    },
  });
  assert.deepEqual(cursors, ['~', rows.at(-100).id]);
  assert.equal(examined, 200);
  const { positions, excluded } = gmtradeImport(gmtradePositions(delta));
  assert.equal(excluded, 0);
  assert.equal(positions.length, 52);
  assert.equal(positions.at(-1).events[0].slot, 3);
  assert.equal(mergeNativePositions(history.nativePositions, positions, 'gmtrade').length, 53);
  assert.equal(history.nativePositions.length, 1);
});

test('GMTrade indexer refresh rejects missing or revised overlap, newer gaps, foreign anchors and stale imports', async () => {
  const anchor = await nativeTrade(priced);
  const history = { revision: 'A', nativePositions: [anchor] };
  const refresh = (rows, previous = history) => gmtradeOwnerChanges(account, previous, { fetcher: async () => payload(rows) });
  assert.equal((await refresh(priced)).events.length, 0);
  await assert.rejects(refresh(priced.slice(0, -1)), /差分/);
  await assert.rejects(refresh(priced.filter((_, i) => i !== 1)), /差分/);
  await assert.rejects(refresh(priced.with(1, { ...priced[1], feesFundingFeeAmount: '199' })), /差分/);
  await assert.rejects(refresh(priced.with(1, { ...priced[1], pricesShortMax: null })), /差分/);
  const legacy = structuredClone(anchor);
  for (const e of legacy.events) delete e.feeOracle;
  delete legacy.tradeNetExact;
  delete legacy.tradeCostExact;
  delete legacy.tradeHoldReason;
  assert.equal((await refresh(priced, { nativePositions: [legacy] })).events.length, 0);
  await assert.rejects(refresh([...priced, record(7, 2, 1, 0, 103)]), /差分/);
  for (const override of [{ account: store }, { historySource: 'file' }, { historySource: 'rpc' }])
    await assert.rejects(refresh(priced, { nativePositions: [{ ...anchor, ...override }] }), /差分/);
  const revoked = new AbortController();
  revoked.abort();
  await assert.rejects(gmtradeOwnerChanges(account, history, {
    signal: revoked.signal, fetcher: async () => payload(priced),
  }), { name: 'AbortError' });
});

test('GMTrade refresh never skips an unverified close when a later position can be imported', async () => {
  const history = { nativePositions: [await nativeTrade(priced)] };
  const open = record(6, 1, 0, 1, 100), close = record(7, 2, 1, 0, 99);
  const latest = [record(8, 1, 0, 1, 100), record(9, 2, 1, 0, 105)];
  const refresh = middle => gmtradeOwnerChanges(account, history, {
    fetcher: async () => payload([...priced, ...middle, ...latest]),
  });
  assert.equal((await refresh([open, close])).events.length, 4);
  await assert.rejects(refresh([open, { ...close, afterSizeInUsd: '1' }]), /差分/);
  await assert.rejects(refresh([open]), /差分/);
  // The other address can legitimately be holding an open position.
  assert.equal((await refresh([{ ...open, position: store }])).events.length, 2);
});

test('GMTrade refresh rejects a replacement lifecycle interleaved into a saved position', async () => {
  const [open, close] = [record(1, 1, 0, 1, 100), record(4, 2, 1, 0, 102)];
  const history = { nativePositions: [await nativeTrade([open, close])] };
  const interleaved = [record(2, 2, 1, 0, 99), record(3, 1, 0, 1, 101)];
  const refresh = extra => gmtradeOwnerChanges(account, history, {
    fetcher: async () => payload([open, ...extra, close, record(5, 1, 0, 1, 100), record(6, 2, 1, 0, 95)]),
  });
  await assert.rejects(refresh(interleaved), /差分/);
  assert.equal((await refresh(interleaved.map(e => ({ ...e, position: store })))).events.length, 2);
});

test('GMTrade checks for a changed opening even when the saved opening is just outside the last page', async () => {
  const closed = [record(1, 1, 0, 1, 100), record(4, 2, 1, 0, 102)];
  const page = Array.from({ length: 100 }, (_, i) => i % 2
    ? record(i + 3, 2, 1, 0, 102) : record(i + 3, 1, 0, 1, 100));
  const history = { nativePositions: [await nativeTrade(closed), await nativeTrade(page.slice(2, 4))] };
  const refresh = rows => gmtradeOwnerChanges(account, history, { fetcher: async () => payload(rows) });
  await assert.rejects(refresh(page), /差分/);
  assert.equal((await refresh(page.with(0, { ...page[0], position: store }))).events.length, 96);
});

test('GMTrade incremental preview excludes the boundary, and invalidates on another save before import', async t => {
  const history = { revision: 'A', nativePositions: [await nativeTrade(priced)] };
  let saved;
  const { address, controls, save, status, result } = mount(t, async batch => { saved = batch; }, () => history);
  const changes = controls.find(c => c.textContent === '新しい決済を照会');
  address.oninput();
  assert.equal(changes.hidden, false);
  globalThis.fetch.mock.mockImplementation(async () => payload([...priced, record(6, 1, 0, 1, 100), record(7, 2, 1, 0, 105)]));
  await changes.onclick();
  assert.match(result.textContent, /前回の決済以降/);
  assert.equal(save.hidden, false);
  assert.equal(saved, undefined);
  history.revision = 'B';
  await save.onclick();
  assert.match(status.textContent, /差分/);
  assert.equal(saved, undefined);
  await changes.onclick();
  await save.onclick();
  assert.equal(saved.positions.length, 1);
  assert.equal(saved.positions[0].events.at(-1).slot, 7);
  address.value = position;
  address.oninput();
  assert.equal(changes.hidden, true);
  assert.equal(save.hidden, true);
});

test('native cash ties the original GMTrade charges to per-atom collateral oracle prices, excluding unreceived claims', async () => {
  const capture = await nativeTrade(priced.map(r => ({ ...r, marketToken:'BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW',
    flags:String(Number(r.flags) | 2), feesClaimableFundingFeeLongTokenAmount:'7' })));
  const ledger = nativeCashPostings(capture);
  const fee = ledger.find(r => r.kind === 'tradeFee');
  assert.deepEqual([fee.sourceId, fee.postedAt, fee.currency, fee.decimals, fee.sourceAmount, fee.originalAmount, fee.usdAmount],
    [priced[0].id, capture.events[0].time, 'WSOL', 9, '350', '-0.00000035', '-0.0000378']);
  assert.deepEqual([fee.conversion.kind, fee.conversion.market, fee.conversion.rate, fee.conversion.time],
    ['observed', capture.market, '108', fee.postedAt]);
  assert.deepEqual(ledger.slice(0,4).map(r => r.kind), ['tradeFee','liquidation','borrow','funding']);
  const paid = ledger.filter(r => r.kind !== 'realized' && !r.reason);
  assert.equal(cashText(paid.reduce((total, r) => total + cashDecimal(r.usdAmount),0n)), '-0.00054');
  const claim = ledger.find(r => r.reason === 'unverified_claim');
  assert.deepEqual([claim.sourceAmount, claim.originalAmount, claim.usdAmount, claim.postedAt], ['7',null,null,null]);
  const gap = nativeCashPostings(await nativeTrade(priced.with(0,{...priced[0],pricesShortMax:null}))).find(r => r.kind === 'borrow');
  assert.equal(gap.originalAmount, '-0.0004');
  assert.equal(gap.usdAmount, null);
  assert.equal(gap.conversion.kind, 'missing');
  assert.deepEqual(nativeCashPostings({...capture, historySource:'file'}).filter(r => r.usdAmount != null), []);
});
