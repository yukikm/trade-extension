// GMTrade Store IDL and SDK revision 15bedeb8be949184e248bd502a2d46b154176e0b.
// See docs/gmtrade-history.md for the wire format and conversion sources.
import { UNIT, decimal, textAmount } from './decimal.js';
import { backfillReviewSpot } from './review-spot.js';
import { nativeScope, nativeSpotSource, selectionNote } from './native-position-review.js';

const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const AUTHORITY = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const TRADE_TAG = [228, 69, 165, 46, 81, 203, 154, 29, 189, 219, 127, 211, 78, 230, 97, 238];
const RPC = 'https://api.mainnet-beta.solana.com';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const INDEXER = 'https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql';
// GMTrade marketInfos keyed by the pool's market token (not a token name).
// All three index the 9-decimal SOL feed. The IDL stores quantity in atoms.
const SOL_POOLS = new Map([
  ['xiLDzynfr7JEoYinAEunZtdz9ubjVAqa5Ap7gJ9y43L', 'SOL/USD [WSOL-WSOL]'],
  ['BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW', 'SOL/USD [WSOL-USDC]'],
  ['6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', 'SOL/USD [USDC-USDC]'],
]);
const PAGE = 8;
const DISPLAY_PAGE = 100;

function base58Bytes(value, limit) {
  if (typeof value !== 'string' || !value.length || value.length > limit)
    throw new Error('Base58データの長さが不正です。');
  let number = 0n;
  for (const char of value) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error('Base58以外の文字が含まれています。');
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number) {
    bytes.push(Number(number % 256n));
    number /= 256n;
  }
  for (let i = 0; value[i] === '1'; i++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

function base58(bytes) {
  let result = '',
    n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  while (n) {
    result = ALPHABET[Number(n % 58n)] + result;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    result = '1' + result;
  }
  return result;
}

function validKey(value) {
  return (
    typeof value === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) &&
    base58Bytes(value, 44).length === 32
  );
}

function fixedUsd(raw) {
  const unsigned = raw < 0n ? -raw : raw;
  const digits = unsigned.toString().padStart(21, '0');
  const fraction = digits.slice(-20).replace(/0+$/, '');
  return (raw < 0n ? '-' : '') + digits.slice(0, -20) + (fraction ? '.' + fraction : '');
}

function decodeTrade(bytes, signature, slot) {
  if (!TRADE_TAG.every((byte, i) => bytes[i] === byte)) return null;
  if (bytes.length !== 1248) throw new Error('TradeEventのサイズが対応版と異なります。');
  let offset = 16;
  const skip = (count) => {
    offset += count;
  };
  const key = () => {
    const value = base58(bytes.subarray(offset, offset + 32));
    offset += 32;
    return value;
  };
  function integer(size, signed = false) {
    let n = 0n;
    for (let i = offset + size - 1; i >= offset; i--) n = n * 256n + BigInt(bytes[i]);
    offset += size;
    return signed ? BigInt.asIntN(size * 8, n) : n;
  }
  function state() {
    const id = integer(8);
    skip(24);
    const tokens = integer(16),
      collateral = integer(16),
      usd = integer(16);
    skip(4 * 16 + 128);
    return { id, tokens, collateral, usd };
  }
  const flags = Number(integer(1));
  skip(7);
  const trade = integer(8);
  skip(32); // keeper authority
  const store = key(),
    market = key(),
    user = key(),
    position = key(),
    order = key();
  skip(32);
  const ts = integer(8, true),
    tradeSlot = integer(8);
  const before = state(),
    after = state();
  if (tradeSlot !== BigInt(slot)) throw new Error('イベントのスロットが一致しません。');
  skip(80); // EventTransferOut and trailing padding
  const prices = {};
  for (const token of ['index', 'long', 'short']) prices[token] = { min: integer(16), max: integer(16) };
  const execution = integer(16),
    impact = integer(16, true),
    impactDiff = integer(16);
  const pnl = integer(16, true),
    uncappedPnl = integer(16, true);
  const receiver = integer(16),
    pool = integer(16),
    liquidation = integer(16),
    liquidationReceiver = integer(16);
  const borrow = integer(16),
    borrowReceiver = integer(16),
    funding = integer(16),
    claimLong = integer(16),
    claimShort = integer(16);
  return tradeView({
    signature, slot, flags, trade, store, market, user, position, order, ts, before, after, prices,
    execution, impact, impactDiff, pnl, uncappedPnl, receiver, pool, liquidation,
    liquidationReceiver, borrow, borrowReceiver, funding, claimLong, claimShort,
  });
}

