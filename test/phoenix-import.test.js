import test from 'node:test';
import { nativeCashPostings } from '../extension/native-cash-postings.js';
import { decimal as cashDecimal, textAmount as cashText } from '../extension/decimal.js';
import assert from 'node:assert/strict';
import { loadPhoenixPositions, phoenixTrades } from '../extension/account.js';
import { phoenixImport } from '../extension/phoenix-import.js';
import { closedBy } from '../extension/review.js';
import { summarizeTrades } from '../extension/similar-trades.js';
import { replayExit } from '../extension/exit-replay.js';

const account = '1'.repeat(32), index = 2;
const key = slot => ({ slot, slotIndex: 2, eventIndex: 0 });
const iso = n => `2026-12-04T00:0${n}:00.000003Z`;
const summary = {
  userPubkey: account, traderPdaIndex: index, subaccountIndex: 1, positionId: 'position A',
  marketSymbol: 'SOL', side: 'short', status: 'closed', complete: true,
  openedAt: iso(1), closedAt: iso(4), openKey: key(1), closeKey: key(4),
  entrySize: '3', exitSize: '3', avgEntryPrice: '99.66666667', avgExitPrice: '100.33333333',
  fees: '0.14', fundingPayment: '0.14', realizedPnl: '-2', netPnl: '-2',
};
const fills = [
  ['open','2','100','-2','0.10','0.04','0'],
  ['increase','1','99','-3','-0.01','0.1','0'],
  ['reduce','2','100.5','-1','0.03','0','-1.67'],
  ['close','1','100','0','0.02','0','-0.33'],
].map(([action,size,price,sizeAfter,fees,funding,realizedPnl],i) =>
  ({action,size,price,sizeAfter,fees,funding,realizedPnl,...key(i+1),timestamp:iso(i+1)}));
const page = (data, nextCursor = null) => Response.json({data, nextCursor, hasMore: !!nextCursor});
const load = (...patches) => loadPhoenixPositions(account, index, {
  fetcher: async () => page(patches.map(patch => ({...summary, ...patch}))),
});
const one = async (trades, patch = {}) => phoenixImport(account, index, await load(patch), {
  fetcher: async () => page(trades),
});

test('Phoenix stores verified signed fill legs, settlement and exact times without synthetic funding events', async () => {
  const rows = await load({}), progress = [], urls = [];
  const { positions: [p], excluded } = await phoenixImport(account, index, rows, {
    onProgress: (done,total) => progress.push([done,total]),
    fetcher: async (url, init) => {
      assert.equal(init.credentials, 'omit');
      urls.push(url);
      return url.searchParams.has('cursor') ? page([fills[1],fills[0]]) : page([fills[3],fills[2]], 'back');
    },
  });
  assert.equal(excluded, 0);
  assert.deepEqual(progress, [[1,1]]);
  assert.equal(urls.length, 2);
  assert.equal(urls[0].pathname, '/v1/users/' + account + '/positions/position%20A/trades');
  assert.equal(urls[1].searchParams.get('traderPdaIndex'), '2');
  assert.equal(urls[1].searchParams.get('cursor'), 'back');
  assert.equal(p.native, true);
  assert.equal(p.account, account);
  assert.equal(p.subaccount, 'PDA 2 / 1');
  assert.deepEqual(JSON.parse(p.id), ['native','phoenix',account,p.subaccount,summary.positionId]);
  assert.equal(p.nativeId, summary.positionId);
  assert.deepEqual(p.events.map(e => e.action), ['新規','増玉','部分決済','決済']);
  assert.deepEqual(p.events.map(e => e.side), ['sell','sell','buy','buy']);
  assert.deepEqual(p.events.map(e => e.id), ['1/2/0','2/2/0','3/2/0','4/2/0']);
  assert.ok(p.events.every(e => !e.orderId && e.type === 'fill' && e.subMs === '003'));
  assert.equal(p.entryQty, 3);
  assert.equal(p.exitQty, 3);
  assert.equal(p.openedAfterMs, true);
  assert.equal(closedBy(p, p.closedAt), false);
  assert.equal(p.feesExact, '0.14');
  assert.equal(p.fundingExact, '-0.14');
  assert.equal(p.costExact, '0');
  assert.equal(p.grossExact, '-2');
  assert.equal(p.netExact, '-2');
  assert.deepEqual(JSON.parse(JSON.stringify(p)), p);
  assert.equal(summarizeTrades([p]).exact.total, '-2');
  assert.equal(replayExit({position:p, venue:'phoenix', holdMinutes:15, asOf:p.closedAt + 3600000}).missingExitBarAt,
    Date.parse('2026-12-04T00:20:00Z'));
});

