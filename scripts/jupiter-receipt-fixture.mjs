import { createHash } from 'node:crypto';
import { base58, base58Bytes } from '../extension/solana-base58.js';
import { jupiterMints } from '../extension/markets.js';
const pk = (n) => base58(Buffer.alloc(32, n)),
  sig = (n) => base58(Buffer.alloc(64, n)),
  time = 1700000000000;
const account = pk(3),
  position = pk(4),
  request = pk(5),
  program = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu',
  authority = '37hJBDnntwqhGbK7L6M1bLyvccj4u55CCUiLPdYkiqBN',
  pool = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq',
  custody = '7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz';
const plan = {
  id: 'P',
  mode: 'live',
  dataMode: 'live-order',
  venue: 'jupiter',
  account,
  symbol: 'SOL',
  side: 'long',
  time,
  inputUnit: 'USD',
  inputValue: 100,
  capture: { rawQuantity: '100.0', orderType: 'market', purpose: 'open' },
  status: 'no-estimate',
};
const disc = (prefix, name) =>
  createHash('sha256')
    .update(prefix + ':' + name)
    .digest()
    .subarray(0, 8);
const u8 = (n) => Buffer.from([n]),
  u64 = (n) => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64LE(BigInt(n));
    return b;
  };
const key = (a) => base58Bytes(a, 44),
  zero = u8(0),
  none = zero;
function event(name, ...fields) {
  return base58(Buffer.concat([Buffer.from('e445a52e51cb9a1d', 'hex'), disc('event', name), ...fields]));
}
const create = (side = 1) =>
  event(
    'CreatePositionRequestEvent',
    key(account),
    key(pool),
    key(position),
    u8(side),
    key(jupiterMints.SOL),
    key(custody),
    key(pk(7)),
    key(pk(8)),
    key(request),
    key(pk(7)),
    u64(100000000),
    u64(50),
    none,
    none,
    none,
    u8(1),
    u64(time / 1000),
    none,
  );
function fill(amount, where = position, mint = jupiterMints.SOL, instant = false, {side=1,price=10000000}={}) {
  return event(
    instant ? 'InstantIncreasePositionEvent' : 'IncreasePositionEvent',
    key(where),
    u8(side),
    key(custody),
    key(pk(8)),
    u64(100000000),
    key(mint),
    ...(instant ? [] : [key(request), key(pk(7)), u8(1), u8(0), u64(20)]),
    key(account),
    key(pool),
    u64(amount),
    u64(0),
    u64(0),
    u64(price),
    instant ? u64(0) : none,
    u64(0),
    u64(0),
    u64(time / 1000),
    none,
    u64(0),
    u64(0),
    u64(0),
  );
}
const close = (done) =>
  event(
    'ClosePositionRequestEvent',
    none,
    u8(done ? 1 : 0),
    u8(1),
    u8(0),
    u8(1),
    key(request),
    key(account),
    key(pk(7)),
    u64(0),
  );
function transaction(n, events, instant = false) {
  const keys = [
    account,
    pk(1),
    pk(2),
    pool,
    position,
    request,
    pk(6),
    custody,
    pk(8),
    pk(9),
    pk(10),
    pk(11),
    pk(12),
    pk(13),
    authority,
    program,
  ];
  const ixData = instant
    ? Buffer.concat([
        disc('global', 'instant_increase_position'),
        u64(100000000),
        none,
        u8(1),
        u64(0),
        u64(0),
      ])
    : Buffer.concat([
        disc('global', 'create_increase_position_market_request'),
        u64(100000000),
        u64(50),
        u8(1),
        u64(9),
        none,
        u64(10),
      ]);
  return {
    slot: n + 10,
    blockTime: time / 1000 + n,
    version: 0,
    transaction: {
      signatures: [sig(n)],
      message: {
        accountKeys: keys,
        header: { numRequiredSignatures: 1 },
        instructions: [
          {
            programIdIndex: 15,
            accounts: instant ? [1, 2, 0, 3, 4, 3, 4, 7] : keys.map((_, i) => i),
            data: base58(ixData),
          },
        ],
      },
    },
    meta: {
      err: null,
      innerInstructions: [
        { index: 0, instructions: events.map((data) => ({ programIdIndex: 15, accounts: [14], data })) },
      ],
    },
  };
}

export function limitTransaction(triggerPrice, side=1) {
  const tx = transaction(1,[create(side)]);
  const [ix] = tx.transaction.message.instructions;
  ix.accounts = [1,2,0,6,8,3,4,5,9,7];
  ix.data = base58(Buffer.concat([disc('global','instant_create_limit_order'),u64(100000000),u64(50),
    u8(side),u64(triggerPrice),u8(side===2?1:0),u64(1),u64(time/1000)]));
  return tx;
}

export { pk, sig, time, account, position, request, plan, create, fill, close, transaction };