function tradeView({
  signature, recordId, slot, flags, trade, store, market, user, position, order, ts, before, after,
  prices, execution, impact, impactDiff, pnl, uncappedPnl, receiver, pool, liquidation,
  liquidationReceiver, borrow, borrowReceiver, funding, claimLong, claimShort,
}) {
  if (
    flags > 7 ||
    trade !== after.id ||
    trade <= before.id ||
    ts < 0n ||
    ts > 8640000000000n
  )
    throw new Error('イベントの時刻・スロット・建玉の版が不整合です。');
  const increase = (flags & 4) !== 0;
  if (
    increase
      ? after.tokens < before.tokens || after.usd < before.usd
      : after.tokens > before.tokens || after.usd > before.usd
  ) {
    throw new Error('イベントの方向と数量の増減が一致しません。');
  }
  if (liquidationReceiver > liquidation || borrowReceiver > borrow)
    throw new Error('費用の小計が総額を超えています。');
  const collateral = (flags & 2) !== 0 ? 'long' : 'short';
  const cost = (amount, token = collateral) => ({
    atoms: String(amount),
    token,
    valueUsd: amount === 0n ? '0' : prices[token].min > 0n ? fixedUsd(amount * prices[token].min) : null,
  });
  const action =
    after.tokens === before.tokens
      ? '担保等の変更'
      : increase
        ? before.tokens === 0n
          ? '新規'
          : '増玉'
        : after.tokens === 0n
          ? '最終決済'
          : '部分決済';
  return {
    ...(recordId ? { recordId } : { signature }),
    slot,
    time: Number(ts) * 1000,
    store,
    market,
    user,
    position,
    order,
    ...(SOL_POOLS.has(market) ? { symbol: 'SOL', marketName: SOL_POOLS.get(market),
      quantitySol: textAmount((increase ? after.tokens - before.tokens : before.tokens - after.tokens) * UNIT / 1000000000n),
      executionUsd: textAmount(decimal(fixedUsd(execution)) * 1000000000n) } : {}),
    tradeId: String(trade),
    previousId: String(before.id),
    side: flags & 1 ? 'long' : 'short',
    action,
    beforeAtoms: String(before.tokens),
    afterAtoms: String(after.tokens),
    deltaAtoms: String(increase ? after.tokens - before.tokens : before.tokens - after.tokens),
    beforeUsd: fixedUsd(before.usd),
    afterUsd: fixedUsd(after.usd),
    executionPerAtom: fixedUsd(execution),
    impact: fixedUsd(impact),
    impactDiff: fixedUsd(impactDiff),
    pnl: fixedUsd(pnl),
    uncappedPnl: fixedUsd(uncappedPnl),
    fees: {
      order: cost(receiver + pool),
      liquidation: cost(liquidation),
      borrowing: cost(borrow),
      funding: cost(funding),
      claimLong: cost(claimLong, 'long'),
      claimShort: cost(claimShort, 'short'),
    },
  };
}

/** Extract actual Store CPI events from Solana getTransaction (encoding=json). */
export function decodeGmtradeTransaction(input) {
  const tx = input?.jsonrpc === '2.0' ? input.result : input;
  if (!tx?.meta || !Object.hasOwn(tx.meta, 'err'))
    throw new Error('トランザクションの成否を確認できません。');
  if (tx.meta.err !== null) return { failed: true, events: [] };
  if (tx.version !== undefined && tx.version !== 'legacy' && tx.version !== 0)
    throw new Error('対応するトランザクション版はlegacyとv0です。');
  const message = tx.transaction?.message;
  const sig = tx.transaction?.signatures?.[0];
  if (base58Bytes(sig, 88).length !== 64 || !Number.isSafeInteger(tx.slot) || tx.slot < 0)
    throw new Error('署名またはスロットが不正です。');
  if (!Array.isArray(message?.accountKeys) || !Array.isArray(tx.meta.innerInstructions))
    throw new Error('encoding=jsonのアカウント・内部命令が必要です。');
  const loaded = tx.meta.loadedAddresses;
  if (
    message.addressTableLookups?.length &&
    (!Array.isArray(loaded?.writable) || !Array.isArray(loaded?.readonly))
  ) {
    throw new Error('v0の参照先アドレスが不足しています。');
  }
  const keys = [...message.accountKeys, ...(loaded?.writable ?? []), ...(loaded?.readonly ?? [])];
  if (keys.some((k) => typeof k !== 'string'))
    throw new Error('getTransactionのencoding=jsonを使用してください。');
  const events = [];
  for (const group of tx.meta.innerInstructions) {
    for (const [index, ix] of group.instructions.entries()) {
      if (
        keys[ix.programIdIndex] !== PROGRAM ||
        ix.accounts?.length !== 1 ||
        keys[ix.accounts[0]] !== AUTHORITY
      )
        continue;
      const event = decodeTrade(base58Bytes(ix.data, 32000), sig, tx.slot);
      if (event) events.push({ ...event, instruction: group.index + '.' + index });
    }
  }
  return { failed: false, events };
}

