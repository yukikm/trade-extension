import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { loadSnapshot } from '../extension/account-snapshot-gmtrade.js';

const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const store = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const market = '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const btc = 'Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8';
const account = '11111111111111111111111111111112';
const legId = '11111111111111111111111111111113';
const orderId = '11111111111111111111111111111114';
const ms = 1_791_000_000_000;
const scale = 10n ** 20n;
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
function publicKeyBytes(key) {
  let n = 0n;
  for (const c of key) n = n * 58n + BigInt(alphabet.indexOf(c));
  return Buffer.from(n.toString(16).padStart(64, '0'), 'hex');
}
function uint128(buffer, offset, n) {
  buffer.writeBigUInt64LE(BigInt.asUintN(64, n), offset);
  buffer.writeBigUInt64LE(n >> 64n, offset + 8);
}

// Synthetic Solana account buffers from the published GMTrade Store IDL.
// Assemble the discriminator separately from the zero-copy struct, as Anchor does.
function record(kind, { marketId = market, id = kind === 'Position' ? legId : orderId, owner = account,
  bank = 900, side = 'long', action = 7, state = 0, pending = 0, version = 0 } = {}) {
  const isPos = kind === 'Position', body = Buffer.alloc(isPos ? 672 : 2464);
  const header = createHash('sha256').update('account:' + kind).digest().subarray(0, 8);
  body[0] = version;
  publicKeyBytes(owner).copy(body, isPos ? 48 : 80);
  publicKeyBytes(store).copy(body, isPos ? 2 : 16);
  publicKeyBytes(marketId).copy(body, isPos ? 80 : 520);
  if (isPos) {
    body[34] = side === 'long' ? 1 : 2;
    body.writeBigUInt64LE(BigInt(ms / 1000 - 8), 152);
    body.writeBigUInt64LE(BigInt(bank - 3), 160);
    uint128(body, 176, 2_000_000_000n);
    uint128(body, 208, 240n * scale);
  } else {
    body[1] = state;
    body[360] = pending;
    body.writeBigUInt64LE(BigInt(ms / 1000 - 1), 152);
    body.writeBigUInt64LE(BigInt(bank - 2), 160);
    const params = body.subarray(2096);
    params[0] = action;
    params[1] = side === 'long' ? 0 : 1;
    publicKeyBytes(legId).copy(params, 40);
    uint128(params, 80, 75n * scale + 1n);
  }
  return { pubkey: id, account: { owner: program, executable: false,
    data: [Buffer.concat([header, body]).toString('base64'), 'base64'] } };
}
async function snapshot({ positions = [], orders = [], tweak = value => value, scope = {}, status = 200 } = {}) {
  const marketId = scope.marketId || market;
  const fetcher = async (url, init) => {
    assert.equal(url, 'https://api.mainnet-beta.solana.com');
    assert.equal(init.credentials, 'omit');
    const calls = JSON.parse(init.body);
    assert.deepEqual(calls.map(c => c.method), ['getProgramAccounts', 'getProgramAccounts']);
    const replies = calls.map(({ id, params: [programId, options] }) => {
      assert.equal(programId, program);
      assert.equal(options.commitment, 'finalized');
      assert.equal(options.withContext, true);
      assert.deepEqual(options.filters.slice(1).map(f => f.memcmp),
        [ { offset: id === 1 ? 10 : 24, bytes: store },
          { offset: id === 1 ? 56 : 88, bytes: account },
          { offset: id === 1 ? 88 : 528, bytes: marketId } ]);
      return { jsonrpc: '2.0', id, result: { context: { slot: 900 }, value: id === 1 ? positions : orders } };
    });
    return Response.json(tweak(replies.reverse()), { status });
  };
  return loadSnapshot({ account, subaccount: 0, symbol: 'SOL', marketId, fetcher, now: ms, ...scope });
}

test('GMTrade scoped finalized scan binds hedge leg and pending order with independent amounts and slots', async () => {
  const result = await snapshot({ positions: [record('Position')], orders: [record('Order')] });
  assert.equal(result.complete, true);
  assert.equal(result.mode, 'hedge');
  assert.equal(result.sequence, 900);
  assert.deepEqual(result.positions, [{ id: legId, side: 'long', quantity: '2', unit: 'SOL', basis: '120',
    basisQuote: 'USD', entryNotionalUsd: '240', sequence: 897, updatedAt: ms - 8000 }]);
  assert.deepEqual(result.orders, [{ id: orderId, side: 'sell', remaining: '75.00000000000000000001',
    unit: 'USD', reduceOnly: true, targetPositionId: legId, sequence: 898, updatedAt: ms - 1000 }]);
  const shortAdd = await snapshot({ orders: [record('Order', { action: 6, side: 'short' })] });
  assert.equal(shortAdd.orders[0].side, 'sell');
  assert.equal(shortAdd.orders[0].reduceOnly, false);
  const atomic = await snapshot({ scope: { symbol: 'BTC', marketId: btc }, positions: [record('Position', { marketId: btc })] });
  assert.equal(atomic.complete, true);
  assert.equal(atomic.positions[0].unit, 'BTC index atom');
  assert.equal(atomic.positions[0].basis, '0.00000012');
});

test('GMTrade distinguishes final empty state from partial, unsupported, mixed-slot and foreign results', async () => {
  const none = await snapshot({ orders: [record('Order', { state: 1 })] });
  assert.equal(none.complete, true);
  assert.deepEqual(none.orders, []);
  assert.deepEqual(none.positions, []);
  for (const bad of [
    { scope: { subaccount: 1 } }, { scope: { marketId: btc } },
    { orders: [record('Order', { pending: 1 })] },
    { positions: [record('Position', { owner: orderId })] },
    { positions: [record('Position', { version: 1 })] },
    { positions: [record('Position', { bank: 999 })] },
    { positions: [record('Position'), record('Position')] },
    { status: 206 }, { status: 429 }, { tweak: a => a.slice(0, 1) },
    { tweak: a => { a[0].result.context.slot++; return a; } },
    { tweak: a => { a[0].result.nextCursor = 'more'; return a; } },
    { tweak: a => { a[0].error = { code: -32005 }; return a; } },
  ]) assert.equal((await snapshot(bad)).complete, false);
});