test('Phoenix non-SOL and long positions also import, with funding payments counted as costs', async () => {
  const trades = fills.map((f, i) => ({
    ...f, sizeAfter: String(-Number(f.sizeAfter)), funding: i === 1 ? '-0.4' : '0',
    realizedPnl: String(-Number(f.realizedPnl)),
  }));
  const { positions:[p] } = await one(trades, {
    marketSymbol:'ETH', side:'long', fundingPayment:'-0.4', realizedPnl:'2', netPnl:'1.46',
  });
  assert.equal(p.symbol, 'ETH');
  assert.equal(p.side, 'long');
  assert.equal(p.events[0].side, 'buy');
  assert.equal(p.costExact, '0.54');
  assert.equal(p.fundingExact, '0.4');
  assert.equal(p.netExact, '1.46');
  const { positions:[mixed] } = await one(fills, { marketSymbol:'kTEST' });
  assert.equal(mixed.symbol, 'kTEST');
  assert.ok(mixed.events.every(e => e.symbol === 'kTEST'));
});

test('Phoenix excludes incomplete, mismatched, or conflicting ledgers instead of recording a close', async () => {
  const excluded = {positions: [], excluded: 1};
  for (const patch of [
    { complete:false }, { closeKey:key(5) }, { netPnl:'-2.000000000000000001' }, { exitSize:'2.999999999999999999' },
    { openedAt:iso(1).replace('003Z','004Z') }, { fundingPayment:'0.15', netPnl:'-1.99' },
    { realizedPnl:'-3', netPnl:'-3' },
    { avgEntryPrice:'100.000000000000000001' }, { avgExitPrice:'98' },
  ]) assert.deepEqual(await one(fills, patch), excluded);
  for (const patch of [
    { sizeAfter:'-0.999999999999999999' }, { funding:'0.000000000000000001' },
    { fees:'0.030000000000000001' }, { action:'increase' }, { realizedPnl:'-1.669999999999999999' },
    { realizedPnl:undefined },
  ]) assert.deepEqual(await one(fills.map((f,i) => i === 2 ? {...f,...patch} : f)), excluded);
  assert.deepEqual(await one(fills.map((f,i) => ({...f, funding: i === 3 ? '0.14' : '0'}))), excluded);
  const old = fills.map(({realizedPnl,...rest}) => rest);
  assert.equal((await one(old)).positions.length, 1);
  assert.deepEqual(await one(old.map((f,i) => i === 0 ? {...f,price:'99'} : f)), excluded);
});

test('Phoenix checks the reported peak against the largest absolute residual, even after a reduction', async () => {
  const legs = [
    ['open', '2', '-2'], ['reduce', '1', '-1'], ['increase', '1', '-2'], ['close', '2', '0'],
  ].map(([action, size, sizeAfter], i) => ({ ...fills[i], action, size, sizeAfter, price:'100', realizedPnl:'0' }));
  const patch = { avgEntryPrice:'100', avgExitPrice:'100', realizedPnl:'0', netPnl:'0' };
  assert.equal((await one(legs, { ...patch, peakSize:'2' })).positions.length, 1);
  for (const peakSize of ['3', '2.000000000000000001', '-2'])
    assert.deepEqual(await one(legs, { ...patch, peakSize }), { positions:[], excluded:1 });
  await assert.rejects(one(legs, { ...patch, peakSize:'invalid' }), /最大保有数量/);
});

test('Phoenix reconciles signed quote values and does not realize P&L while adding exposure', async () => {
  const valued = fills.map((f, i) => ({...f, value:['200','99','201','100'][i]}));
  assert.equal((await one(valued)).positions.length, 1);
  // An average trade price may be rounded. Use the venue's quote when present.
  assert.equal((await one(valued.map((t, i) => i === 0 ? {...t, price:'100.00000001'} : t))).positions.length, 1);
  const excluded = { positions:[], excluded:1 };
  assert.deepEqual(await one(valued.with(0, { ...valued[0], price: '150' })), excluded);
  assert.deepEqual(await one(fills.with(2, { ...fills[2], price: '500' })), excluded);
  assert.equal((await one(fills.with(0, { ...fills[0], price: '100.00000001' }))).positions.length, 1);
  for (const value of ['201.000000000000000001', undefined])
    assert.deepEqual(await one(valued.map((t,i) => i === 2 ? {...t, value} : t)), excluded);
  const misplaced = fills.map((t,i) => ({...t, realizedPnl:['0','-0.5','-1.17','-0.33'][i]}));
  assert.deepEqual(await one(misplaced), excluded);
  const opposite = fills.map((t,i) => ({...t, realizedPnl:['0','0','1.67','0.33'][i]}));
  assert.deepEqual(await one(opposite, { realizedPnl:'2', netPnl:'2' }), excluded);
  for (const field of ['size', 'price', 'sizeAfter', 'fees', 'funding', 'realizedPnl', 'value'])
    await assert.rejects(one(valued.map((t,i) => i === 0 ? {...t, [field]:[t[field]]} : t)));
});

