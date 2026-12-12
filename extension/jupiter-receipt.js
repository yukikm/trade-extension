import { partialResponse, rpcResult } from './read-response.js';
import { receiptTerms } from './order-intent.js';
// Jupiter Perpetuals IDL 630cfd72, Borsh instructions and authenticated Anchor CPI events.
import { base58, base58Bytes } from './solana-base58.js';
import { decimal, numeric, positive, textAmount } from './decimal.js';
import { jupiterMints } from './markets.js';
import { tr } from './i18n.js';

const program = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
const authority = '37hJBDnntwqhGbK7L6M1bLyvccj4u55CCUiLPdYkiqBN';
const pool = '5BUwFW4nRbftYTDMbgxykoFWqWHPzahFSNAaaaJtVKsq';
const custody = {
  SOL: '7xS2gz2bTp3fwCC7knJvUWTEU9Tycczu6VhJYKgi1wdz',
  BTC: '5Pv3gM9JrFFH883SWAhvJC9RPYmo8UNxuFtv5bMMALkm',
  ETH: 'AQCGyheWPLeo6Qp9WpYS9m3Qj479t7R636N9ey1rEjEn',
};
const scale = 10n ** 24n;
const check = (valid) => {
  if (!valid)
    throw Error(
      tr(
        '署名・建玉・順序または金額を照合できません。',
        'Could not verify the signature, position, sequence or amount.',
      ),
    );
};
export function jupiterSignature(input) {
  if (typeof input !== 'string') return null;
  const match =
    /^(?:https:\/\/(?:solscan\.io|explorer\.solana\.com)\/tx\/)?([1-9A-HJ-NP-Za-km-z]{64,88})$/.exec(input);
  return match && base58Bytes(match[1], 88).length === 64 ? match[1] : null;
}
export const jupiterSubmissionWindow = 120_000;
// Old plans kept a revision only while a receipt was linked.
export const jupiterReceiptRevision = p => p?.jupiterReceiptRevision ?? p?.jupiterReceipt?.revision ?? null;

export function eligibleJupiterPlan(p) {
  return (
    p?.venue === 'jupiter' &&
    p.mode === 'live' &&
    p.dataMode === 'live-order' &&
    p.subaccount == null &&
    Object.hasOwn(jupiterMints, p.symbol) &&
    ['long', 'short'].includes(p.side) &&
    Number.isSafeInteger(p.time) &&
    typeof p.account === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(p.account) &&
    base58Bytes(p.account, 44).length === 32 &&
    ['open', 'increase', 'open-or-increase'].includes(receiptTerms(p)?.purpose)
  );
}

function savedLimit(plan) {
  return receiptTerms(plan)?.limitPrice ??
    (plan.limitEntry && plan.quote?.priceKind === 'limit-field' ? plan.entryPrice : null);
}
const exact = value => positive(value) ? decimal(value,{exact:true}) : null;
const withinLimit = (side, price, limit) => side === 'long' ? price <= limit : price >= limit;

// A valid RPC receipt can describe the transaction without proving the
// displayed token quantity. Revalidate older receipts on every projection.
export function jupiterPlanHold(plan, receipt) {
  const terms = receiptTerms(plan);
  const now = Math.min(Date.now(), receipt.checkedAt ?? Infinity);
  let prior = receipt.submittedAt;
  if (!Number.isSafeInteger(now) || !Number.isSafeInteger(prior) || prior < plan.time || prior > now || prior - plan.time >= jupiterSubmissionWindow ||
      !Array.isArray(receipt.fills) || !['market','limit'].includes(terms?.orderType) ||
      (receipt.orderType != null && receipt.orderType !== terms.orderType)) return 'receipt';
  const limit = exact(savedLimit(plan));
  if (terms.orderType === 'limit' && (!limit || limit !== exact(receipt.triggerPrice))) return 'limit';
  let total = 0n;
  for (const fill of receipt.fills) {
    const size = exact(fill.size), price = exact(fill.price);
    if (!Number.isSafeInteger(fill.time) || fill.time < prior || fill.time > now || !size || !price) return 'receipt';
    if (terms.orderType === 'limit' && !withinLimit(plan.side,price,limit)) return 'limit';
    total += size;
    prior = fill.time;
  }
  const requested = exact(receipt.requested);
  if (!requested || (total && (total !== exact(receipt.filled) || total > requested ||
      (receipt.status === 'filled') !== (total === requested)))) return 'receipt';
  if (plan.inputUnit === 'USD') {
    if (requested !== exact(terms.rawQuantity ?? plan.inputValue) ||
        (plan.inputValue != null && requested !== exact(plan.inputValue))) return 'quantity';
  } else if (plan.capture || plan.inputUnit !== plan.symbol || requested !== exact(terms.requestedUsd)) return 'quantity';
  return null;
}
// A pruned node can answer null or show a shorter finalized suffix on a later
// read. Such a result cannot retract previously verified executions.
export function retainsJupiterReceipt(prior,next) {
  if (!prior) return true;
  if (prior.submit!==next.submit) return false;
  if (prior.status==='unconfirmed') return true;
  const progress={accepted:['accepted','partial','filled','canceled','partialCanceled'], partial:['partial','filled','partialCanceled']};
  if (!(progress[prior.status]??[prior.status]).includes(next.status)) return false;
  if (['requested','request','position','submittedAt','orderType','triggerPrice'].some(k=>prior[k]!=null && prior[k]!==next[k])) return false;
  return (prior.fills??[]).every((f,i)=>next.fills?.[i] && ['id','size','price','time'].every(k=>f[k]===next.fills[i][k]));
}

