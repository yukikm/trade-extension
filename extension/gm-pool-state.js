import { partialResponse, rpcResult } from './read-response.js';
// GMTrade Store zero-copy accounts and increase model, gmsol-labs/gmx-solana
// 15bedeb8be949184e248bd502a2d46b154176e0b. Offsets include the Anchor tag.
import { base58 } from './account-snapshot-gmtrade.js';
import { publicKey } from './account.js';
import { decimal, textAmount } from './decimal.js';
import { GMTRADE_POOLS } from './gmtrade-settlement.js';
import { tr } from './i18n.js';

const RPC = 'https://api.mainnet-beta.solana.com';
const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const STORE = 'CTDLvGGXnoxvqLyTpGzdGLg9pD6JexKxKXSV8tqqo8bN';
const CLOCK = 'SysvarC1ock11111111111111111111111111111111';
const SYSVAR = 'Sysvar1111111111111111111111111111111111111';
const ZERO = '11111111111111111111111111111111';
const marketTag = [219,190,213,55,0,227,198,154], marketLength = 9176;
const viTag = [115,193,34,238,66,28,198,164], viLength = 344;
const oracleTag = [139,194,131,179,140,179,229,244], oracleLength = 22896;
const unit = 10n ** 20n, maxUint = 2n ** 128n - 1n, maxInt = maxUint >> 1n;
const usd = value => value == null ? null : textAmount(value, 20);
const abs = value => value < 0n ? -value : value;
const min = (a, b) => a < b ? a : b;
function check(ok) {
  if (!ok) throw Error(tr('GMTradeのバンク・市場・口座形式を検証できません。', 'Cannot verify the GMTrade bank, market or account layout.'));
}
function bounded(value) { check(value >= 0n && value <= maxUint); return value; }
function bytes(row, length, owner = PROGRAM, tag) {
  const a = row?.account;
  check(typeof row?.key === 'string' && publicKey(row.key) === row.key && a?.owner === owner && a.executable === false &&
    Array.isArray(a.data) && a.data.length === 2 && a.data[1] === 'base64' && typeof a.data[0] === 'string' &&
    a.data[0].length === 4 * Math.ceil(length / 3));
  const raw = Uint8Array.from(atob(a.data[0]), c => c.charCodeAt(0));
  check(raw.length === length && (!tag || (raw[8] === 0 && tag.every((b, i) => raw[i] === b))));
  const view = new DataView(raw.buffer);
  const u64 = i => view.getBigUint64(i, true);
  return { raw, key: i => base58(raw.subarray(i,i + 32)), u64, u32: i => view.getUint32(i,true),
    i64: i => view.getBigInt64(i,true), u128: i => u64(i) + (u64(i+8) << 64n) };
}
function readMarket(row, pool) {
  const m = bytes(row, marketLength, PROGRAM, marketTag);
  check(m.key(88) === pool && m.key(216) === STORE && (m.raw[10] & 1) && !(m.raw[10] & 32));
  return m;
}
const factor = (m, i) => m.u128(264 + i * 16);
function poolBalance(m, offset) {
  const pure = m.raw[offset+16], long = m.u128(offset+32), short = m.u128(offset+48);
  check(pure <= 1 && (!pure || short === 0n));
  return pure ? [(long+1n)/2n, long/2n] : [long,short];
}
function inventory(row, key) {
  if (key === ZERO) return null;
  if (!row || row.key !== key) return undefined;
  const vi = bytes(row, viLength, PROGRAM, viTag);
  check(vi.key(40) === STORE && (vi.raw[10] & ~1) === 0);
  if (vi.raw[10] & 1) return null;
  check(vi.raw[11] === 20 && vi.raw[12] === 20);
  return poolBalance(vi, 72);
}
function prices(row, bank, at, m) {
  if (!row) return null;
  const oracle = bytes(row, oracleLength, PROGRAM, oracleTag);
  check(oracle.key(16) === STORE);
  const count = oracle.u32(22632);
  const lo = Number(oracle.i64(80)) * 1000, hi = Number(oracle.i64(88)) * 1000;
  if (count > 512 || oracle.raw[22636] !== 0 || !count || oracle.u64(96) === 0n ||
      oracle.u64(96) > BigInt(bank) || hi > at || lo < at-1000 || lo > hi) return null;
  const out = new Map();
  const wanted = [m.key(120),m.key(152),m.key(184)];
  for (let i = 0; i < count; i++) {
    const p = 104 + 44*i, key = oracle.key(p);
    if (!wanted.includes(key)) continue;
    const exponent = oracle.raw[p+32], flags = oracle.raw[p+33];
    if (out.has(key) || exponent > 20 || !(flags & 2) || (flags & ~3) ||
        ((flags & 1) && (key === wanted[1] || key === wanted[2]))) return null;
    const scale = 10n ** BigInt(exponent);
    const low = BigInt(oracle.u32(p+36))*scale, high = BigInt(oracle.u32(p+40))*scale;
    if (!low || high < low) return null;
    out.set(key, {low,high});
  }
  return wanted.every(k => out.has(k)) ? out : null;
}
function impactCurve(m, before, after) {
  const exponent = factor(m,14), neg = factor(m,16), pos = min(factor(m,15),neg);
  if (exponent % unit || exponent > 8n * unit) return null;
  function curve(delta, coefficient) {
    const value = abs(delta);
    if (value < unit) return 0n;
    let power = unit;
    for (let i = 0n; i < exponent / unit; i++) power = bounded(power * value / unit);
    return bounded(power * coefficient / unit);
  }
  const improved = abs(after) < abs(before);
  const same = (before <= 0n) === (after <= 0n);
  const left = curve(before, same && !improved ? neg : pos);
  const right = curve(after, same && improved ? pos : neg);
  const impact = left - right;
  check(abs(impact) <= maxInt);
  return { impact, improved };
}
function parseSizes(sizes) {
  check(Array.isArray(sizes) && sizes.length === 2);
  const values = sizes.map(s => {
    check(typeof s === 'string' && /^\d{1,38}(?:\.\d{1,30})?$/.test(s));
    const raw = decimal(s);
    check(raw > 0n && raw % (10n ** 10n) === 0n && raw / (10n ** 10n) <= maxInt);
    return raw / (10n ** 10n);
  });
  check(values[0] !== values[1]);
  return values;
}

