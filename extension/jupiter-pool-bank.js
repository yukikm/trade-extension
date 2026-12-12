import { partialResponse, rpcResult } from './read-response.js';
// IDL and fee model referenced by Jupiter's Perps documentation, pinned at
// julianfssen/jupiter-perps-anchor-idl-parsing 630cfd72. Amounts are native
// micro-USD. A keeper's executed price cannot be recovered from a public quote.
import { base58 } from './account-snapshot-gmtrade.js';
import { decimal, textAmount, UNIT } from './decimal.js';
import { jupiterMints } from './markets.js';

export const bankRpc = 'https://api.mainnet-beta.solana.com';
const pool = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
const clock = 'SysvarC1ock11111111111111111111111111111111';
const program = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
const doves = 'DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e';
const markets = {
  SOL: ['7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz','39cWjvHrpHNz2SbXv6ME4NPhqBDBd4KsjUYv5JkHEAJU',jupiterMints.SOL],
  BTC: ['5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm','4HBbPx9QJdjJ7GUe6bsiJjGybvfpDhQMMPXP1UEa7VT5',jupiterMints.BTC],
  ETH: ['AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn','5URYohbPy32nxK1t3jAHVNfdWY2xTubHiFvLrE3VhXEp',jupiterMints.ETH],
  USDC:['G18jKKXQwBbrHeiK3C9MRXhkHsLHf7XgCSisykV46EZa','A28T5pKtscnhDo6C1Sz786Tup88aTjt8uyKewjVvPrGk','EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v'],
};
const micro = UNIT / 1_000_000n;
const requireState = (ok, reason = 'bank_layout') => { if (!ok) throw Error(reason); };
function keys(symbol, side) {
  requireState(Object.hasOwn(jupiterMints, symbol) && ['long','short'].includes(side));
  const [custody, oracle] = markets[symbol];
  return [pool, clock, custody, oracle, ...(side === 'short' ? markets.USDC.slice(0, 2) : [])];
}
function bytes(field, owner, tag, minSize) {
  requireState(field?.owner === owner && field.executable === false && field.data?.[1] === 'base64' &&
    typeof field.data[0] === 'string' && field.data[0].length <= 32768);
  const raw = Uint8Array.from(atob(field.data[0]), c => c.charCodeAt(0));
  requireState(raw.length >= minSize && tag.every((v, i) => raw[i] === v));
  return { raw, view: new DataView(raw.buffer), key: at => base58(raw.subarray(at, at + 32)) };
}
function custody(account, oracle, symbol, members, bankTime) {
  const [address, feed, mint] = markets[symbol];
  const { key, view, raw } = bytes(account, program, [1,184,48,81,93,131,63,145], 1060);
  requireState(members.has(address) && key(8) === pool && key(40) === mint && key(320) === feed);
  const stable = symbol === 'USDC', decimals = raw[104];
  requireState(raw[105] === Number(stable) && decimals <= 18 && raw[202] === 1);
  const o = bytes(oracle, doves, [189,103,252,23,152,35,243,156], 91).view;
  const exponent = o.getInt8(81), value = o.getBigUint64(73, true), timestamp = o.getBigInt64(82, true);
  requireState(value > 0n && exponent >= -30 && exponent <= 0 && timestamp <= bankTime &&
    bankTime - timestamp <= BigInt(view.getUint32(147, true)), 'bank_oracle');
  const price = value * 10n ** (30n + BigInt(exponent));
  const owned = view.getBigUint64(222, true), locked = view.getBigUint64(230, true);
  requireState(owned >= locked);
  return { view, price, liquidity: (owned - locked) * price / 10n ** BigInt(decimals), oracleTime: Number(timestamp) * 1000 };
}
export function readJupiterBank(capture, symbol, side) {
  requireState(capture?.version === 2 && capture.venue === 'jupiter' && capture.symbol === symbol && capture.side === side);
  const expected = keys(symbol, side), { accounts, slot } = capture;
  requireState(Number.isSafeInteger(slot) && slot > 0 && accounts?.length === expected.length &&
    accounts.every((a, i) => a.key === expected[i]));
  const p = bytes(accounts[0], program, [241,154,109,4,17,177,109,188], 16);
  const size = p.view.getUint32(8, true);
  requireState(size <= 128 && p.raw.length >= 16 + size);
  const n = p.view.getUint32(12 + size, true);
  requireState(n > 0 && n <= 64 && p.raw.length >= 16 + size + n * 32);
  const members = new Set(Array.from({ length:n }, (_, i) => p.key(16 + size + 32 * i)));
  const c = bytes(accounts[1], 'Sysvar1111111111111111111111111111111111111', [], 40).view;
  const bankTime = c.getBigInt64(32, true), at = Number(bankTime) * 1000;
  requireState(c.getBigUint64(0, true) === BigInt(slot) && Number.isSafeInteger(at) &&
    at >= Date.UTC(2020, 0) && at <= Date.now(), 'bank_clock');
  const asset = custody(accounts[2], accounts[3], symbol, members, bankTime);
  const collateral = side === 'long' ? asset : custody(accounts[4], accounts[5], 'USDC', members, bankTime);
  return { slot, at, bankTime, asset, liquidity:collateral.liquidity, collateral:side === 'long' ? symbol : 'USDC', collateralMint:markets[side === 'long' ? symbol : 'USDC'][2] };
}
export async function captureJupiterBank(symbol, side, fetcher = fetch) {
  const addresses = keys(symbol, side);
  const response = await fetcher(bankRpc, { method:'POST', credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
    signal:AbortSignal.timeout(12_000), headers:{'Content-Type':'application/json'},
    body:JSON.stringify({ jsonrpc:'2.0', id:1, method:'getMultipleAccounts', params:[addresses, { commitment:'finalized', encoding:'base64' }] }) });
  requireState(response.ok && !partialResponse(response), 'bank_rpc');
  const reply = await response.json(), result = reply.result;
  requireState(rpcResult(reply,1) && result?.value?.length === addresses.length, 'bank_rpc');
  const capture = { version:2, venue:'jupiter', symbol, side, slot:result.context?.slot,
    accounts:result.value.map((account, i) => ({ key:addresses[i], owner:account?.owner, executable:account?.executable, data:account?.data })) };
  const state = readJupiterBank(capture, symbol, side);
  requireState(Date.now() - state.at < 120_000, 'bank_clock');
  return capture;
}
const ceil = (n, d) => (n + d - 1n) / d;
function feeQuote(state, amount) {
  const { view } = state.asset;
  const n = amount / micro, base = view.getBigUint64(296, true), scalar = view.getBigUint64(151, true);
  requireState(amount % micro === 0n && n < 2n ** 64n && n <= view.getBigUint64(312, true), 'bank_size');
  const linear = scalar ? ceil(n * 10_000n, scalar) : 0n;
  let fee = ceil(n * (base + linear), 10_000n), impact = ceil(n * linear, 10_000n);
  const updated = view.getBigInt64(896, true), factor = view.getBigUint64(904, true);
  if (factor) {
    requireState(updated <= state.bankTime, 'bank_model');
    let imbalance = n;
    // At bankTime, include only buffer entries still in the 60-second window.
    if (updated > 0n && state.bankTime - updated < 60n) {
      for (let t = state.bankTime - 59n; t <= updated; t++)
        imbalance += view.getBigInt64(416 + Number(t % 60n) * 8, true);
    }
    if (imbalance < 0n) imbalance = -imbalance;
    const threshold = view.getBigUint64(916, true);
    requireState(threshold > 0n, 'bank_model');
    if (imbalance > threshold) {
      const exponent = view.getFloat32(912, true);
      requireState(Number.isInteger(exponent) && exponent >= 1 && exponent <= 8, 'bank_model');
      const delta = ceil(imbalance ** BigInt(exponent), threshold ** BigInt(exponent));
      const bps = base + linear + ceil(delta, factor), cap = view.getBigUint64(924, true);
      fee = ceil(n * (bps < cap ? bps : cap), 10_000n);
      impact = fee - n * base / 10_000n;
      requireState(impact >= 0n, 'bank_model');
    }
  }
  return { size:textAmount(amount), fee:textAmount(fee * micro), impact:textAmount(impact * micro) };
}
export function jupiterBankFees(state, draft) {
  const sizes = [draft.notional, draft.compareNotional];
  requireState(sizes.every(s => typeof s === 'string' && /^\d{1,38}(?:\.\d{1,30})?$/.test(s)), 'bank_size');
  const amounts = sizes.map(v => decimal(v));
  requireState(amounts[0] > 0n && amounts[1] > 0n && amounts[0] !== amounts[1], 'bank_size');
  return amounts.map(size => feeQuote(state, size));
}