const eventKey = (e) => e.recordId ?? e.signature + '/' + e.instruction;

function orderAndCheck(events) {
  const identity = new Set(),
    last = new Map();
  const sorted = [...events].sort(
    (a, b) =>
      a.slot - b.slot ||
      (BigInt(a.tradeId) < BigInt(b.tradeId) ? -1 : BigInt(a.tradeId) > BigInt(b.tradeId) ? 1 : 0)
  );
  return sorted
    .filter((e) => {
      const key = eventKey(e);
      if (identity.has(key)) return false;
      identity.add(key);
      return true;
    })
    .map((e) => {
      const prior = last.get(e.position);
      const continuous = prior
        ? prior.store === e.store &&
          prior.market === e.market &&
          prior.user === e.user &&
          prior.side === e.side && prior.time <= e.time &&
          prior.afterAtoms === e.beforeAtoms &&
          prior.afterUsd === e.beforeUsd &&
          (prior.tradeId === e.previousId || (prior.afterAtoms === '0' && e.previousId === '0'))
        : e.beforeAtoms === '0' && e.beforeUsd === '0';
      last.set(e.position, e);
      return { ...e, continuous };
    });
}

export function importGmtrade(input) {
  const rows = Array.isArray(input) ? input : [input];
  if (!rows.length || rows.length > 2000)
    throw new Error('一度に1〜2,000件のトランザクションを読み込めます。');
  let failed = 0;
  const events = [];
  rows.forEach((r, i) => {
    try {
      const decoded = decodeGmtradeTransaction(r);
      if (decoded.failed) failed++;
      else events.push(...decoded.events);
    } catch (e) {
      throw new Error('取引 ' + (i + 1) + '　' + e.message);
    }
  });
  return { events: orderAndCheck(events), failed, examined: rows.length };
}

export async function gmtradePage(position, { before, fetcher = fetch, signal } = {}) {
  if (!validKey(position)) throw new Error('32バイトの建玉アドレスを入力してください。');
  async function rpc(method, params) {
    const response = await fetcher(RPC, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      referrerPolicy: 'no-referrer',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10_000)]) : AbortSignal.timeout(10_000),
    });
    if (!response.ok)
      throw new Error('Solana RPC HTTP ' + response.status + '。時間を空けて再試行してください。');
    const data = await response.json();
    if (data?.error || !Object.hasOwn(data ?? {}, 'result'))
      throw new Error('Solana RPC で履歴を取得できません。');
    return data.result;
  }
  const list = await rpc('getSignaturesForAddress', [
    position,
    { limit: PAGE, commitment: 'finalized', ...(before ? { before } : {}) },
  ]);
  if (!Array.isArray(list) || list.length > PAGE) throw new Error('署名一覧の形式が不正です。');
  const events = [];
  let examined = 0,
    failed = 0,
    unavailable = 0,
    stopReason = null,
    cursor = before;
  for (const entry of list) {
    if (
      !entry ||
      !Object.hasOwn(entry, 'err') ||
      base58Bytes(entry.signature, 88).length !== 64 ||
      entry.signature === cursor
    )
      throw new Error('署名の形式またはページ送りが不正です。');
    if (entry.err !== null) failed++;
    else {
      let tx;
      try {
        tx = await rpc('getTransaction', [
          entry.signature,
          { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
        ]);
      } catch (e) {
        if (!examined) throw e;
        stopReason = e.message;
        break;
      }
      if (!tx) unavailable++;
      else {
        if (tx.transaction?.signatures?.[0] !== entry.signature)
          throw new Error('照会した署名と応答が一致しません。');
        const decoded = decodeGmtradeTransaction(tx);
        if (decoded.failed) failed++;
        else events.push(...decoded.events.filter((e) => e.position === position));
      }
    }
    cursor = entry.signature;
    examined++;
  }
  return {
    events: orderAndCheck(events),
    examined,
    failed,
    unavailable,
    stopReason,
    next: stopReason || list.length === PAGE ? cursor : null,
  };
}