function reader(bytes) {
  let i = 0;
  function take(n) {
    check(i + n <= bytes.length);
    const part = bytes.subarray(i, i + n);
    i += n;
    return part;
  }
  const u8 = () => take(1)[0],
    u64 = () => new DataView(take(8).buffer, bytes.byteOffset + i - 8, 8).getBigUint64(0, true);
  function flag() {
    const v = u8();
    check(v === 0 || v === 1);
    return v === 1;
  }
  const opt = (fn) => (flag() ? fn() : null);
  const key = () => base58(take(32)),
    tag = () => Array.from(take(8), (b) => b.toString(16).padStart(2, '0')).join('');
  return { u8, u64, key, opt, flag, tag, end: () => check(i === bytes.length) };
}
function decodeEvent(data) {
  const r = reader(base58Bytes(data, 1200));
  check(r.tag() === 'e445a52e51cb9a1d');
  const tag = r.tag(),
    { key, u8, u64, opt, flag } = r;
  let row;
  if (tag === '02ee5e3569d32eba' || tag === '0aa3557381e050c0') {
    row = {
      kind: 'create',
      owner: key(),
      pool: key(),
      position: key(),
      side: u8(),
      mint: key(),
      custody: key(),
    };
    key();
    key();
    row.request = key();
    key();
    row.size = u64();
    u64();
    row.change = 1;
    if (tag === '02ee5e3569d32eba') {
      opt(u64);
      opt(u64);
      opt(u64);
      row.change = u8();
    }
    u64();
    if (tag === '02ee5e3569d32eba') opt(key);
  } else if (tag === 'f5715534d6bb9984' || tag === 'cdec3904d16a5745') {
    row = { kind: 'fill', position: key(), side: u8(), custody: key() };
    key();
    u64();
    row.mint = key();
    row.change = 1;
    if (tag === 'f5715534d6bb9984') {
      row.request = key();
      key();
      row.change = u8();
      u8();
      u64();
    }
    row.owner = key();
    row.pool = key();
    row.size = u64();
    u64();
    u64();
    row.price = u64();
    if (tag === 'f5715534d6bb9984') opt(u64);
    else u64();
    u64();
    u64();
    u64();
    opt(key);
    u64();
    u64();
    u64();
  } else if (tag === '15225c9ee01db4f3') {
    opt(flag);
    row = { kind: 'close', executed: flag(), change: u8() };
    u8();
    row.side = u8();
    row.request = key();
    row.owner = key();
    key();
    u64();
  } else if (tag === 'ed6b098b164b04d5') {
    row = { kind: 'swap', request: key() };
    u64();
    u64();
  } else {
    check(false);
  }
  r.end();
  return row;
}
const kinds = {
  b855c71869ab9c38: { type: 'market', owner: 0, pool: 3, position: 4, request: 5, custody: 7 },
  c225c37b287f7e9c: { type: 'limit', owner: 2, pool: 5, position: 6, request: 7, custody: 9 },
  a47e44b6dfa640b7: { type: 'market', owner: 2, pool: 5, position: 6, custody: 7 },
};
function transaction(tx, sig) {
  check(
    tx?.transaction?.signatures?.[0] === sig &&
      tx.meta &&
      Object.hasOwn(tx.meta, 'err') &&
      [undefined, 0, 'legacy'].includes(tx.version) &&
      Number.isSafeInteger(tx.slot) &&
      tx.slot > 0 &&
      Number.isSafeInteger(tx.blockTime) &&
      tx.blockTime > 0 && tx.blockTime * 1000 <= Date.now(),
  );
  const m = tx.transaction.message,
    l = tx.meta.loadedAddresses;
  check(
    Array.isArray(m?.accountKeys) &&
      Array.isArray(m.instructions) &&
      (!m.addressTableLookups?.length || (Array.isArray(l?.writable) && Array.isArray(l?.readonly))),
  );
  const keys = [...m.accountKeys, ...(l?.writable ?? []), ...(l?.readonly ?? [])];
  check(
    keys.every((k) => typeof k === 'string') &&
      Number.isSafeInteger(m.header?.numRequiredSignatures) &&
      m.header.numRequiredSignatures === tx.transaction.signatures.length,
  );
  return { tx, m, keys, signers: m.accountKeys.slice(0, m.header.numRequiredSignatures) };
}
function submitted(t, plan) {
  const ixs = t.m.instructions.filter((ix) => t.keys[ix.programIdIndex] === program);
  check(ixs.length === 1);
  const ix = ixs[0],
    r = reader(base58Bytes(ix.data, 256)),
    tag = r.tag(),
    layout = kinds[tag];
  check(layout && (receiptTerms(plan).orderType == null || receiptTerms(plan).orderType === layout.type));
  const at = (n) => t.keys[ix.accounts[n]],
    size = r.u64();
  if (layout.request === undefined) r.opt(r.u64);
  else r.u64();
  const side = r.u8();
  let triggerPrice;
  if (tag === 'b855c71869ab9c38') {
    r.u64();
    r.opt(r.u64);
    r.u64();
  } else if (tag === 'c225c37b287f7e9c') {
    // InstantCreateLimitOrderParams.triggerPrice is USD with six decimals.
    triggerPrice = r.u64() * scale;
    const limit = savedLimit(plan);
    check(triggerPrice > 0n && (limit == null || exact(limit) === triggerPrice));
    r.flag();
    r.u64();
    r.u64();
  } else {
    r.u64();
    r.u64();
  }
  r.end();
  check(
    at(layout.owner) === plan.account &&
      t.signers.includes(plan.account) &&
      at(layout.pool) === pool &&
      at(layout.custody) === custody[plan.symbol] &&
      side === (plan.side === 'long' ? 1 : 2) &&
      size > 0n &&
      (plan.inputUnit !== 'USD' ||
        (numeric(receiptTerms(plan).rawQuantity ?? plan.inputValue) &&
          decimal(receiptTerms(plan).rawQuantity ?? plan.inputValue) === size * scale)),
  );
  check(at(layout.position) && (layout.request == null || at(layout.request)));
  return {
    position: at(layout.position),
    request: layout.request == null ? null : at(layout.request),
    size,
    side,
    orderType: layout.type,
    triggerPrice,
    group: t.m.instructions.indexOf(ix),
  };
}
function events(t, group) {
  check(Array.isArray(t.tx.meta.innerInstructions));
  const result = [];
  for (const g of t.tx.meta.innerInstructions) {
    check(Number.isInteger(g.index) && t.m.instructions[g.index] && Array.isArray(g.instructions));
    if (group != null && g.index !== group) continue;
    for (const ix of g.instructions)
      if (
        t.keys[ix.programIdIndex] === program &&
        ix.accounts?.length === 1 &&
        t.keys[ix.accounts[0]] === authority
      )
        result.push(decodeEvent(ix.data));
  }
  return result;
}
export const jupiterRpcOrigin = 'https://api.mainnet-beta.solana.com/*';
export async function publicJupiterRpc(method, params, signal) {
  const timeout=AbortSignal.timeout(12000);
  const response = await fetch('https://api.mainnet-beta.solana.com', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    credentials: 'omit',
    referrerPolicy: 'no-referrer',
    redirect: 'error',
    cache: 'no-store',
    signal: signal ? AbortSignal.any([timeout,signal]) : timeout,
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  check(response.ok && !partialResponse(response));
  const body = await response.json();
  check(rpcResult(body,1));
  return body.result;
}
export async function jupiterOrderReceipt(plan, input, rpc = publicJupiterRpc) {
  const submit = jupiterSignature(input);
  check(eligibleJupiterPlan(plan) && submit);
  const get = (sig) =>
    rpc('getTransaction', [
      sig,
      { commitment: 'finalized', encoding: 'json', maxSupportedTransactionVersion: 0 },
    ]);
  const tx = await get(submit);
  if (tx == null) return { submit, status: 'unconfirmed', fills: [] };
  const t = transaction(tx, submit),
    s = submitted(t, plan);
  const submittedAt = tx.blockTime * 1000;
  check(submittedAt >= plan.time && submittedAt - plan.time < jupiterSubmissionWindow);
  const result = {
    submit, submittedAt,
    orderType: s.orderType,
    ...(s.triggerPrice != null && {triggerPrice:textAmount(s.triggerPrice)}),
    position: s.position,
    request: s.request,
    requested: textAmount(s.size * scale),
    fills: [],
  };
  if (tx.meta.err !== null) {
    const failed = tx.meta.err?.InstructionError;
    // Other top-level failures roll the entire transaction back. In
    // particular a failure before this instruction never reached Jupiter.
    if (!Array.isArray(failed) || failed.length !== 2 || failed[0] !== s.group)
      return { submit, status:'unconfirmed', fills:[] };
    return { ...result, status:'rejected', filled:'0', remaining:result.requested };
  }
  let total = 0n,
    closed = false;
  function apply(e, id, time) {
    if (e.kind === 'swap') {
      check(e.request === s.request);
      return;
    }
    check(
      e.owner === plan.account && e.change === 1 && e.side === s.side && (e.request ?? null) === s.request,
    );
    if (e.kind === 'close') {
      check(!closed && (!e.executed || total === s.size));
      closed = true;
      return;
    }
    check(
      e.pool === pool &&
        e.position === s.position &&
        e.mint === jupiterMints[plan.symbol] &&
        e.custody === custody[plan.symbol],
    );
    if (e.kind === 'create') {
      check(id === submit && e.size === s.size);
      return;
    }
    check(!closed && e.size > 0n && e.price > 0n && !result.fills.some((f) => f.id === id));
    if (s.triggerPrice != null && !withinLimit(plan.side,e.price * scale,s.triggerPrice))
      throw Error(tr('約定価格が保存した指値の範囲外です。','A fill price is outside the limit.'));
    result.fills.push({
      id,
      size: textAmount(e.size * scale),
      price: textAmount(e.price * scale),
      time: time * 1000,
    });
    total += e.size;
    check(total <= s.size);
  }
  const made = events(t, s.group);
  check(
    s.request
      ? made.filter((e) => e.kind === 'create').length === 1 && made[0]?.kind === 'create'
      : made.length === 1 && made[0].kind === 'fill',
  );
  for (const e of made) apply(e, submit, tx.blockTime);
  if (s.request) {
    // The entire suffix must overlap the exact creation transaction. Any gap
    // or recycled request address keeps this order unresolved.
    const rows = await rpc('getSignaturesForAddress', [s.request, { commitment: 'finalized', limit: 32 }]);
    check(Array.isArray(rows) && rows.length <= 32 &&
      rows.every(r=>r && (!Object.hasOwn(r,'confirmationStatus') || r.confirmationStatus === 'finalized')));
    const start = rows.findIndex((r) => r.signature === submit);
    check(
      start >= 0 &&
        rows[start].slot === tx.slot &&
        rows[start].err === null &&
        new Set(rows.map((r) => r.signature)).size === rows.length,
    );
    let slot = tx.slot, blockTime = tx.blockTime;
    for (const row of rows.slice(0, start).reverse()) {
      check(
        jupiterSignature(row.signature) &&
          Number.isSafeInteger(row.slot) &&
          row.slot > slot &&
          Object.hasOwn(row, 'err'),
      );
      slot = row.slot;
      if (row.err !== null) continue;
      const next = transaction(await get(row.signature), row.signature);
      check(next.tx.slot === slot && next.tx.meta.err === null && next.keys.includes(s.request) &&
        next.tx.blockTime >= blockTime);
      blockTime = next.tx.blockTime;
      const found = events(next).filter((e) => e.request === s.request);
      check(found.length && !found.some((e) => e.kind === 'create'));
      for (const e of found) apply(e, row.signature, next.tx.blockTime);
    }
  } else check(total === s.size);
  return {
    ...result,
    status:
      total === s.size
        ? 'filled'
        : closed
          ? total
            ? 'partialCanceled'
            : 'canceled'
          : total
            ? 'partial'
            : 'accepted',
    filled: textAmount(total * scale),
    remaining: textAmount((s.size - total) * scale),
  };
}