// Re-evaluate both hypothetical opens independently on exactly one frozen bank.
// Raw account bytes carry the Store, market mint, oracles and quantity units.
export function gmBankPair(archive, { pool, side, sizes, collateral }) {
  check(archive?.kind === 'gm-bank-v1' && archive.pool === pool && GMTRADE_POOLS.has(pool) &&
    ['long','short'].includes(side) && Number.isSafeInteger(archive.slot) && archive.slot > 0 && archive.accounts);
  const { market, clock, oracle, vi } = archive.accounts;
  const m = readMarket(market, pool);
  const c = bytes(clock, 40, SYSVAR);
  const at = Number(c.i64(32)) * 1000;
  check(clock.key === CLOCK && c.u64(0) === BigInt(archive.slot) && Number.isSafeInteger(at) &&
    at === archive.at && at >= Date.UTC(2020,0) && at <= Date.now());
  const collateralNames = /\[([^\]]+)\]/.exec(GMTRADE_POOLS.get(pool))[1].split('-');
  check(collateralNames.includes(collateral));
  const collMint = m.key(collateral === collateralNames[0] ? 152 : 184);
  const virtualInventory = inventory(vi, m.key(marketLength-224));
  const priceMap = prices(oracle, archive.slot, at, m);
  const index = priceMap?.get(m.key(120)), coll = priceMap?.get(collMint);
  const openInterest = [3,4].map(i => {
    const [longCollateral,shortCollateral] = poolBalance(m,1960+i*64);
    return bounded(longCollateral+shortCollateral);
  });
  const [longPoolAtoms,shortPoolAtoms] = poolBalance(m,1960);
  const sidePrice = priceMap?.get(m.key(side === 'long' ? 152 : 184));
  const poolUsd = sidePrice && bounded((side === 'long' ? longPoolAtoms : shortPoolAtoms) * sidePrice.low);
  const reserveLimit = poolUsd == null ? null : bounded(poolUsd * min(factor(m,43),factor(m,44))/unit);
  const [longOiAtomsA,longOiAtomsB] = poolBalance(m,1960+5*64);
  const reserved = side === 'long' ? index && bounded((longOiAtomsA+longOiAtomsB) * index.high) : openInterest[1];
  const limit = factor(m,side === 'long' ? 59 : 60), increased = side === 'long' ? openInterest[0] : openInterest[1];
  const oiCapacity = limit >= increased ? limit - increased : 0n;
  const quotes = parseSizes(sizes).map(n => {
    const reasons = [];
    const pending = message => reasons.push(message);
    const signed = side === 'long' ? n : -n;
    bounded(increased + n);
    const before = openInterest[0]-openInterest[1], after = before + signed;
    let result = impactCurve(m,before,after);
    if (!result) pending(tr('この価格影響指数は対象外です。','Unsupported impact exponent.'));
    if (result?.impact < 0n && virtualInventory === undefined) {
      pending(tr('同一バンクの仮想建玉残高が不足しています。','Position virtual inventory missing at this bank.'));
      result = null;
    } else if (result?.impact < 0n && virtualInventory) {
      const diff = virtualInventory[0] - virtualInventory[1];
      const virtual = impactCurve(m,diff,diff+signed);
      if (virtual.impact < result.impact) result = virtual;
    }
    if (!index) pending(tr('同一バンクに新鮮な取引所オラクル価格の組がありません。','No fresh Store oracle price set at this bank.'));
    let impact = result?.impact, atoms, execution;
    if (impact > 0n) {
      // A nonzero distribution can change the impact pool before execution.
      const [reserve] = poolBalance(m,1960+7*64);
      if (!index || (factor(m,22) > 0n && reserve > factor(m,23))) {
        if (index) pending(tr('配分後の価格影響プール残高が不足しています。','Post-distribution impact reserve unavailable.'));
        impact = null;
      } else impact = min(impact,min(bounded(reserve*index.low),bounded(n*factor(m,11)/unit)));
    }
    if (n > oiCapacity) pending(tr('建玉上限を超えます。','Open interest limit exceeded.'));
    if (n < factor(m,6)) pending(tr('最小建玉元本を下回ります。','Below the minimum position size.'));
    if (impact != null && index && n <= oiCapacity && n >= factor(m,6)) {
      const up = (a,b) => (a+b-1n)/b;
      const delta = impact > 0n ? impact/index.high : -up(-impact,index.low);
      atoms = side === 'long' ? n/index.high + delta : up(n,index.low) - delta;
      if (atoms > 0n && reserveLimit != null && bounded(reserved + (side === 'long' ? atoms*index.high : n)) > reserveLimit) {
        atoms = null;
        pending(tr('観測時のプール準備金上限を超えます。','Exceeds the observed pool reserve limit.'));
      } else if (atoms > 0n && n/atoms > 0n) execution = n/atoms;
      else { atoms = null; pending(tr('丸め後の数量または価格がゼロです。','Size or execution price rounds to zero.')); }
    }
    const fee = result ? bounded(n*factor(m,result.improved ? 18 : 19)/unit) : null;
    return {size:usd(n),impactUsd:usd(impact),feeUsd:usd(fee),executionPricePerAtom:usd(execution),
      quantityAtoms:atoms?.toString() ?? null, feeCollateralAtoms:fee != null && coll ? String(fee/coll.low) : null, reasons};
  });
  return { slot:archive.slot, at, pool, side, collateral, longOpenUsd:usd(openInterest[0]), shortOpenUsd:usd(openInterest[1]),
    poolLiquidityUsd:usd(poolUsd),reserveLimitUsd:usd(reserveLimit),oracleMin:usd(index?.low),oracleMax:usd(index?.high),openInterestHeadroomUsd:usd(oiCapacity),quotes };
}

