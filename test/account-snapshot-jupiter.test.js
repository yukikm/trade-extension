import test from 'node:test';
import assert from 'node:assert/strict';
import { loadSnapshot } from '../extension/account-snapshot-jupiter.js';
import { jupiterMints } from '../extension/markets.js';

const account = '11111111111111111111111111111111', now = 1_795_000_000_000;
const scope = { account, symbol: 'SOL', subaccount: 0, pdaIndex: 0, now };
const id = 'TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA';
const leg = { asset: 'SOL', assetMint: jupiterMints.SOL, positionPubkey: id, side: 'long', createdTime: now / 1000 - 5,
  updatedTime: now / 1000 - 2, sizeUsd: '100000001', entryPriceUsd: '99000000', tpslRequests: [] };
const limit = { executed: false, marketMint: jupiterMints.SOL, positionPubkey: id, positionRequestPubkey: jupiterMints.BTC,
  sizeUsdDelta: '35000000', side: 'long' };
const trigger = { requestType: 'sl', entirePosition: true, positionRequestPubkey: jupiterMints.ETH };
function lookup({ positions = [leg], orders = [limit], alter, flags = {}, scopePatch } = {}) {
  const reads = new Map();
  const fetcher = async (url, options) => {
    assert.equal(url.searchParams.get('walletAddress'), account);
    assert.equal(options.credentials, 'omit');
    const path = url.pathname;
    const list = structuredClone(path === '/v2/positions' ? positions : orders);
    const body = { dataList: list, count: list.length };
    const n = (reads.get(path) ?? 0) + 1;
    reads.set(path, n);
    alter?.(body, path, n);
    return Response.json(body, flags);
  };
  return loadSnapshot({ ...scope, ...scopePatch, fetcher });
}

test('Jupiter preserves USD size, both hedged PDAs, full-close trigger and limit exposure', async () => {
  const result = await lookup({ positions: [{ ...leg, tpslRequests: [trigger] },
    { ...leg, positionPubkey: jupiterMints.SOL, side: 'short' }] });
  assert.equal(result.complete, true);
  assert.equal(result.mode, 'hedge');
  assert.deepEqual(result.positions.map(p => p.side).sort(), ['long', 'short']);
  assert.deepEqual(result.positions.map(p => [p.quantity, p.unit, p.basis]), [['100.000001', 'USD', '99'], ['100.000001', 'USD', '99']]);
  assert.deepEqual(result.orders.map(o => [o.side, o.remaining, o.reduceOnly, o.targetPositionId]).sort(),
    [['buy', '35', false, id], ['sell', '100.000001', true, id]]);
  assert.deepEqual((await lookup({ positions: [], orders: [] })).positions, []);
  assert.equal((await lookup({ positions: [], orders: [] })).complete, true);
});

test('Jupiter rejects partial pages, wrong wallet or mint, unknown units, unsupported scopes and concurrent updates', async () => {
  for (const params of [
    { alter: b => b.count++ }, { alter: b => { b.has_more = true; } }, { flags: { status: 206 } },
    { flags: { headers: { 'Content-Range': 'items 0-0/2' } } }, { positions: [{ ...leg, owner: id }] },
    { positions: [{ ...leg, asset: 'BTC' }] }, { positions: [{ ...leg, sizeUsd: '0.1' }] },
    { positions: [{ ...leg, tpslRequests: undefined }] }, { positions: [leg, leg] }, { orders: [limit, limit] },
    { orders: [{ ...limit, executed: undefined }] }, { orders: [{ ...limit, positionPubkey: id, side: 'short' }] },
    { positions: [{ ...leg, tpslRequests: [{ ...trigger, entirePosition: false, sizePercentage: '15' }] }] },
    { scopePatch: { subaccount: 1 } }, { scopePatch: { marketId: jupiterMints.BTC } },
    { alter: (b, path, n) => { if (path === '/v2/orders/limit' && n === 2) b.dataList[0].sizeUsdDelta = '36000000'; } },
  ]) assert.equal((await lookup(params)).complete, false);
});
