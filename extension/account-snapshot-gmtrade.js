import { isOrderAsset } from './markets.js';
import { publicKey } from './account.js';
import { check, completePage, readJson, snapshotFailure } from './account-snapshot-read.js';
import { textAmount, UNIT } from './decimal.js';
import { gmtradeSymbol, SOL_POOLS } from './gmtrade-settlement.js';

const rpc = 'https://api.mainnet-beta.solana.com';
const source = 'GMTrade Store · Solana finalized getProgramAccounts';
const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const store = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const usdScale = UNIT / 10n ** 20n;

// Byte offsets include the 8-byte Anchor discriminator. The IDL, zero-copy
// accounts and default mainnet Store are pinned at gmsol-labs/gmx-solana
// 6c786cfcaef1f3d2a4df414e68c8078239de7876 (states/{position,order}.rs,
// states/common/action.rs, crates/sdk/src/builders/store_program.rs).
const position = { tag: [170,188,143,228,122,64,247,208], length: 680, store: 10, owner: 56, market: 88 };
const order = { tag: [134,173,223,185,77,86,28,51], length: 2472, store: 24, owner: 88, market: 528 };

export function base58(bytes) {
  let n = 0n, text = '', leading = 0;
  while (leading < bytes.length && bytes[leading] === 0) leading++;
  for (const byte of bytes) n = n * 256n + BigInt(byte);
  while (n) {
    text = alphabet[Number(n % 58n)] + text;
    n /= 58n;
  }
  return '1'.repeat(leading) + text;
}

function accountQuery(layout, id, owner, market) {
  const memcmp = (offset, bytes) => ({ memcmp: { offset, bytes } });
  return { jsonrpc: '2.0', id, method: 'getProgramAccounts', params: [program, {
    commitment: 'finalized', withContext: true, encoding: 'base64',
    filters: [memcmp(0, base58(layout.tag)), memcmp(layout.store, store),
      memcmp(layout.owner, owner), memcmp(layout.market, market)],
  }] };
}

function verifiedRecord(row, layout, owner, market, seen) {
  const a = row?.account;
  check(row?.pubkey && publicKey(row.pubkey) === row.pubkey && !seen.has(row.pubkey) &&
    a?.owner === program && a.executable === false && Array.isArray(a.data) && a.data.length === 2 &&
    a.data[1] === 'base64' && typeof a.data[0] === 'string' &&
    a.data[0].length === 4 * Math.ceil(layout.length / 3), 'invalid_program_account');
  seen.add(row.pubkey);
  const bytes = Uint8Array.from(atob(a.data[0]), c => c.charCodeAt(0));
  const key = offset => base58(bytes.subarray(offset, offset + 32));
  check(bytes.length === layout.length && bytes[8] === 0 &&
    layout.tag.every((v, i) => bytes[i] === v) && key(layout.store) === store &&
    key(layout.owner) === owner && key(layout.market) === market, 'invalid_program_account');
  const data = new DataView(bytes.buffer);
  const u64 = at => data.getBigUint64(at, true);
  return { bytes, key, u64, u128: at => u64(at) + (u64(at + 8) << 64n) };
}

function revision(slot, seconds, bank, now) {
  const sequence = Number(slot), updatedAt = Number(seconds) * 1000;
  check(Number.isSafeInteger(sequence) && sequence > 0 && sequence <= bank &&
    Number.isSafeInteger(updatedAt) && updatedAt > 0 && updatedAt <= now, 'invalid_update_order');
  return { sequence, updatedAt };
}

function positionLeg(id, record, symbol, marketId, bank, now) {
  const { bytes, u64, u128 } = record;
  const tokens = u128(184), usd = u128(216);
  check(bytes[42] === 1 || bytes[42] === 2, 'unknown_position_kind');
  check((tokens === 0n) === (usd === 0n), 'invalid_position_balance');
  if (tokens === 0n) return null; // The program can retain closed position accounts.
  const lastIncrease = u64(160), lastDecrease = u64(176);
  const version = revision(u64(168), lastIncrease > lastDecrease ? lastIncrease : lastDecrease, bank, now);
  // BTC/ETH index-token decimals have not been verified. Preserve their
  // on-chain atoms and quote cost per atom instead of assuming a base unit.
  const sol = SOL_POOLS.has(marketId), atomsPerUnit = sol ? 1_000_000_000n : 1n;
  const basis = usd * usdScale * atomsPerUnit / tokens;
  check(basis > 0n, 'unsupported_price_precision');
  return { id, side: bytes[42] === 1 ? 'long' : 'short',
    quantity: textAmount(tokens * UNIT / atomsPerUnit), unit: sol ? symbol : symbol + ' index atom',
    basis: textAmount(basis), basisQuote: 'USD', entryNotionalUsd: textAmount(usd * usdScale), ...version };
}

function openOrder(id, record, bank, now) {
  const { bytes, key, u64, u128 } = record;
  const state = bytes[9];
  check(state <= 2, 'unknown_order_state');
  if (state !== 0) return null; // Completed or cancelled.
  const params = 2104, kind = bytes[params], side = bytes[params + 1];
  if (kind === 2 || kind === 5) return null; // Spot swaps have no position exposure.
  check(bytes[368] === 0 && [3, 4, 6, 7, 8].includes(kind) && side <= 1, 'unsupported_order');
  const reduceOnly = [4, 7, 8].includes(kind), targetPositionId = key(params + 40);
  const delta = u128(params + 80);
  check(delta > 0n && targetPositionId !== '1'.repeat(32), 'unsupported_order');
  return { id, side: (side === 0) !== reduceOnly ? 'buy' : 'sell',
    // GMTrade executes a pending position order atomically in USD size delta.
    remaining: textAmount(delta * usdScale), unit: 'USD', reduceOnly, targetPositionId,
    ...revision(u64(168), u64(160), bank, now) };
}

export async function loadSnapshot({ account, subaccount, symbol, marketId, fetcher = fetch, signal, now = Date.now() }) {
  try {
    check(subaccount === 0 && isOrderAsset(symbol) && gmtradeSymbol(marketId) === symbol &&
      publicKey(account) === account, 'unsupported_account_scope');
    const batch = [accountQuery(position, 1, account, marketId), accountQuery(order, 2, account, marketId)];
    const reply = await readJson(fetcher, rpc, { method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(batch), ...(signal && { signal }) });
    check(Array.isArray(reply) && reply.length === 2, 'incomplete_response');
    const result = batch.map(({ id }) => {
      const matching = reply.filter(part => part?.id === id);
      const response = matching[0], page = response?.result;
      check(matching.length === 1 && response.jsonrpc === '2.0' && !response.error && completePage(page) &&
        Number.isSafeInteger(page.context?.slot) && page.context.slot > 0 && Array.isArray(page.value), 'incomplete_response');
      return page;
    });
    const bank = result[0].context.slot;
    check(bank === result[1].context.slot, 'inconsistent_snapshot_slot');
    const seen = new Set(), positions = [], orders = [];
    for (const row of result[0].value) {
      const record = verifiedRecord(row, position, account, marketId, seen);
      const leg = positionLeg(row.pubkey, record, symbol, marketId, bank, now);
      if (leg) positions.push(leg);
    }
    for (const row of result[1].value) {
      const record = verifiedRecord(row, order, account, marketId, seen);
      const pending = openOrder(row.pubkey, record, bank, now);
      if (pending) orders.push(pending);
    }
    return { positions, orders, mode: 'hedge', complete: true, sequence: bank, source };
  } catch (error) {
    return { ...snapshotFailure(source, error, signal), mode: 'hedge' };
  }
}