const historyQuery = `query AccountTradeEvents($owner: String!, $before: String!) {
  tradeEvents(where: { user_eq: $owner, id_lt: $before }, orderBy: id_DESC, limit: 100) {
    id user store marketToken position order slot ts flags tradeId beforeTradeId afterTradeId
    beforeSizeInTokens afterSizeInTokens beforeSizeInUsd afterSizeInUsd executionPrice
    priceImpactValue priceImpactDiff pnlPnl pnlUncappedPnl pricesLongMin pricesShortMin
    feesOrderFeeForReceiverAmount feesOrderFeeForPoolAmount feesLiquidationFeeAmount
    feesLiquidationFeeForReceiverAmount feesTotalBorrowingFeeAmount feesBorrowingFeeForReceiverAmount
    feesFundingFeeAmount feesClaimableFundingFeeLongTokenAmount feesClaimableFundingFeeShortTokenAmount
  }
}`;
const recordKey = /^\d{12}-[1-9A-HJ-NP-Za-km-z]{5}-\d{6}-\d{6}(?:-\d{6})+$/;

function indexedTrade(row, owner) {
  if (row?.user !== owner || ![row.store, row.marketToken, row.position, row.order].every(validKey))
    throw new Error('GMTradeの口座または建玉を照合できません。');
  function integer(key, signed = false) {
    const raw = row[key];
    if (typeof raw !== 'string' || !(signed ? /^-?\d{1,39}$/ : /^\d{1,39}$/).test(raw))
      throw new Error('GMTradeイベントの数値を確認できません。');
    return BigInt(raw);
  }
  const slot = Number(integer('slot'));
  const time = typeof row.ts === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.0+)?Z$/.test(row.ts)
    ? Date.parse(row.ts) : NaN;
  if (!Number.isSafeInteger(slot) || !Number.isSafeInteger(time) ||
      new Date(time).toISOString().slice(0, 19) !== row.ts.slice(0, 19) || Number(row.id.split('-')[0]) !== slot)
    throw new Error('GMTradeイベントの時刻・スロットが不正です。');
  const state = (prefix) => ({
    id: integer(prefix + 'TradeId'), tokens: integer(prefix + 'SizeInTokens'), usd: integer(prefix + 'SizeInUsd'),
  });
  return tradeView({
    recordId: row.id, slot, flags: Number(integer('flags')), trade: integer('tradeId'), user: owner,
    market: row.marketToken, position: row.position, store: row.store, order: row.order, ts: BigInt(time / 1000),
    before: state('before'), after: state('after'),
    prices: { long: { min: integer('pricesLongMin') }, short: { min: integer('pricesShortMin') } },
    execution: integer('executionPrice'), impact: integer('priceImpactValue', true), impactDiff: integer('priceImpactDiff'),
    pnl: integer('pnlPnl', true), uncappedPnl: integer('pnlUncappedPnl', true),
    receiver: integer('feesOrderFeeForReceiverAmount'), pool: integer('feesOrderFeeForPoolAmount'),
    liquidation: integer('feesLiquidationFeeAmount'), liquidationReceiver: integer('feesLiquidationFeeForReceiverAmount'),
    borrow: integer('feesTotalBorrowingFeeAmount'), borrowReceiver: integer('feesBorrowingFeeForReceiverAmount'),
    funding: integer('feesFundingFeeAmount'), claimLong: integer('feesClaimableFundingFeeLongTokenAmount'),
    claimShort: integer('feesClaimableFundingFeeShortTokenAmount'),
  });
}

export async function gmtradeOwnerPage(owner, { before = null, fetcher = fetch, signal } = {}) {
  if (!validKey(owner) || (before !== null && !recordKey.test(before)))
    throw new Error('GMTradeの口座アドレスまたはページ位置が不正です。');
  const response = await fetcher(INDEXER, {
    method: 'POST', redirect: 'error', credentials: 'omit', referrerPolicy: 'no-referrer',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ query: historyQuery, variables: { owner, before: before ?? '~' } }),
    signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(10000)]) : AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('GMTrade口座履歴 HTTP ' + response.status);
  const payload = await response.json();
  const rows = payload?.data?.tradeEvents;
  if (payload?.errors?.length || !Array.isArray(rows) || rows.length > 100)
    throw new Error('GMTradeの口座履歴の形式を確認できません。');
  let cursor = before ?? '~';
  const parsed = rows.map((row) => {
    if (typeof row?.id !== 'string' || !recordKey.test(row.id) || row.id >= cursor)
      throw new Error('GMTradeの取得順・イベントIDを照合できません。');
    cursor = row.id;
    return indexedTrade(row, owner);
  });
  return { events: orderAndCheck(parsed), examined: rows.length, next: rows.length === 100 ? cursor : null,
    unavailable: 0, failed: 0 };
}

