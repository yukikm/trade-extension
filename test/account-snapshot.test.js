import test from 'node:test';
import assert from 'node:assert/strict';
import { createSnapshotService, consistentGuardPosition, snapshotMarketId } from '../extension/account-snapshot.js';

const account = '11111111111111111111111111111111', symbol = 'SOL';
const scope = { tabId: 1, documentId: 'one', venue: 'pacifica', symbol, account };
const empty = { complete: true, positions: [], orders: [], mode: 'net', source: 'fixture' };
test('a complete empty snapshot is available only to its verified account, document, market and time window', async () => {
  let now = 200, calls = [];
  const service = createSnapshotService({ clock: () => now, load: async input => {
    assert.equal(input.marketId, 'SOL');
    assert.equal(input.pdaIndex, 0);
    assert.equal(input.subaccount, 0);
    return empty;
  } });
  const row = await service.read(scope, async mode => { calls.push(mode); return true; });
  assert.deepEqual(calls, ['check', 'watch']);
  assert.equal(service.current(1, 'one', 'pacifica', symbol, account), row);
  for (const args of [[2, 'one', 'pacifica', symbol, account], [1, 'two', 'pacifica', symbol, account],
    [1, 'one', 'pacifica', 'BTC', account], [1, 'one', 'bulk', symbol, account], [1, 'one', 'pacifica', symbol, 'other']])
    assert.equal(service.current(...args), null);
  now = row.validUntil;
  assert.equal(service.current(1, 'one', 'pacifica', symbol, account), null);
});

test('revoked consent, changed account during fetch, overlapping generations and cross-tab invalidation discard old state', async () => {
  let releases = [], reads = 0;
  const service = createSnapshotService({ load: () => { reads++; return new Promise(resolve => releases.push(resolve)); } });
  await assert.rejects(service.read(scope, () => false), /account_changed/);
  await assert.rejects(service.read({ ...scope, subaccount: 1 }, () => true), /unsupported_account/);
  assert.equal(reads, 0);
  const first = service.read(scope, () => true);
  await Promise.resolve();
  const second = service.read(scope, mode => mode === 'check');
  await Promise.resolve();
  const other = service.read({ ...scope, tabId: 2 }, () => true);
  await Promise.resolve();
  releases[0](empty);
  await assert.rejects(first, /account_changed/);
  releases[1](empty);
  await assert.rejects(second, /account_changed/);
  service.invalidate('pacifica', account);
  releases[2](empty);
  await assert.rejects(other, /account_changed/);
});
test('verified market scopes and guard comparison keep orders, missing and hedge positions distinct', () => {
  assert.match(snapshotMarketId('gmtrade', 'SOL'), /^6UU9s/);
  assert.match(snapshotMarketId('jupiter', 'SOL'), /^So111/);
  assert.equal(snapshotMarketId('bulk', 'BTC'), 'BTC-USD');
  assert.equal(snapshotMarketId('bulk', '1000PEPE'), '1000PEPE-USD');
  assert.equal(snapshotMarketId('pacifica', 'HYPE'), 'HYPE');
  assert.equal(snapshotMarketId('phoenix', 'NEW.V2'), 'NEW.V2');
  assert.equal(snapshotMarketId('bulk', 'HYPE-USD'), null);
  for (const venue of ['gmtrade', 'jupiter']) assert.equal(snapshotMarketId(venue, 'HYPE'), null);
  const base = { ...empty, symbol, positions: [{ side: 'short', quantity: '2.500', unit: symbol }] };
  assert.equal(consistentGuardPosition(base, '-2.50'), true);
  assert.equal(consistentGuardPosition({ ...empty, symbol }, '0'), true);
  for (const data of [{ ...base, complete: false }, { ...base, mode: 'hedge' },
    { ...base, positions: [{ side: 'short', quantity: '2.50', unit: 'USD' }] },
    { ...base, orders: [{ remaining: '0.1' }] }, { ...base, positions: [...base.positions, ...base.positions] }])
    assert.equal(consistentGuardPosition(data, '-2.5'), false);
});
