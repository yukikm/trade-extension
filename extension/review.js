import { numeric, UNIT as cashScale } from './decimal.js';
import { realizedFillAmounts } from './fill-gross.js';
import { cashTerms, convertedCost } from './cash-terms.js';
import { tr } from './i18n.js';
import { priceIndex, scenario } from './analysis.js';
import { replayScale } from './markets.js';
import { spotFeatures } from './spot-regime.js';
export { hasSpotRegime, matchesSpotRegime } from './spot-regime.js';
// Linear, USD-settled positions. Quantities are base units and costs are signed USD.
const FIVE_MINUTES = 300_000;
const venues = new Set(['bulk', 'pacifica', 'jupiter', 'gmtrade', 'phoenix']);
const amountFields = new Set(['quantity', 'price', 'fee', 'amount', 'gross', 'fees', 'funding', 'rate', 'reportedGross', 'receiptRaw', 'feeUsd', 'grossUsd']);
const key = (...parts) => JSON.stringify(parts);
// Preserve the identity of historic and directly verified positions. A file
// may contain the same event IDs, but never supplies exchange provenance.
export const fileLane = row => row.importSource === 'file' ? ['file'] : [];

function label(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) {
    throw new Error(tr(`${field} は1〜160文字で指定してください。`, `${field} must contain 1 to 160 characters.`));
  }
  return value.trim();
}

const SCALE = 10n ** 18n;