// Keep each opening-to-flat lifecycle independent, even when the same position
// address is reused. A missing opening or an intermediate gap invalidates the
// lifecycle totals. Claimable funding stays separate from actual paid costs.
export function gmtradePositions(events) {
  const current = new Map(), positions = [];
  for (const e of orderAndCheck(events)) {
    const key = [e.store, e.market, e.user, e.position, e.side].join('/');
    let p = current.get(key);
    if (!p || (e.action === '新規' && e.beforeAtoms === '0')) {
      if (p) p.complete = false;
      p = { position: e.position, user: e.user, market: e.market, marketName: e.marketName, symbol: e.symbol,
        side: e.side, openedAt: e.time,
        complete: e.action === '新規' && e.beforeUsd === '0', closed: false, events: [] };
      positions.push(p);
      current.set(key, p);
    } else p.complete &&= e.continuous;
    p.events.push(e);
    p.lastAt = e.time;
    if (e.action === '最終決済' && e.afterUsd === '0') {
      p.closed = true;
      current.delete(key);
    }
  }
  return positions.map((p) => {
    const total = (amounts) => amounts.some((x) => x == null) ? null :
      textAmount(amounts.reduce((sum, value) => sum + decimal(value), 0n));
    const complete = p.closed && p.complete;
    const gross = complete ? total(p.events.map((e) => e.pnl)) : null;
    const fees = Object.fromEntries(['order','liquidation','borrowing','funding','claimLong','claimShort'].map((name) =>
      [name, complete ? total(p.events.map((e) => e.fees[name].valueUsd)) : null]
    ));
    const paid = total([fees.order, fees.liquidation, fees.borrowing, fees.funding]);
    const afterCosts = gross !== null && paid !== null ? textAmount(decimal(gross) - decimal(paid)) : null;
    return { ...p, gross, fees, afterCosts };
  }).sort((a, b) => b.lastAt - a.lastAt || b.events.at(-1).slot - a.events.at(-1).slot);
}

function element(tag, text, cls) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  if (cls) node.className = cls;
  return node;
}

function eventDetails(e) {
  const details = element('details'),
    time = new Date(e.time).toISOString().slice(0, 19).replace('T', ' ');
  details.append(
    element(
      'summary',
      time +
        ' UTC · ' +
        (e.side === 'long' ? 'ロング' : 'ショート') +
        ' ' +
        e.action +
        ' · 約定PnL ' +
        e.pnl +
        ' USD'
    )
  );
  const fields = [
    [
      '履歴の接続',
      e.continuous ? '読込範囲内で開始または前回の残高と一致' : '開始前の状態または中間イベントが未確認',
    ],
    ['建玉 / 口座', e.position + ' / ' + e.user],
    ['市場トークン / 注文', e.market + ' / ' + e.order],
    ['取引ID / スロット', e.tradeId + ' / ' + e.slot],
    [
      '建玉（指数トークン最小単位）',
      e.beforeAtoms + ' → ' + e.afterAtoms + '（約定数量 ' + e.deltaAtoms + '）',
    ],
    ['建玉（USD）', e.beforeUsd + ' → ' + e.afterUsd],
    ['約定価格（USD / 指数トークン最小単位）', e.executionPerAtom],
    ['約定PnL / 上限適用前（USD）', e.pnl + ' / ' + e.uncappedPnl],
    ['価格影響 / 差額（USD）', e.impact + ' / ' + e.impactDiff],
  ];
  if (e.symbol === 'SOL') fields.push(['SOL建玉の約定', e.marketName + ' · ' + e.quantitySol + ' SOL @ ' + e.executionUsd + ' USD / SOL']);
  for (const [key, label] of Object.entries({
    order: '注文手数料',
    liquidation: '清算手数料',
    borrowing: '借入料',
    funding: '支払資金調達料',
    claimLong: '請求可能額（long token）',
    claimShort: '請求可能額（short token）',
  })) {
    const fee = e.fees[key];
    fields.push([
      label,
      fee.atoms + ' ' + fee.token + ' token 最小単位（参考換算 ' + (fee.valueUsd ?? '—') + ' USD）',
    ]);
  }
  const list = element('dl');
  for (const [label, value] of fields) {
    const item = element('dd', value);
    item.style.overflowWrap = 'anywhere';
    list.append(element('dt', label), item);
  }
  details.append(list);
  const link = element('a', 'Solana Explorerで照合');
  link.href = e.signature ? 'https://explorer.solana.com/tx/' + e.signature :
    'https://explorer.solana.com/address/' + e.position;
  if (e.recordId) {
    details.append(element('p', 'GMTradeインデクサーのイベントID ' + e.recordId));
    link.textContent = 'Solana Explorerで建玉アドレスを開く';
  }
  link.target = '_blank';
  link.rel = 'noreferrer';
  details.append(link);
  return details;
}

