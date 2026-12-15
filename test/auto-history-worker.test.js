import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAutoHistory } from '../extension/auto-history-worker.js';

function setup(fetcher) {
  const calls = [];
  const settings = { account: '1'.repeat(32), enabled: true, indexer: false, time: 0 };
  const result = { rows: [{ time: 123, kind: 'close', price: 110 }], count: 1 };
  const worker = createAutoHistory({
    fetcher,
    identify: () => settings.account, enabled: () => settings.enabled, indexer: () => settings.indexer,
    fence: () => settings.erasure, clock: () => settings.time,
    load: async args => {
      calls.push(args);
      if (settings.fail) throw Error('upstream');
      await settings.delay;
      return result;
    },
  });
  const sender = { tab: { id: 5 }, documentId: 'one' };
  const route = { venue: 'bulk', symbol: 'SOL' };
  const read = token => worker.read(sender, null, route, token);
  return { settings, calls, result, read, worker, route, sender };
}

const time = Date.UTC(2025,10,10);
const evidence = {symbol:'ZEC', side:'long', action:'close', price:110, quantity:2, times:[time]};
const fills = account => Response.json({
  page:{coverage:'complete',startSlot:1,endSlot:2,asOfSlot:2,hasMore:false},
  data:[{symbol:'ZEC-USD',iso:false,slot:1,sequence:2,timestamp:String(BigInt(time)*1_000_000n),
    maker:account,isBuy:false,price:110,amount:2,fee:0,reasonCode:0}],
});

test('BULK row time uses an existing chart account, even for a fill in another market', async () => {
  let requests = 0;
  const {worker,settings,sender,route,read} = setup((_,init) => {
    requests++;
    assert.equal(JSON.parse(init.body).user,settings.account);
    return fills(settings.account);
  });
  const resolve = () => worker.resolveBulkTime(sender,null,route,evidence);
  assert.equal(await resolve(),null);
  await read();
  assert.equal(await worker.resolveBulkTime({...sender,documentId:'other'},null,route,evidence),null);
  assert.equal(await worker.resolveBulkTime(sender,null,{...route,venue:'pacifica'},evidence),null);
  assert.equal(await worker.resolveBulkTime(sender,null,{...route,symbol:'ZEC'},evidence),null);
  settings.enabled = false;
  assert.equal(await resolve(),null);
  settings.enabled = true;
  settings.erasure = 'deleted';
  assert.equal(await resolve(),null);
  settings.erasure = null;
  assert.equal(requests,0);
  assert.deepEqual(await resolve(),{time});
  settings.account = '1'.repeat(31) + '2';
  assert.equal(await resolve(),null);
  assert.equal(requests,1);
});

test('BULK discards late time matches on account, preference, fence or document changes', async () => {
  for (const change of ['account','opt-out','fence','invalidate','navigation']) {
    const started = Promise.withResolvers(), response = Promise.withResolvers();
    const {worker,settings,sender,route,read} = setup((_,init) => {
      started.resolve(init.signal);
      return response.promise;
    });
    await read();
    const pending = worker.resolveBulkTime(sender,null,route,evidence);
    const signal = await started.promise, owner = settings.account;
    if (change === 'account') settings.account = null;
    if (change === 'opt-out') settings.enabled = false;
    if (change === 'fence') settings.erasure = 'erased';
    if (change === 'invalidate') worker.invalidate('bulk',owner);
    if (change === 'navigation') worker.forget(sender.tab.id);
    assert.equal(signal.aborted,['invalidate','navigation'].includes(change));
    response.resolve(fills(owner));
    assert.equal(await pending,null);
  }
});

test('auto view rechecks the account and document, coalesces lookups, and limits retries', async () => {
  const { settings, calls, read, result, sender, route } = setup();
  const { token } = await read();
  assert.equal(calls.length, 0);
  assert.ok(token);
  const [a, b] = await Promise.all([read(token), read(token)]);
  assert.deepEqual(a, { ...result, status: 'ready', suffix: '11111', checkedAt: 0 });
  assert.deepEqual(b, a);
  assert.deepEqual(await read(token), a);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].allMarkets, true);
  settings.time = 91_000;
  settings.fail = true;
  assert.deepEqual(await read(token), { status: 'error' });
  assert.deepEqual(await read(token), { status: 'error' });
  assert.equal(calls.length, 2);
  settings.fail = false;
  settings.time += 91_000;
  assert.equal((await read(token)).status, 'ready');
  sender.documentId = 'two';
  assert.equal((await read(token)).status, 'loading');
  route.symbol = 'BTC';
  const next = await read(token);
  assert.equal(next.status, 'loading');
  await read(next.token);
  assert.equal(calls.at(-1).symbol, 'BTC');
  settings.account = null;
  assert.deepEqual(await read(next.token), { status: 'waiting' });
});

test('no requests when disabled, unverified, missing permission, or erased', async () => {
  const { settings, calls, read, route } = setup();
  settings.enabled = false;
  assert.deepEqual(await read(), { status: 'off' });
  settings.enabled = true;
  route.venue = 'gmtrade';
  assert.deepEqual(await read(), { status: 'permission' });
  settings.indexer = true;
  settings.erasure = 'deleted';
  assert.deepEqual(await read((await read()).token), { status: 'erased' });
  settings.account = null;
  assert.deepEqual(await read(), { status: 'waiting' });
  assert.equal(calls.length, 0);
});

test('account switches, deletion, opt-out and navigation reject late previews', async () => {
  for (const change of ['account', 'erase', 'opt-out', 'close']) {
    const { worker, settings, read, calls } = setup();
    const { promise, resolve } = Promise.withResolvers();
    settings.delay = promise;
    const pending = read((await read()).token);
    await new Promise(done => setImmediate(done));
    assert.equal(calls.length, 1);
    if (change === 'account') settings.account = '1'.repeat(31) + '2';
    if (change === 'erase') worker.invalidate('bulk', settings.account);
    if (change === 'opt-out') settings.enabled = false;
    if (change === 'close') worker.forget(5);
    if (['erase','close'].includes(change)) assert.equal(calls[0].signal.aborted, true);
    resolve();
    assert.deepEqual(await pending, { status: 'waiting' });
  }
});

test('an ambiguous route never sends the address, and unmapped IDs never appear as zero fills', async () => {
  const { calls, read, route, result } = setup();
  route.symbol = null;
  assert.deepEqual(await read(), { status:'waiting' });
  assert.equal(calls.length, 0);
  route.symbol = 'TESTCOIN';
  result.unmapped = true;
  const { token } = await read();
  assert.deepEqual(await read(token), { status:'unmapped' });
  assert.deepEqual(await read(token), { status:'unmapped' });
  assert.equal(calls.length, 1);
});