// Expand the JSON number's scientific notation, also accepting exact decimal strings.
function decimal(value, field, positive = false) {
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error(tr(`${field} に数値が必要です。`, `${field} must be a number.`));
  const match = /^(-?)(\d{1,32})(?:\.(\d{1,32}))?(?:[eE]([+-]?\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error(tr(`${field} の数値形式が不正です。`, `Invalid number format for ${field}.`));
  const [, sign, whole, fraction = '', power = 0] = match;
  const digits = whole + fraction;
  const shift = 18 + Number(power) - fraction.length;
  let amount = BigInt(digits);
  if (shift < 0 && amount % 10n ** BigInt(-shift) !== 0n) throw new Error(tr(`${field} は小数18桁までです。`, `${field} allows up to 18 decimal places.`));
  amount = shift < 0 ? amount / 10n ** BigInt(-shift) : amount * 10n ** BigInt(shift);
  if (amount >= 10n ** 50n) throw new Error(tr(`${field} が大きすぎます。`, `${field} is too large.`));
  if (sign) amount = -amount;
  if (positive && amount <= 0n) throw new Error(tr(`${field} は正の値で指定してください。`, `${field} must be positive.`));
  return amount;
}

function decimalString(amount) {
  const absolute = amount < 0n ? -amount : amount;
  const fraction = (absolute % SCALE).toString().padStart(18, '0').replace(/0+$/, '');
  return (amount < 0n ? '-' : '') + (absolute / SCALE).toString() + (fraction ? '.' + fraction : '');
}

function canonical(value, field, positive = false) {
  return decimalString(decimal(value, field, positive));
}

function timestamp(value) {
  let subMs = '';
  if (typeof value === 'string') {
    // Check the supplied calendar date before applying the offset. Date.parse
    // otherwise moves e.g. February 30 into March and can change plan eligibility.
    const parts = /^(\d{4}-\d\d-\d\d)T\d\d:\d\d(?::\d\d(?:\.(\d+))?)?(?:Z|[+-]\d\d:\d\d)$/i.exec(value);
    const date = parts?.[1];
    const day = Date.parse(date);
    // Some engines misread long fractions with leading zeros. Parse only the
    // milliseconds and keep the exact remainder for the stable sort.
    const fraction = parts?.[2] ?? '';
    let end = fraction.length;
    while (end > 3 && fraction[end - 1] === '0') end--;
    subMs = fraction.slice(3, end);
    if (Number.isFinite(day) && new Date(day).toISOString().slice(0, 10) === date &&
        !(subMs && value.slice(11, 13) === '24')) {
      value = Date.parse(fraction ? value.replace(/\.\d+/, '.' + fraction.slice(0, 3).padEnd(3, '0')) : value);
    }
  }
  if (!Number.isSafeInteger(value) || value < Date.UTC(2000, 0) || value > 8.64e15) {
    throw new Error(tr('time はUnixミリ秒またはタイムゾーン付きのISO日時で指定してください。', 'Use Unix milliseconds or an ISO timestamp with a time zone for time.'));
  }
  return { time: value, subMs };
}

export { canonical as canonicalAmount, timestamp as historyTimestamp };

// Canonical fractional digits have no trailing zeros, so lexical comparison
// preserves their order without rounding long fractions through Number.
const compareSubMs = (a = '', b = '') => a < b ? -1 : a > b ? 1 : 0;

// A later fill can share the candle's last millisecond when the venue
// records microseconds or nanoseconds.
export function closedBy(position, cutoff) {
  return Number.isSafeInteger(position.closedAt) &&
    (position.closedAt < cutoff || (position.closedAt === cutoff && !position.closedAfterMs));
}

function eventIdentity(row) {
  if (!row || typeof row !== 'object' || !['fill', 'funding', 'borrow', 'tradeFee', 'rebate', 'liquidation'].includes(row.type))
    throw Error(tr('明細種別を確認してください。', 'Unknown cash or fill record type.'));
  const identity = {
    type: row.type, id: label(row.id, 'id'), venue: label(row.venue, 'venue').toLowerCase(),
    account: label(row.account, 'account'), subaccount: row.subaccount == null ? null : label(row.subaccount, 'subaccount'),
    symbol: row.allocation === 'account' && row.symbol == null ? '@ACCOUNT' : label(row.symbol, 'symbol').toUpperCase(),
    ...(row.idScope != null && { idScope: label(row.idScope, 'idScope') }),
  };
  if (!venues.has(identity.venue))
    throw Error(tr('venue は bulk / pacifica / jupiter / gmtrade / phoenix のいずれかです。', 'Use bulk, pacifica, jupiter, gmtrade or phoenix for venue.'));
  return identity;
}

export const sourceEventKey = row => key(row.venue, row.account, row.subaccount, row.symbol, row.type, row.id, row.idScope, ...fileLane(row));

export function parseHistory(input, { allowSettlements = false, stored = false } = {}) {
  let file = input;
  if (typeof input === 'string') {
    try {
      // Read the decimal token before conversion through binary floating point
      // can turn a partial close into a full one or round away fees.
      file = JSON.parse(input, (field, value, context) =>
        typeof value === 'number' && amountFields.has(field) ? context?.source ?? value : value
      );
    } catch {
      throw new Error(tr('JSONを読み取れません。形式を確認してください。', 'Cannot read the JSON. Check the file format.'));
    }
  }
  if (file?.version !== 1 || file?.startsFlat !== true || !Array.isArray(file.events)) {
    throw new Error(
      tr('version: 1、startsFlat: true、events 配列が必要です。各銘柄の建玉がゼロの時点から取り込んでください。', 'The file requires version: 1, startsFlat: true and an events array. Start with a zero position in each market.')
    );
  }
  if (!stored && typeof input === 'string' && file.events.length > 30_000) throw new Error(tr('1ファイルの上限は30,000件です。', 'Each file can contain up to 30,000 events.'));
  const seen = new Set();
  const rows = file.events.map((row, index) => {
    try {
      const source = eventIdentity(row);
      const { time, subMs: isoTail } = timestamp(row.time);
      // Keep numeric millisecond timestamps compatible with existing order links.
      const subMs = typeof row.time === 'number' ? row.subMs ?? '' : isoTail;
      if (typeof subMs !== 'string' || (subMs && !/^\d*[1-9]$/.test(subMs)))
        throw new Error(tr('subMs はミリ秒未満の末尾のゼロを除いた数字で指定してください。', 'For subMs, use digits after the millisecond with trailing zeros removed.'));
      const event = {
        ...source,
        ...(row.sourceOrder != null && { sourceOrder: row.sourceOrder }),
        time,
        ...(subMs && { subMs }),
        ...(stored && ['exchange', 'file'].includes(row.importSource) ? { importSource: row.importSource } : {}),
      };
      if (event.sourceOrder != null && (!Number.isSafeInteger(event.sourceOrder) || event.sourceOrder < 0))
        throw Error(tr('sourceOrder は0以上の安全な整数で指定してください。', 'sourceOrder must be a nonnegative safe integer.'));
      const identity = sourceEventKey(event);
      if (seen.has(identity)) throw new Error(tr('同じIDの履歴が重複しています。', 'Duplicate event ID in the same market.'));
      seen.add(identity);
      if (row.type === 'fill') {
        if (!['buy', 'sell'].includes(row.side)) throw new Error(tr('side は buy または sell です。', 'Use buy or sell for side.'));
        event.side = row.side;
        event.quantity = canonical(row.quantity, 'quantity', true);
        event.price = canonical(row.price, 'price', true);
        event.fee = canonical(row.fee, 'fee');
        if (allowSettlements && event.venue === 'bulk' && row.liquidation != null) {
          const { reported, before, after } = row.liquidation;
          event.liquidation = { reported: canonical(reported, 'reported', true),
            before: canonical(before, 'before'), after: canonical(after, 'after') };
        }
        if (allowSettlements && row.settlement != null) {
          const v = row.settlement;
          if (event.venue !== 'bulk' || v.source !== 'BULK closed positions') throw new Error(tr('決済集計の出典が不正です。', 'Invalid settlement source.'));
          event.settlement = {source:v.source, gross:canonical(v.gross, 'gross'),
            fees:canonical(v.fees, 'fees'), funding:canonical(v.funding, 'funding'),
            ...(v.coverageLimited === true && { coverageLimited: true })};
        }
        if (row.orderId != null) event.orderId = label(row.orderId, 'orderId');
        if (row.planId != null) event.planId = label(row.planId, 'planId');
      } else {
        event.amount = canonical(row.amount, 'amount');
      }
      // Optional references copied from a source execution or fee receipt.
      // The scope is the original entry fill's scope in this same position.
      if (row.entryAllocations != null) {
        if (!Array.isArray(row.entryAllocations) || !row.entryAllocations.length || row.entryAllocations.length > 1000 ||
            row.allocation === 'account') throw Error(tr('入口約定の配分明細が不正です。', 'Invalid entry-fill allocation receipt.'));
        event.entryAllocations = row.entryAllocations.map(ref => ({
          fillId: label(ref.fillId, 'fillId'), ...(ref.idScope != null && { idScope: label(ref.idScope, 'idScope') }),
          ...(event.type === 'fill' ? { quantity: canonical(ref.quantity, 'quantity', true),
            ...(ref.feeUsd != null && { feeUsd: canonical(ref.feeUsd, 'feeUsd') }),
            ...(ref.grossUsd != null && { grossUsd: canonical(ref.grossUsd, 'grossUsd') }) }
            : { amount: canonical(ref.amount, 'amount') }),
        }));
      }
      if (row.allocation != null) {
        if (row.type === 'fill' || !['account','position'].includes(row.allocation)) throw Error('Invalid payment allocation.');
        event.allocation = row.allocation;
      }
      if (row.coverageHold === true && row.allocation === 'account') event.coverageHold = true;
      if (row.cash != null) event.cash = cashTerms(row.cash, time, event.type === 'fill' ? event.fee : event.amount);
      if (row.reportedGross != null && row.type === 'fill') event.reportedGross = canonical(row.reportedGross, 'reportedGross');
      if (row.receiptField != null) event.receiptField = label(row.receiptField, 'receiptField');
      if (row.receiptRaw != null) {
        if (typeof row.receiptRaw !== 'string' || !/^-?\d{1,32}(?:\.\d{1,30})?(?:[eE][+-]?\d{1,2})?$/.test(row.receiptRaw))
          throw Error('Invalid original receipt.');
        event.receiptRaw = row.receiptRaw;
      }
      return { event, subMs };
    } catch (error) {
      throw new Error(`events[${index}]　${error.message}`);
    }
  });
  // Stable ties preserve the export's sequence on import and reload.
  rows.sort((a, b) => a.event.time - b.event.time || compareSubMs(a.subMs, b.subMs));
  const result = { version: 1, startsFlat: true };
  if (!stored && file.cancelledEvents !== undefined) {
    if (!Array.isArray(file.cancelledEvents) || file.cancelledEvents.length > 30_000) throw Error(tr('cancelledEvents の形式が不正です。', 'Invalid cancelledEvents list.'));
    result.cancelledEvents = file.cancelledEvents.map(row => {
      const target = eventIdentity(row), id = sourceEventKey(target);
      if (seen.has(id)) throw Error(tr('同じ明細を二重に指定できません。', 'An event cannot appear twice or be both present and cancelled.'));
      seen.add(id);
      return target;
    });
  }
  if (!rows.some(({ event }) => event.sourceOrder != null)) return { ...result, events: rows.map(row => row.event) };
  const ties = new Map();
  for (const [i, { event }] of rows.entries()) {
    const group = key(event.venue, event.account, event.subaccount, event.symbol, ...fileLane(event), event.time, event.subMs);
    if (!ties.has(group)) ties.set(group, []);
    ties.get(group).push(i);
  }
  for (const indices of ties.values()) {
    if (indices.length < 2 || !indices.some(i => rows[i].event.sourceOrder != null)) continue;
    const sorted = indices.map(i => rows[i]).sort((a, b) => a.event.sourceOrder - b.event.sourceOrder);
    const orders = sorted.map(({event}) => event.sourceOrder);
    if (orders.some(order => order == null) || new Set(orders).size !== orders.length)
      throw Error(tr('同時刻明細の sourceOrder が不足または重複しています。', 'Missing or duplicate sourceOrder among simultaneous records.'));
    indices.forEach((index, i) => { rows[index] = sorted[i]; });
  }
  return { ...result, events: rows.map(row => row.event) };
}

function startPosition(e, side) {
  return {
    id: key(e.venue, e.account, e.subaccount, e.symbol, e.id, side, ...(e.idScope != null ? ['idScope', e.idScope] : []), ...fileLane(e)),
    ...(e.importSource && { importSource: e.importSource }),
    account: e.account,
    subaccount: e.subaccount,
    venue: e.venue,
    symbol: e.symbol,
    side,
    openedAt: e.time,
    ...(e.subMs && { openedAfterMs: true }),
    closedAt: null,
    quantity: 0n,
    entryQty: 0n,
    exitQty: 0n,
    entryValue: 0n,
    exitValue: 0n,
    fees: 0n,
    funding: 0n,
    borrow: 0n,
    events: [],
  };
}

function enter(p, e, qty, price, fee) {
  p.events.push({
    ...e,
    quantity: decimalString(qty),
    fee: decimalString(fee),
    action: p.quantity ? '増玉' : '新規',
  });
  p.quantity += qty;
  p.entryQty += qty;
  p.entryValue += qty * price;
  p.fees += fee;
}

function result(p) {
  // Keep products at scale² until the position is closed; convert only for display.
  const out = { ...p };
  if (p.closedAt == null) {
    out.quantityExact = decimalString(p.quantity);
    out.entryQtyExact = decimalString(p.entryQty);
    out.exitQtyExact = decimalString(p.exitQty);
  }
  for (const field of ['quantity', 'entryQty', 'exitQty', 'fees', 'borrow', 'funding'])
    out[field] = Number(decimalString(p[field]));
  out.avgEntry = Number(decimalString(p.entryValue / p.entryQty));
  out.avgExit = p.exitQty ? Number(decimalString(p.exitValue / p.exitQty)) : null;
  out.entryValue = Number(decimalString(p.entryValue / SCALE));
  out.exitValue = Number(decimalString(p.exitValue / SCALE));
  if (p.closedAt != null) {
    let gross = ((p.side === 'long' ? 1n : -1n) * (p.exitValue - p.entryValue)) / SCALE;
    if (p.events.some(event => ['決済', '部分決済'].includes(event.action) && event.reportedGross != null)) {
      gross = 0n;
      for (const amount of realizedFillAmounts(p).values()) gross += amount / (cashScale / SCALE);
    }
    let cost = p.fees + p.funding + p.borrow;
    const settled = p.events.at(-1)?.settlement;
    if (settled) {
      gross = decimal(settled.gross, 'gross');
      const fees = decimal(settled.fees, 'fees'), funding = decimal(settled.funding, 'funding');
      out.fees = Number(settled.fees);
      out.funding = Number(settled.funding);
      out.settlementSource = settled.source;
      cost = fees + funding + p.borrow;
    }
    out.grossExact = decimalString(gross);
    out.feesExact = settled?.fees ?? decimalString(p.fees);
    out.fundingExact = settled?.funding ?? decimalString(p.funding);
    out.borrowExact = decimalString(p.borrow);
    out.gross = Number(out.grossExact);
    out.costExact = decimalString(cost);
    out.cost = Number(out.costExact);
    out.netExact = decimalString(gross - cost);
    out.net = Number(out.netExact);
  }
  if (p.cashHold) {
    for (const e of p.events) {
      if ((e.type === 'fill' ? e.fee : e.amount) == null) {
        const bucket = costBucket(e.type);
        out[bucket] = out[bucket + 'Exact'] = null;
      }
    }
  }
  return out;
}

const costBucket = type => ['funding', 'borrow'].includes(type) ? type : 'fees';
const byReceiptTime = (a, b) => a.time - b.time || compareSubMs(a.subMs ?? '', b.subMs ?? '') ||
  (a.symbol === b.symbol && a.sourceOrder != null && b.sourceOrder != null ? a.sourceOrder - b.sourceOrder : 0);

export function unallocatedReceipts(p, events) {
  if (p.cashHold !== 'unallocated') return [];
  return events.filter(e=>e.allocation==='account' && e.venue===p.venue && e.account===p.account &&
    (e.subaccount??null)===(p.subaccount??null) && (e.importSource==='file')===(p.importSource==='file') &&
    (e.symbol===p.symbol || e.symbol==='@ACCOUNT') && decimal(e.amount,'amount') !== 0n &&
    byReceiptTime(e,p.events[0])>=0 && (p.closedAt==null || byReceiptTime(e,p.events.at(-1))<=0));
}

export function reconstructPositions(history) {
  const active = new Map(), lastFlatFill = new Map();
  const closed = [];
  const accountPayments = new Map();
  const paymentKey = (e, market, bucket) => key(e.venue, e.account, e.subaccount ?? null, market, bucket, ...fileLane(e));
  for (const e of history.events) {
    const group = key(e.account, e.subaccount ?? null, e.venue, e.symbol, ...fileLane(e));
    let p = active.get(group);
    if (e.type !== 'fill') {
      if (e.allocation === 'account') {
        if (decimal(e.amount, 'amount')) {
          const k = paymentKey(e, e.symbol, costBucket(e.type));
          if (!accountPayments.has(k)) accountPayments.set(k, []);
          accountPayments.get(k).push(e);
        }
        continue;
      }
      if (!p)
        throw new Error(
          tr(`${e.id} の費用を建玉に対応付けられません。保有中の発生日時と同時刻の履歴順を確認してください。`, `Cannot match cost ${e.id} to a position. Check the holding period and the order of events with identical timestamps.`)
        );
      const usd = convertedCost(e.amount, e.cash);
      const bucket = costBucket(e.type);
      if (usd == null) p.cashHold = 'unconverted';
      else p[bucket] += decimal(usd, 'amount');
      p.events.push({ ...e, ...(e.cash && { originalCost: e.amount }), amount: usd,
        action: ({ funding: '資金調達', borrow: '借入料', liquidation: '清算料', tradeFee: '手数料', rebate: '還元' })[e.type] });
      continue;
    }
    const side = e.side === 'buy' ? 'long' : 'short';
    const quantity = decimal(e.quantity, 'quantity', true);
    const price = decimal(e.price, 'price', true);
    const originalFee = decimal(e.fee, 'fee');
    const usdFee = convertedCost(e.fee, e.cash);
    const fee = usdFee == null ? 0n : decimal(usdFee, 'fee');
    const markFee = (position, original, part, usable = usdFee !== null, accountFee) => {
      const row = position.events.at(-1);
      if (e.cash || part) row.originalCost = decimalString(original);
      if (part) row.part = part;
      if (accountFee) row.accountFee = accountFee;
      if (!usable) {
        position.cashHold = accountFee ? position.cashHold ?? 'allocation-precision' : 'unconverted';
        row.fee = null;
      }
    };
    if (!p || p.side === side) {
      if (!p) {
        p = startPosition(e, side);
        const prior = lastFlatFill.get(group);
        if (e.orderId && e.orderId === prior?.orderId && e.side === prior.side && byReceiptTime(prior,e) < 0)
          p.previousOrderClose = sourceEventKey(prior);
        lastFlatFill.delete(group);
        active.set(group, p);
      }
      enter(p, e, quantity, price, fee);
      markFee(p, originalFee);
      continue;
    }
    const qty = quantity < p.quantity ? quantity : p.quantity;
    const quantum = 10n ** BigInt(18 - (e.cash?.decimals ?? 18));
    const originalExit = originalFee * qty / quantity / quantum * quantum;
    const convertedExit = convertedCost(decimalString(originalExit), e.cash);
    const originalOpen = originalFee - originalExit;
    const convertedOpen = quantity > qty ? convertedCost(decimalString(originalOpen), e.cash) : null;
    // The receipt may be exactly representable in USD even when its individual
    // position allocations would require rounding beyond the ledger precision.
    const accountFee = quantity > qty && usdFee != null && (convertedExit == null || convertedOpen == null)
      ? { original: e.fee, usd: usdFee } : null;
    const exitFee = convertedExit == null ? 0n : decimal(convertedExit, 'fee');
    p.fees += exitFee;
    p.exitQty += qty;
    p.exitValue += price * qty;
    p.quantity -= qty;
    p.events.push({
      ...e,
      quantity: decimalString(qty),
      fee: decimalString(exitFee),
      action: p.quantity ? '部分決済' : '決済',
    });
    markFee(p, originalExit, quantity > qty ? 'close' : undefined, convertedExit != null, accountFee);
    if (p.quantity === 0n) {
      p.closedAt = e.time;
      if (e.subMs) p.closedAfterMs = true;
      closed.push(result(p));
      active.delete(group);
      if (quantity > qty) {
        const reversed = startPosition(e, side);
        enter(reversed, e, quantity - qty, price, convertedOpen == null ? 0n : decimal(convertedOpen, 'fee'));
        markFee(reversed, originalOpen, 'open', convertedOpen != null, accountFee);
        active.set(group, reversed);
      } else if (e.orderId) lastFlatFill.set(group,e);
    }
  }
  for (const times of accountPayments.values()) times.sort(byReceiptTime);
  const open = [...active.values()].map(result);
  for (const p of [...closed, ...open]) {
    for (const market of [p.symbol, '@ACCOUNT']) for (const bucket of ['fees', 'funding', 'borrow']) {
      const times = accountPayments.get(paymentKey(p, market, bucket));
      if (!times) continue;
      let lo = 0, hi = times.length;
      while (lo < hi) {
        const mid = Math.floor((lo + hi) / 2);
        if (byReceiptTime(times[mid], p.events[0]) < 0) lo = mid + 1;
        else hi = mid;
      }
      if (times[lo] && (p.closedAt == null || byReceiptTime(times[lo], p.events.at(-1)) <= 0)) {
        p.cashHold = 'unallocated';
        p[bucket] = p[bucket + 'Exact'] = null;
      }
    }
    if (p.cashHold) p.cost = p.costExact = p.net = p.netExact = null;
  }
  return { closed: closed.reverse(), open };
}

// Return a join function. No still-open or stale bars are used as pre-entry data.
export function spotContext(candles, symbol = 'SOL') {
  const bars = priceIndex(candles, Number.MAX_SAFE_INTEGER);
  let first = Infinity, last = -Infinity;
  for (const t of bars.keys()) { first = Math.min(first, t); last = Math.max(last, t); }
  const lookup = (p, field) => {
    const asset = p.symbol.toUpperCase().replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '');
    if (asset !== symbol.toUpperCase()) return null;
    const start = Math.floor(p.openedAt / FIVE_MINUTES) * FIVE_MINUTES - FIVE_MINUTES;
    if (field === 'candle') return bars.get(start, p.openedAt);
    if (field === 'outside') return last >= first && (start < first || start > last);
    return spotFeatures(bars, start, p.openedAt);
  };
  lookup.missingTimes = p => {
    const end = Math.floor(p.openedAt / FIVE_MINUTES) * FIVE_MINUTES;
    const missing = [];
    for (let at = end - 13 * FIVE_MINUTES; at < end; at += FIVE_MINUTES) {
      const bar = bars.get(at,p.openedAt);
      if (!bar || !numeric(bar.volume) || bar.volume < 0) missing.push(at);
    }
    return missing;
  };
  return lookup;
}

export function summarizePositions(positions, { exact = false } = {}) {
  // Position totals may exceed the size limit of an individual input row.
  const units = (text) => {
    const [whole, fraction = ''] = text.split('.');
    return BigInt(whole + fraction.padEnd(18, '0'));
  };
  let total = 0n,
    cost = 0n,
    worst = null;
  const confirmed = positions.filter(p => p.netExact != null && p.costExact != null);
  for (const p of confirmed) {
    const net = units(p.netExact);
    total += net;
    cost += units(p.costExact);
    if (worst === null || net < worst) worst = net;
  }
  const display = exact ? decimalString : (amount) => Number(decimalString(amount));
  return {
    count: confirmed.length,
    total: positions.length && !confirmed.length ? null : display(total),
    cost: positions.length && !confirmed.length ? null : display(cost),
    average: confirmed.length ? display(total / BigInt(confirmed.length)) : null,
    worst: worst == null ? null : display(worst),
  };
}

// Bundled pre-entry snapshot for the final example in demoMarket's synthetic month.
// Explicit source IDs link its two entry fills; times never infer a user-plan link.
const sampleEntryIds = new Set(['demo-47-1796638200000', 'demo-47-1796638800000']);
export function demoOrderPlan(venue, symbol = 'SOL') {
  const scale = replayScale(symbol);
  // Snapshot of the last closed synthetic bar known at the plan time.
  const entryPrice = { SOL: 145.33356381, BTC: 72657.00130019, ETH: 2901.87970437 }[symbol];
  const plan = {
    id: symbol === 'SOL' ? `demo-plan-${venue}-47` : `demo-plan-${venue}-${symbol}-47`,
    venue,
    symbol,
    account: 'demo',
    mode: 'demo',
    example: true,
    time: 1796637900000,
    side: 'long',
    entryPrice,
    notional: Number((entryPrice * 3 / scale).toFixed(12)),
    takeProfitPrice: Number((entryPrice * 1.02).toFixed(8)),
    stopLossPrice: Number((entryPrice * 0.99).toFixed(8)),
    holdMinutes: 30,
    status: 'held',
    feeBps: 3.5,
    slippageBps: 2,
    carryBpsPerHour: 0,
  };
  return { ...plan, exits: scenario(plan) };
}

// A deliberately synthetic example, associated with the displayed demo period.
export function demoHistory(asOf, venue = 'bulk', perp = [], symbol = 'SOL') {
  const scale = replayScale(symbol);
  if (perp.length >= 24) {
    // Create regular round trips across the rendered market; execution prices derive
    // from their displayed bars. These never enter the user's persisted history.
    const events = [];
    const stride = Math.max(20, Math.floor(perp.length / 48));
    for (let i = 14, round = 0; i + 8 < perp.length; i += stride, round++) {
      const entry = perp[i],
        add = perp[i + 2],
        trim = perp[i + 4],
        exit = perp[i + 8];
      if (exit.time > asOf) break;
      const buy = round % 3 !== 1;
      const trade = (bar, open, quantity) => ({
        type: 'fill',
        id: `demo-${round}-${bar.time}`,
        account: 'demo',
        symbol,
        venue,
        time: bar.time,
        side: open === buy ? 'buy' : 'sell',
        quantity: quantity / scale,
        price: bar.open.toFixed(8),
        fee: (quantity / scale * bar.open * 0.00035).toFixed(8),
      });
      events.push(trade(entry, true, 2), trade(add, true, 1), trade(trim, false, 1), trade(exit, false, 2));
    }
    for (const event of events) {
      if (sampleEntryIds.has(event.id)) event.planId = demoOrderPlan(venue, symbol).id;
      if (symbol !== 'SOL') event.id += '-' + symbol;
    }
    return { version: 1, startsFlat: true, events };
  }
  const base = Math.floor(asOf / FIVE_MINUTES) * FIVE_MINUTES - 16 * FIVE_MINUTES;
  const fill = (n, side, quantity, price) => ({
    type: 'fill',
    id: `sample-${n}`,
    venue,
    account: 'demo',
    symbol,
    time: base + n * FIVE_MINUTES,
    side,
    quantity: quantity / scale,
    price: price * scale,
    fee: +(quantity * price * 0.00035).toFixed(5),
  });
  return {
    version: 1,
    startsFlat: true,
    events: [
      fill(1, 'buy', 2, 150),
      fill(2, 'buy', 1, 153),
      fill(3, 'sell', 1, 154),
      {
        type: 'funding',
        id: 'sample-f',
        venue,
        account: 'demo',
        symbol,
        time: base + 4 * FIVE_MINUTES,
        amount: 0.03,
      },
      fill(5, 'sell', 2, 151.5),
      fill(8, 'sell', 1.5, 152),
      fill(10, 'buy', 1.5, 153),
      fill(12, 'buy', 2, 151),
      fill(15, 'sell', 2, 154),
    ],
  };
}

const entryTail = p => p.events?.[0]?.subMs;
const exitTail = p => p.events?.at(-1)?.subMs;
const byEntry = (a, b) => a.openedAt - b.openedAt || compareSubMs(entryTail(a), entryTail(b));
const byClose = (a, b) => a.closedAt - b.closedAt || compareSubMs(exitTail(a), exitTail(b));
const closeVsEntry = (previous, current, delay = 0) =>
  previous.closedAt - current.openedAt + delay || compareSubMs(exitTail(previous), entryTail(current));

export function withinSettlementWait(current, previous, waitMinutes) {
  return closeVsEntry(previous, current, waitMinutes * 60_000) > 0;
}

// Scan by entry time, keeping a cursor into each account's settlement order.
// A prior position may have overlapped several others, so following its own
// predecessor would skip settlements that occurred while it was open.
export function previousSettlements(positions, depth = 1) {
  if (!Number.isSafeInteger(depth) || depth < 1) throw new RangeError(tr('決済件数は正の整数で指定してください。', 'The number of closed positions must be a positive integer.'));
  const groups = new Map();
  for (const p of positions) {
    const account = key(p.venue, p.account, p.subaccount ?? null, Boolean(p.native), ...fileLane(p));
    if (!groups.has(account)) groups.set(account, []);
    groups.get(account).push(p);
  }
  const outcomes = new Map();
  for (const records of groups.values()) {
    const settled = records.filter(p => Number.isFinite(p.closedAt)).sort(byClose);
    let cursor = 0;
    for (const p of records.sort(byEntry)) {
      while (cursor < settled.length && closeVsEntry(settled[cursor], p) < 0) cursor++;
      const prior = [];
      // Its own same-timestamp exit cannot have occurred before the entry.
      // A different position closing then (including a reversal) is ambiguous.
      const concurrent = settled[cursor] === p ? settled[cursor + 1] : settled[cursor];
      let reason = concurrent && closeVsEntry(concurrent, p) === 0 ? 'tie' : null;
      for (let i = cursor - 1; !reason && prior.length < depth; i--) {
        // Even the oldest requested close may be tied with one outside the window.
        if (i < 0) reason = 'short';
        else if (i > 0 && byClose(settled[i - 1], settled[i]) === 0) reason = 'tie';
        else prior.push(settled[i]);
      }
      outcomes.set(p.id, { prior, reason });
    }
  }
  return outcomes;
}

export function previousClosedPositions(positions) {
  const previous = new Map();
  for (const [id, { prior }] of previousSettlements(positions)) previous.set(id, prior[0] ?? null);
  return previous;
}

export function previousOutcomes(positions) {
  const groups = new Map();
  for (const [id, previous] of previousClosedPositions(positions)) {
    groups.set(id, !Number.isFinite(previous?.net) ? 'unknown' : previous.net > 0 ? 'win' : previous.net < 0 ? 'loss' : 'flat');
  }
  return groups;
}