function marketLabel(p, c) {
  return p.marketName + (c ? ' · 開始直前の現物値幅 ' + c.rangePct.toFixed(2) + '%' +
    (c.volumeRatio == null ? '' : ' · 出来高は直前12本の中央値の' + c.volumeRatio.toFixed(2) + '倍') : ' · 開始直前の現物は未照合');
}

function positionDetails(p, marketContext, labels) {
  const outer = element('details');
  const stamp = new Date(p.lastAt).toISOString().slice(0, 19).replace('T', ' ');
  const state = !p.complete ? '履歴不完全' : p.closed ? '決済済み' : '建玉継続';
  outer.append(element('summary', stamp + ' UTC · ' + (p.side === 'long' ? 'ロング' : 'ショート') +
    ' · ' + state + ' · 約定PnL ' + (p.gross ?? '未確定') + (p.gross === null ? '' : ' USD')));
  if (p.marketName) {
    const label = element('p', marketLabel(p, marketContext));
    if (p.complete && p.symbol === 'SOL') labels.set(p, label);
    outer.append(label);
  }
  outer.append(element('p', '建玉 ' + p.position + ' · 市場トークン ' + p.market));
  if (p.closed && p.complete) {
    const usd = (v) => v === null ? '換算不能' : v + ' USD';
    outer.append(element('p', '注文手数料 ' + usd(p.fees.order) + ' · 清算料 ' + usd(p.fees.liquidation) +
      ' · 借入料 ' + usd(p.fees.borrowing) + ' · 支払資金調達料 ' + usd(p.fees.funding)),
      element('p', '記録済み費用控除後（参考） ' + usd(p.afterCosts) +
      ' · 別途請求可能な資金調達額 ' + usd(p.fees.claimLong) + '（long token） / ' + usd(p.fees.claimShort) + '（short token）'));
  }
  outer.append(...p.events.map(eventDetails));
  return outer;
}