export async function observeGmPool({pool, fetcher = fetch, now = Date.now}) {
  check(GMTRADE_POOLS.has(pool));
  let id = 0;
  const rpc = async (method, params) => {
    const next = ++id;
    const res = await fetcher(RPC,{method:'POST',headers:{'Content-Type':'application/json'},credentials:'omit',redirect:'error',
      referrerPolicy:'no-referrer',signal:AbortSignal.timeout(12000),body:JSON.stringify({jsonrpc:'2.0',id:next,method,params})});
    if (!res.ok || partialResponse(res)) throw Error('Solana RPC HTTP ' + res.status);
    const body = await res.json();
    check(rpcResult(body,next) && body.result);
    return body.result;
  };
  const scan = (tag, length, filters, dataSlice) => rpc('getProgramAccounts',[PROGRAM,{commitment:'finalized',encoding:'base64',
    withContext:true, dataSlice, filters:[{dataSize:length},{memcmp:{offset:0,bytes:base58(tag)}},...filters]}]);
  const marketRows = await scan(marketTag,marketLength,[{memcmp:{offset:88,bytes:pool}},{memcmp:{offset:216,bytes:STORE}}],
    {offset:marketLength-224,length:32});
  check(marketRows?.value?.length === 1 && Number.isSafeInteger(marketRows.context?.slot) && marketRows.context.slot > 0);
  const first = marketRows.value[0], vi = base58(bytes({key:first.pubkey,account:first.account},32).raw);
  // Discovery only selects addresses. Never use any financial fields from these
  // earlier RPC responses for a quote: refetch all inputs in one finalized bank.
  let possible = [];
  try {
    const found = await scan(oracleTag,oracleLength,[{memcmp:{offset:16,bytes:STORE}},{memcmp:{offset:22636,bytes:'1'}}],{offset:80,length:8});
    possible = found.value.map(r => ({key:r.pubkey,time:bytes({key:r.pubkey,account:r.account},8).i64(0)}))
      .sort((a,b) => a.time === b.time ? a.key.localeCompare(b.key) : a.time > b.time ? -1 : 1).slice(0,4);
  } catch { /* Market-only observations still support OI, impact and fee evidence. */ }
  const keys = [first.pubkey,CLOCK,...(vi === ZERO ? [] : [vi]),...possible.map(o => o.key)];
  const result = await rpc('getMultipleAccounts',[keys,{commitment:'finalized',encoding:'base64',minContextSlot:marketRows.context.slot}]);
  const slot = result?.context?.slot;
  check(Number.isSafeInteger(slot) && slot >= marketRows.context.slot && result.value.length === keys.length);
  const rows = result.value.map((account,i) => account && ({key:keys[i],account:{owner:account.owner,executable:account.executable,data:account.data}}));
  const [market,clock] = rows, m = readMarket(market,pool);
  const c = bytes(clock,40,SYSVAR), at = Number(c.i64(32))*1000;
  check(c.u64(0) === BigInt(slot) && Number.isSafeInteger(at) && at >= Date.UTC(2020,0));
  const receivedAt = now();
  if (!Number.isSafeInteger(receivedAt) || at > receivedAt || receivedAt - at >= 120_000)
    throw Error(tr('取得時点から2分以内の確定済みバンクを確認できません。', 'No finalized bank within two minutes of retrieval.'));
  // Accept a price only when the final read contains a fresh, uncleared Oracle
  // for this Store. Its on-chain set_prices_from_price_feed enforces the
  // Store token map and oracle controller. All market tokens must be open.
  const oracles = rows.slice(vi === ZERO ? 2 : 3).filter(r => r && prices(r,slot,at,m));
  // If distinct contemporaneous oracles disagree, hold the price.
  const signature = r => [...prices(r,slot,at,m)].sort(([a],[b]) => a.localeCompare(b))
    .map(([k,{low,high}]) => [k,String(low),String(high)].join('/')).join(',');
  const oracle = oracles.length && oracles.every(r => signature(r) === signature(oracles[0])) ? oracles[0] : null;
  return { kind:'gm-bank-v1',pool,slot,at,accounts:{market,clock,oracle,vi:vi === ZERO ? null : rows[2]} };
}