test('Phoenix chooses the latest 100 closes by chain order when timestamps coincide', async () => {
  const rows = await load(...Array.from({length:101}, (_,i) => ({
    positionId:String(i), closeKey:{ slot:4 + Math.floor(i/50), slotIndex:Math.floor(i/5) % 10, eventIndex:i % 5 },
  })));
  assert.deepEqual(rows.slice(0,100).map(p => p.id), Array.from({length:100}, (_,i) => String(100-i)));
});

test('Phoenix import checks the account, PDA, position and transport before accepting any batch', async () => {
  const rows = await load({});
  for (const patch of [{ marketSymbol:' SOL' }, { positionId:'id ' }, { entrySize:['3'] },
    { exitSize:'3.0000000000000000000000000000001' }])
    await assert.rejects(load(patch));
  for (const data of [[...rows,...rows], [{...rows[0],account:'different'}], [{...rows[0],traderPdaIndex:0}]]) {
    await assert.rejects(phoenixImport(account, index, data, {fetcher: () => assert.fail()}), /照合/);
  }
  for (const fetcher of [
    async () => Response.json({data:fills, hasMore:false}, {status:206}),
    async () => Response.json({data:fills, hasMore:false}, {headers:{'content-range':'bytes 0-2/9'}}),
    async () => page(fills.concat(fills[0])), async () => page(fills, 'repeated'),
    async () => page(fills.map(t => ({...t, positionId:'other'}))),
    async () => page(fills.map(t => ({...t, subaccountIndex:0}))),
    async () => page(fills.map(t => ({...t, marketSymbol:'ETH'}))),
  ]) await assert.rejects(phoenixImport(account, index, rows, {fetcher}));
  await assert.rejects(phoenixTrades(account, index, '..', {fetcher: () => assert.fail()}), /ID/);
});

test('Phoenix import bounds concurrency, skips incomplete requests and preserves summary order', async () => {
  const rows = await load(...Array.from({length:6}, (_,i) => ({
    positionId:String(i), subaccountIndex:i, complete:i !== 3,
  })));
  const calls = [], progress = [];
  let active = 0, peak = 0;
  const result = await phoenixImport(account, index, rows, {
    fetcher: async url => {
      const id = url.pathname.split('/').at(-2);
      calls.push(id);
      peak = Math.max(peak, ++active);
      await new Promise(resolve => setTimeout(resolve, id === '0' ? 12 : 1));
      active--;
      return page(id === '4' ? fills.slice(1) : fills);
    },
    onProgress: done => progress.push(done),
  });
  assert.equal(peak, 2);
  assert.ok(!calls.includes('3'));
  assert.deepEqual(progress, [1,2,3,4,5,6]);
  assert.equal(result.excluded, 2);
  assert.deepEqual(result.positions.map(p => p.nativeId), ['0','1','2','5']);
});

test('Phoenix abort during a fill request cancels in-flight reads and never starts the remaining ones', async () => {
  const rows = await load(...[0,1,2].map(i => ({positionId:String(i), subaccountIndex:i})));
  const controller = new AbortController(), signals = [];
  const result = phoenixImport(account, index, rows, {
    signal: controller.signal, fetcher: async (_, {signal}) => {
      signals.push(signal);
      await new Promise(resolve => signal.addEventListener('abort',resolve,{once:true}));
      return page(fills);
    },
  });
  controller.abort();
  await assert.rejects(result, {name:'AbortError'});
  assert.equal(signals.length, 2);
  assert.ok(signals.every(signal => signal.aborted));
});