export function renderGmtrade(container, { spot = [], selection, spotCache, onSpotChange, signal } = {}) {
  const headline = element('h3', 'GMTrade 約定イベント');
  const help = element(
    'p',
    '公開口座はGMTradeのインデクサーに、建玉アドレスはSolana RPCに照会します。決済済みの建玉を開くと新規・増玉・部分決済と費用を確認できます。'
  );
  const controls = element('div', undefined, 'review-tools');
  const field = element('label');
  const addressLabel = element('span', '公開口座アドレス');
  const address = element('input');
  address.type = 'text';
  address.autocomplete = 'off';
  address.spellcheck = false;
  field.append(addressLabel, address);
  const load = element('button', '履歴を照会'),
    more = element('button', 'さらに古い履歴を取得');
  load.type = more.type = 'button';
  more.hidden = true;
  const fileLabel = element('label', '取引JSONを読み込む');
  const file = element('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  fileLabel.append(file);
  const source = element('select');
  for (const [value, name] of [['owner', '公開口座（GMTrade）'], ['position', '建玉アドレス（Solana RPC）']]) {
    const option = element('option', name);
    option.value = value;
    source.append(option);
  }
  source.value = 'owner';
  const sourceLabel = element('label', '照会先');
  sourceLabel.append(source);
  const view = element('select');
  for (const [value, name] of [['recent', '決済済み建玉・直近100件'], ['all', '読込済みの全建玉'], ['events', '約定イベント']]) {
    const option = element('option', name);
    option.value = value;
    view.append(option);
  }
  view.value = 'recent';
  const viewLabel = element('label', '表示対象');
  viewLabel.append(view);
  const allPages = element('button', '口座の全期間を照会');
  allPages.type = 'button';
  controls.append(sourceLabel, field, load, more, fileLabel, viewLabel, allPages);
  const status = element('p');
  status.setAttribute('role', 'status');
  const pager = element('div', undefined, 'review-tools');
  const newer = element('button', '新しい100件'), older = element('button', '古い100件');
  const range = element('span');
  newer.type = older.type = 'button';
  pager.append(newer, range, older);
  pager.hidden = true;
  const rows = element('div'),
    note = element(
      'p',
      'PnLは取引所イベントの記録値です。費用のUSD換算にはイベント時点の各トークンの最低オラクル価格を使います。別イベントのビルダー料、請求可能額の実受領、ネットワーク手数料を含む確定純損益は未照合です。'
    );
  const spotButton = element('button', 'GMTrade建玉の過去のSOL現物足を取得');
  spotButton.type = 'button';
  spotButton.hidden = true;
  const matchStatus = element('p');
  matchStatus.setAttribute('role', 'status');
  const market = nativeSpotSource(spot, selection, spotCache), { context } = market;
  const marketLabels = new Map();
  let spotController, spotNote = '', displayed = new Map();
  controls.append(spotButton);
  container.replaceChildren(headline, help, controls, status, pager, rows, matchStatus, note);
  let events = [],
    next = null,
    offset = 0,
    positions = [],
    originLabel = '',
    run,
    examined = 0,
    failed = 0,
    unavailable = 0;
  function reset() {
    run?.abort();
    spotController?.abort();
    spotController = null;
    spotNote = '';
    spotButton.hidden = true;
    matchStatus.textContent = '';
    next = null;
    offset = 0;
    events = [];
    positions = [];
    originLabel = '';
    examined = failed = unavailable = 0;
    marketLabels.clear();
    displayed.clear();
    rows.replaceChildren();
    pager.hidden = true;
    more.hidden = true;
    load.disabled = allPages.disabled = false;
    status.textContent = '';
  }
  signal?.addEventListener('abort', reset, { once: true });
  function positionScope() {
    const source = view.value === 'recent' ? positions.filter((p) => p.closed) : positions;
    return nativeScope('gmtrade', source, view.value === 'recent', market.selection(), context);
  }
  function drawPage() {
    const { shown } = positionScope();
    let items = shown;
    if (view.value === 'events') {
      const visible = selection && new Set(shown.flatMap((p) => p.events.map(eventKey)));
      items = [...events].reverse().filter((e) => !visible || visible.has(eventKey(e)));
    }
    offset = Math.min(offset, Math.floor(Math.max(0, items.length - 1) / DISPLAY_PAGE) * DISPLAY_PAGE);
    const page = items.slice(offset, offset + DISPLAY_PAGE);
    const previous = displayed;
    displayed = new Map(page.map((item) => [item, previous.get(item) ?? (view.value === 'events' ? eventDetails(item) :
      positionDetails(item, item.complete && item.symbol === 'SOL' ? context(item) : null, marketLabels))]));
    for (const p of marketLabels.keys()) if (!displayed.has(p)) marketLabels.delete(p);
    rows.replaceChildren(...displayed.values());
    range.textContent = (offset + 1) + '〜' + (offset + page.length) + '件目';
    newer.disabled = offset === 0;
    older.disabled = offset + DISPLAY_PAGE >= items.length;
    pager.hidden = items.length <= DISPLAY_PAGE;
    more.hidden = !next || !older.disabled;
  }
  function solPositions() {
    return positionScope().eligible;
  }
  function refreshMarketLabels() {
    spotCoverage();
    if (selection) drawPage();
    for (const [p, label] of marketLabels) label.textContent = marketLabel(p, context(p));
  }
  function spotCoverage() {
    const { eligible: sol, shown } = positionScope();
    const windows = market.windows(sol);
    spotButton.hidden = !windows.length;
    spotButton.disabled = Boolean(spotController);
    matchStatus.textContent = (sol.length ? '開始を確認できたSOL建玉 ' + sol.length + '件 · CoinGecko現物足照合 ' +
      sol.filter((item) => context(item)).length + '件（Orca SOL/USDC、5分足の確定時に利用可能と仮定）。' : '') +
      selectionNote(market.selection(), shown.length) +
      (selection && shown.length ? '費用はオラクルによる参考換算で、請求可能な資金調達額の受領も未確認のため、類似取引の純損益集計を保留しています。' : '') + spotNote;
  }
  spotButton.onclick = async () => {
    if (spotController || signal?.aborted) return;
    const controller = new AbortController();
    spotController = controller;
    spotNote = ' SOL現物履歴を取得しています。';
    spotCoverage();
    const result = await backfillReviewSpot(market.windows(solPositions()), {
      signal: controller.signal, onWindow(bars, asset, times) {
        if (!container.isConnected) return controller.abort();
        market.add(bars, asset, times);
      },
    });
    if (result.completed && container.isConnected) onSpotChange?.();
    if (controller.signal.aborted || !container.isConnected || spotController !== controller) return;
    spotController = null;
    spotNote = result.lastError;
    refreshMarketLabels();
  };
  view.onchange = () => { offset = 0; drawPage(); spotCoverage(); };
  source.onchange = () => {
    reset();
    address.value = '';
    allPages.hidden = source.value !== 'owner';
    addressLabel.textContent = source.value === 'owner' ? '公開口座アドレス' : '建玉アドレス';
  };
  newer.onclick = () => {
    offset -= DISPLAY_PAGE;
    drawPage();
  };
  older.onclick = () => {
    offset += DISPLAY_PAGE;
    drawPage();
  };
  function show(extra) {
    positions = gmtradePositions(events);
    const closes = positions.filter((p) => p.closed);
    spotCoverage();
    drawPage();
    status.textContent =
      '照会 ' +
      examined +
      (originLabel === 'GMTradeインデクサー' ? 'イベント · 約定 ' : '取引 · 約定 ') +
      events.length +
      '件 · 決済済み建玉 ' + closes.length + '件（開始から連続 ' + closes.filter((p) => p.complete).length +
      '件） · 失敗除外 ' +
      failed +
      ' · 取得不能 ' +
      unavailable +
      (originLabel ? ' · ' + originLabel : '') + (extra ? ' · ' + extra : '');
  }
  async function fetchPage(append, throughEnd = false) {
    if (!append) reset();
    const controller = new AbortController();
    run = controller;
    const current = () => container.isConnected && run === controller && !controller.signal.aborted;
    try {
      const key = address.value.trim();
      const byOwner = source.value === 'owner';
      if (!validKey(key)) throw new Error('32バイトの' + (byOwner ? '口座' : '建玉') + 'アドレスを入力してください。');
      const url = byOwner ? INDEXER : RPC;
      originLabel = byOwner ? 'GMTradeインデクサー' : 'Solana RPC';
      load.disabled = more.disabled = allPages.disabled = true;
      status.textContent = originLabel + 'を照会しています。';
      const origin = new URL(url).origin + '/*';
      if (globalThis.chrome?.permissions && !(await chrome.permissions.request({ origins: [origin] }))) {
        throw new Error(originLabel + 'の読み取り権限が必要です。');
      }
      if (!current()) return;
      const query = byOwner ? gmtradeOwnerPage : gmtradePage;
      let cursor = append ? next : null;
      const previousCount = events.length;
      let closesRead = 0;
      const recentCloses = byOwner && !append && view.value === 'recent';
      const merged = [...events];
      do {
        const page = await query(key, { before: cursor, signal: controller.signal });
        if (!current()) return;
        next = cursor = page.next;
        merged.push(...page.events);
        closesRead += page.events.filter((e) => e.action === '最終決済' && e.afterUsd === '0' &&
          (!selection || e.time <= selection.cutoff)).length;
        examined += page.examined;
        failed += page.failed;
        unavailable += page.unavailable;
        const keepReading = cursor && !page.stopReason && (throughEnd || (recentCloses && closesRead < DISPLAY_PAGE));
        if (keepReading) {
          // Preserve the last successful cursor and rows if a later page fails.
          events = merged;
          status.textContent = originLabel + 'を照会中 · 取得済み ' + examined + '件';
        } else {
          events = orderAndCheck(merged);
          if (!selection && view.value === 'events' && append && events.length > previousCount)
            offset = Math.floor(previousCount / DISPLAY_PAGE) * DISPLAY_PAGE;
          show(page.stopReason ?? (next ? '続きあり' : '取得元が返した範囲の末尾'));
          break;
        }
      } while (cursor && current());
    } catch (e) {
      if (current()) {
        if (events.length) {
          events = orderAndCheck(events);
          show(e.message);
        } else status.textContent = e.message;
      }
    } finally {
      if (current()) load.disabled = more.disabled = allPages.disabled = false;
    }
  }
  load.onclick = () => fetchPage(false);
  more.onclick = () => fetchPage(true);
  allPages.onclick = () => {
    if (source.value !== 'owner') return;
    view.value = 'all';
    return fetchPage(false, true);
  };
  address.oninput = reset;
  file.onchange = async () => {
    const choice = file.files[0];
    if (!choice) return;
    reset();
    const controller = new AbortController();
    run = controller;
    try {
      if (choice.size > 16 * 1024 * 1024) throw new Error('ファイルの上限は16 MiBです。');
      const text = await choice.text();
      if (run !== controller || controller.signal.aborted || !container.isConnected) return;
      const result = importGmtrade(JSON.parse(text));
      events = result.events;
      examined = result.examined;
      failed = result.failed;
      originLabel = 'ローカルファイル';
      show('');
    } catch (e) {
      if (!controller.signal.aborted) status.textContent = e.message;
    } finally {
      file.value = '';
    }
  };
  return bars => {
    market.refresh(bars);
    if (events.length) refreshMarketLabels();
  };
}