test('Phoenix rejects duplicate lifecycles and contradictory sequence within one PDA, subaccount and market', async () => {
  const { checkPhoenixOverlap } = await import('../extension/phoenix-overlap.js');
  const { positions:[p] } = await one(fills);
  const repeat = { ...p, nativeId: 'copy' };
  assert.throws(() => checkPhoenixOverlap([p,repeat]), /重複/);
  assert.throws(() => checkPhoenixOverlap([{...p,events:[p.events[0],p.events[0]]}]), /重複/);
  const rows = await load({}, {positionId:'copy'});
  await assert.rejects(phoenixImport(account,index,rows,{fetcher:async()=>page(fills)}), /重複/);
  for (const patch of [{subaccount:'PDA 3 / 1'}, {subaccount:'PDA 2 / 0'}, {account:'other'}, {symbol:'ETH'}]) {
    const positions = [p, {...repeat,...patch}];
    assert.equal(checkPhoenixOverlap(positions), positions);
  }
  const another = { ...repeat, events: p.events.map((e,i) => ({...e, id:`${i+5}/2/0`})) };
  assert.throws(() => checkPhoenixOverlap([p,another]), /重複/);
  const simultaneous = { ...another, events: another.events.map(e => ({...e, time:p.closedAt})) };
  assert.doesNotThrow(() => checkPhoenixOverlap([simultaneous,p]));
});

test('Phoenix permits only matching reversal legs on a shared trade key', async () => {
  const { checkPhoenixOverlap } = await import('../extension/phoenix-overlap.js');
  const { positions:[p] } = await one(fills, {reversedInto:'next'});
  const open = {...p.events.at(-1), action:'新規', quantity:'0.5', fee:'0.01'};
  const close = {...open,id:'5/2/0',action:'決済',side:'sell'};
  const next = {...p, nativeId:'next', reversedFrom:p.nativeId, reversedInto:null, side:'long', events:[open,close]};
  assert.doesNotThrow(() => checkPhoenixOverlap([next,p]));
  for (const patch of [{reversedFrom:'other'}, {reversedFrom:null}, {side:p.side}])
    assert.throws(() => checkPhoenixOverlap([p,{...next,...patch}]), /重複/);
  for (const patch of [{price:'101'}, {side:'sell'}, {subMs:'001'}, {action:'増玉'}])
    assert.throws(() => checkPhoenixOverlap([p,{...next,events:[{...open,...patch},close]}]), /重複/);
});

test('Phoenix checks known reversal partners across imports and allows a partner outside the loaded range', async () => {
  const { mergeNativePositions } = await import('../extension/native-history.js');
  const { positions:[p] } = await one(fills, { reversedInto:'next' });
  const shifted = fills.map((f,i) => ({...f, ...key(i+5), timestamp:iso(i+5)}));
  const { positions:[next] } = await one(shifted, {
    positionId:'next', openedAt:iso(5), closedAt:iso(8), openKey:key(5), closeKey:key(8), reversedFrom:p.nativeId,
  });
  assert.deepEqual(mergeNativePositions([], [p], 'phoenix'), [p]);
  assert.deepEqual(mergeNativePositions([], [next], 'phoenix'), [next]);
  assert.throws(() => mergeNativePositions([p], [next], 'phoenix'), /重複/);
  assert.throws(() => mergeNativePositions([{...p, reversedInto:null}], [next], 'phoenix'), /重複/);
  assert.throws(() => mergeNativePositions([p], [{...next, reversedFrom:null}], 'phoenix'), /重複/);
  await assert.rejects(one(fills, { reversedFrom:summary.positionId }), /重複/);
});

test('Phoenix updates reverify the overlap and any changed summary, reusing only identical saved detail', async () => {
  const newer = { positionId: 'recent', openedAt: iso(5), closedAt: iso(8), openKey: key(5), closeKey: key(8) };
  const rows = await load({}, newer);
  const recent = fills.map((f, i) => ({...f, ...key(i + 5), timestamp:iso(i + 5)}));
  const calls = [];
  const fetcher = async url => {
    const id = decodeURIComponent(url.pathname.split('/').at(-2));
    calls.push(id);
    return page(id === 'recent' ? recent : fills);
  };
  const initial = await phoenixImport(account, index, rows, { fetcher });
  const saved = JSON.parse(JSON.stringify(initial.positions));
  const check = async (source, input, expected) => {
    calls.length = 0;
    const result = await phoenixImport(account, index, input, { fetcher, saved: source });
    assert.deepEqual(calls.sort(), expected ? ['recent'] : ['position A', 'recent']);
    assert.equal(result.reused, expected);
    assert.equal(result.excluded, 0);
  };
  const localized = rows.map(p => ({ ...p, title: 'Other language', lines: [] }));
  await check(saved, localized, 1);
  await check(saved, await load({ peakSize: '3' }, newer), 0);
  await check(saved.map(({ phoenixSummaryHash, ...rest }) => rest), rows, 0);
  const changed = structuredClone(saved);
  changed[1].events[0].fee = '0.09';
  await check(changed, rows, 0);
  await assert.rejects(phoenixImport(account, index, await load({ complete: false }, newer), { fetcher, saved }));
  await assert.rejects(phoenixImport(account, index, rows, { fetcher: async () => page([]), saved }));
  await check(saved.map(p => ({ ...p, id: p.id + 'other' })), rows, 0);
});

test('Phoenix updates reject missing saved closes within the selected wallet and PDA range', async () => {
  const { positions: saved } = await one(fills);
  const recent = await load({ positionId: 'recent', openedAt: iso(5), closedAt: iso(8),
    openKey: key(5), closeKey: key(8) });
  const fetcher = async () => page(fills.map((f, i) => ({ ...f, ...key(i + 5), timestamp: iso(i + 5) })));
  await assert.rejects(phoenixImport(account, index, recent, { saved, fetcher }), /差分/);
  // A limited selection may omit an older close. A missing newer close
  // cannot be explained by the same cutoff.
  const latest = await phoenixImport(account, index, recent, { saved, fetcher, limited: true });
  assert.equal(latest.positions.length, 1);
  await assert.rejects(phoenixImport(account, index, await load({}), {
    saved: latest.positions, fetcher: async () => page(fills), limited: true,
  }), /差分/);
  const unrelated = [{ ...saved[0], account: 'other' }, { ...saved[0], subaccount: 'PDA 20 / 1' }];
  assert.equal((await phoenixImport(account, index, recent, { saved: unrelated, fetcher })).positions.length, 1);
});

test('Phoenix cash keeps exact reduced-leg P&L, rebates and funding with unknown posting times', async () => {
  const {positions:[p]} = await one(fills);
  const postings = nativeCashPostings(p);
  const pnl = postings.filter(r => r.kind === 'realized');
  assert.deepEqual(pnl.map(r => [r.sourceId,r.usdAmount,r.postedAt,r.subMs]),[
    ['3/2/0','-1.67',p.events[2].time,'003'],['4/2/0','-0.33',p.events[3].time,'003']]);
  const rebate = postings.find(r => r.kind === 'rebate');
  assert.deepEqual([rebate.sourceId,rebate.currency,rebate.originalAmount,rebate.conversion.kind],['2/2/0','USDC','0.01','fixed']);
  assert.deepEqual(postings.filter(r=>r.kind === 'funding').map(r=>[r.sourceId,r.originalAmount,r.postedAt,r.intervalEnd]),[
    ['1/2/0','0.04',null,p.events[1].time],['2/2/0','0.1',null,p.events[2].time]]);
  assert.equal(cashText(postings.reduce((sum,r)=>sum+cashDecimal(r.usdAmount),0n)),p.netExact);
  const legacy = {...p,events:p.events.map(({reportedRealizedPnl,intervalFunding,...event})=>event)};
  const pending = nativeCashPostings(legacy).filter(r=>r.kind==='realized' || r.kind==='funding');
  assert.deepEqual(pending.map(r=>[r.sourceId,r.originalAmount,r.postedAt]),[[p.nativeId,'-2',null],[p.nativeId,'0.14',null]]);
});

test('Phoenix keeps both allocated parts of a reversing fill on their own verified positions', async () => {
  const newId = 'next-long';
  const next = { positionId:newId, reversedFrom:summary.positionId, side:'long', openedAt:iso(4), closedAt:iso(5),
    openKey:key(4),closeKey:key(5),entrySize:'2',exitSize:'2',avgEntryPrice:'100',avgExitPrice:'101',
    fees:'0.07',fundingPayment:'0',realizedPnl:'2',netPnl:'1.93' };
  const newFills = [
    {...key(4),timestamp:iso(4),action:'open',size:'2',price:'100',sizeAfter:'2',fees:'0.04',funding:'0',realizedPnl:'0'},
    {...key(5),timestamp:iso(5),action:'close',size:'2',price:'101',sizeAfter:'0',fees:'0.03',funding:'0',realizedPnl:'2'},
  ];
  const summaryRows = await load({reversedInto:newId},next);
  const {positions} = await phoenixImport(account,index,summaryRows,{
    fetcher:async url => page(url.pathname.includes(newId) ? newFills : fills),
  });
  assert.equal(positions.length,2);
  const fees = positions.flatMap(nativeCashPostings).filter(r => r.kind === 'tradeFee' && r.sourceId === '4/2/0');
  assert.equal(new Set(fees.map(row => row.part)).size,2);
  assert.deepEqual(fees.map(r => r.originalAmount).sort(),['-0.02','-0.04']);
  assert.equal(cashText(fees.reduce((sum,row) => sum + cashDecimal(row.usdAmount),0n)),'-0.06');
});
