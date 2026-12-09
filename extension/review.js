import { priceIndex } from './analysis.js';
// Linear, USD-settled positions. Quantities are base units and costs are signed USD.
const FIVE_MINUTES = 300_000;
const venues = new Set(['bulk', 'pacifica', 'jupiter', 'gmtrade', 'phoenix']);
const amountFields = new Set(['quantity', 'price', 'fee', 'amount', 'gross', 'fees', 'funding']);
const key = (...parts) => JSON.stringify(parts);

function label(value, field) {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 160) {
    throw new Error(`${field} は1〜160文字で指定してください。`);
  }
  return value.trim();
}

const SCALE = 10n ** 18n;

// Expand the JSON number's scientific notation, also accepting exact decimal strings.
function decimal(value, field, positive = false) {
  if (typeof value !== 'number' && typeof value !== 'string') throw new Error(`${field} に数値が必要です。`);
  const match = /^(-?)(\d{1,32})(?:\.(\d{1,32}))?(?:[eE]([+-]?\d{1,2}))?$/.exec(String(value));
  if (!match) throw new Error(`${field} の数値形式が不正です。`);
  const [, sign, whole, fraction = '', power = 0] = match;
  const digits = whole + fraction;
  const shift = 18 + Number(power) - fraction.length;
  let amount = BigInt(digits);
  if (shift < 0 && amount % 10n ** BigInt(-shift) !== 0n) throw new Error(`${field} は小数18桁までです。`);
  amount = shift < 0 ? amount / 10n ** BigInt(-shift) : amount * 10n ** BigInt(shift);
  if (amount >= 10n ** 50n) throw new Error(`${field} が大きすぎます。`);
  if (sign) amount = -amount;
  if (positive && amount <= 0n) throw new Error(`${field} は正の値で指定してください。`);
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
    throw new Error('time はUnixミリ秒またはタイムゾーン付きのISO日時で指定してください。');
  }
  return { time: value, subMs };
}

export { canonical as canonicalAmount, timestamp as historyTimestamp };

// A later fill can share the candle's last millisecond when the venue
// records microseconds or nanoseconds.
export function closedBy(position, cutoff) {
  return Number.isSafeInteger(position.closedAt) &&
    (position.closedAt < cutoff || (position.closedAt === cutoff && !position.closedAfterMs));
}

export function parseHistory(input, { allowSettlements = false } = {}) {
  let file = input;
  if (typeof input === 'string') {
    try {
      // Read the decimal token before conversion through binary floating point
      // can turn a partial close into a full one or round away fees.
      file = JSON.parse(input, (field, value, context) =>
        typeof value === 'number' && amountFields.has(field) ? context?.source ?? value : value
      );
    } catch {
      throw new Error('JSONを読み取れません。形式を確認してください。');
    }
  }
  if (file?.version !== 1 || file?.startsFlat !== true || !Array.isArray(file.events)) {
    throw new Error(
      'version: 1、startsFlat: true、events 配列が必要です。各銘柄の建玉がゼロの時点から取り込んでください。'
    );
  }
  if (file.events.length > 30_000) throw new Error('1ファイルの上限は30,000件です。');
  const seen = new Set();
  const rows = file.events.map((row, index) => {
    try {
      if (!row || typeof row !== 'object' || !['fill', 'funding', 'borrow'].includes(row.type)) {
        throw new Error('type は fill、funding、borrow のいずれかです。');
      }
      const { time, subMs: isoTail } = timestamp(row.time);
      // Keep numeric millisecond timestamps compatible with existing order links.
      const subMs = typeof row.time === 'number' ? row.subMs ?? '' : isoTail;
      if (typeof subMs !== 'string' || (subMs && !/^\d*[1-9]$/.test(subMs)))
        throw new Error('subMs はミリ秒未満の末尾のゼロを除いた数字で指定してください。');
      const event = {
        type: row.type,
        id: label(row.id, 'id'),
        venue: label(row.venue, 'venue').toLowerCase(),
        account: label(row.account, 'account'),
        subaccount: row.subaccount == null ? null : label(row.subaccount, 'subaccount'),
        symbol: label(row.symbol, 'symbol').toUpperCase(),
        time,
        ...(subMs && { subMs }),
      };
      if (!venues.has(event.venue))
        throw new Error('venue は bulk / pacifica / jupiter / gmtrade / phoenix のいずれかです。');
      const identity = key(event.venue, event.account, event.subaccount, event.symbol, event.type, event.id);
      if (seen.has(identity)) throw new Error('同じIDの履歴が重複しています。');
      seen.add(identity);
      if (row.type === 'fill') {
        if (!['buy', 'sell'].includes(row.side)) throw new Error('side は buy または sell です。');
        event.side = row.side;
        event.quantity = canonical(row.quantity, 'quantity', true);
        event.price = canonical(row.price, 'price', true);
        event.fee = canonical(row.fee, 'fee');
        if (allowSettlements && row.settlement != null) {
          const v = row.settlement;
          if (event.venue !== 'bulk' || v.source !== 'BULK closed positions') throw new Error('決済集計の出典が不正です。');
          event.settlement = {source:v.source, gross:canonical(v.gross, 'gross'),
            fees:canonical(v.fees, 'fees'), funding:canonical(v.funding, 'funding')};
        }
        if (row.orderId != null) event.orderId = label(row.orderId, 'orderId');
        if (row.planId != null) event.planId = label(row.planId, 'planId');
      } else {
        event.amount = canonical(row.amount, 'amount');
      }
      return { event, subMs };
    } catch (error) {
      throw new Error(`events[${index}]　${error.message}`);
    }
  });
  // Stable ties preserve the export's sequence on import and reload.
  rows.sort((a, b) => a.event.time - b.event.time || (a.subMs < b.subMs ? -1 : a.subMs > b.subMs ? 1 : 0));
  return { version: 1, startsFlat: true, events: rows.map(row => row.event) };
}

function startPosition(e, side) {
  return {
    id: key(e.venue, e.account, e.subaccount, e.symbol, e.id, side),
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
  return out;
}

export function reconstructPositions(history) {
  const active = new Map();
  const closed = [];
  for (const e of history.events) {
    const group = key(e.account, e.subaccount ?? null, e.venue, e.symbol);
    let p = active.get(group);
    if (e.type !== 'fill') {
      if (!p)
        throw new Error(
          `${e.id} の費用を建玉に対応付けられません。保有中の発生日時と同時刻の履歴順を確認してください。`
        );
      p[e.type] += decimal(e.amount, 'amount');
      p.events.push({ ...e, action: e.type === 'funding' ? '資金調達' : '借入料' });
      continue;
    }
    const side = e.side === 'buy' ? 'long' : 'short';
    const quantity = decimal(e.quantity, 'quantity', true);
    const price = decimal(e.price, 'price', true);
    const fee = decimal(e.fee, 'fee');
    if (!p || p.side === side) {
      if (!p) {
        p = startPosition(e, side);
        active.set(group, p);
      }
      enter(p, e, quantity, price, fee);
      continue;
    }
    const qty = quantity < p.quantity ? quantity : p.quantity;
    const exitFee = (fee * qty) / quantity;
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
    if (p.quantity === 0n) {
      p.closedAt = e.time;
      if (e.subMs) p.closedAfterMs = true;
      closed.push(result(p));
      active.delete(group);
      if (quantity > qty) {
        const reversed = startPosition(e, side);
        enter(reversed, e, quantity - qty, price, fee - exitFee);
        active.set(group, reversed);
      }
    }
  }
  return { closed: closed.reverse(), open: [...active.values()].map(result) };
}

// Return a join function. No still-open or stale bars are used as pre-entry data.
export function spotContext(candles, symbol = 'SOL') {
  const bars = priceIndex(candles, Number.MAX_SAFE_INTEGER);
  return (p) => {
    const asset = p.symbol.toUpperCase().replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '');
    if (asset !== symbol.toUpperCase()) return null;
    const start = Math.floor(p.openedAt / FIVE_MINUTES) * FIVE_MINUTES - FIVE_MINUTES;
    const bar = bars.get(start, p.openedAt);
    if (
      !bar ||
      (bar.availableAt ?? start + FIVE_MINUTES) > p.openedAt ||
      !(bar.open > 0 && bar.close > 0 && bar.high >= bar.low && bar.low > 0)
    )
      return null;
    const previous = Array.from({ length: 12 }, (_, i) => {
      const earlier = bars.get(start - (i + 1) * FIVE_MINUTES, p.openedAt);
      return earlier && (earlier.availableAt ?? earlier.time + FIVE_MINUTES) <= p.openedAt
        ? earlier.volume
        : null;
    });
    let ratio = null;
    if (
      Number.isFinite(bar.volume) &&
      bar.volume >= 0 &&
      previous.every((value) => Number.isFinite(value) && value >= 0)
    ) {
      previous.sort((a, b) => a - b);
      const median = (previous[5] + previous[6]) / 2;
      if (median > 0) ratio = bar.volume / median;
    }
    return {
      time: start,
      move: Math.sign(bar.close - bar.open),
      rangePct: ((bar.high - bar.low) / bar.open) * 100,
      volumeRatio: ratio,
    };
  };
}

export function hasSpotRegime(features) {
  return Number.isFinite(features?.volumeRatio) && features.volumeRatio >= 0 &&
    [-1, 0, 1].includes(features.move);
}

// Compare confirmed five-minute SOL spot features at both decision times.
export function matchesSpotRegime(reference, entry) {
  return hasSpotRegime(reference) && hasSpotRegime(entry) && reference.move === entry.move &&
    (reference.volumeRatio >= 1) === (entry.volumeRatio >= 1);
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
  for (const p of positions) {
    const net = units(p.netExact);
    total += net;
    cost += units(p.costExact);
    if (worst === null || net < worst) worst = net;
  }
  const display = exact ? decimalString : (amount) => Number(decimalString(amount));
  return {
    count: positions.length,
    total: display(total),
    cost: display(cost),
    average: positions.length ? display(total / BigInt(positions.length)) : null,
    worst: worst == null ? null : display(worst),
  };
}

// Bundled pre-entry snapshot for the final example in demoMarket's synthetic month.
// Explicit source IDs link its two entry fills; times never infer a user-plan link.
const sampleEntryIds = new Set(['demo-47-1796638200000', 'demo-47-1796638800000']);
export function demoOrderPlan(venue) {
  return {
    id: `demo-plan-${venue}-47`,
    venue,
    symbol: 'SOL',
    account: 'demo',
    mode: 'demo',
    example: true,
    time: 1796637900000,
    side: 'long',
    entryPrice: 145.33356381,
    notional: 436.00069143,
    takeProfitPrice: 148.24023509,
    stopLossPrice: 143.88022817,
    holdMinutes: 30,
    status: 'held',
    exits: { takeProfit: 8.23397088803836, stopLoss: -4.8362427334208 },
    feeBps: 3.5,
    slippageBps: 2,
    carryBpsPerHour: 0,
  };
}

// A deliberately synthetic example, associated with the displayed demo period.
export function demoHistory(asOf, venue = 'bulk', perp = []) {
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
        symbol: 'SOL',
        venue,
        time: bar.time,
        side: open === buy ? 'buy' : 'sell',
        quantity,
        price: bar.open.toFixed(8),
        fee: (quantity * bar.open * 0.00035).toFixed(8),
      });
      events.push(trade(entry, true, 2), trade(add, true, 1), trade(trim, false, 1), trade(exit, false, 2));
    }
    for (const event of events) {
      if (sampleEntryIds.has(event.id)) event.planId = demoOrderPlan(venue).id;
    }
    return { version: 1, startsFlat: true, events };
  }
  const base = Math.floor(asOf / FIVE_MINUTES) * FIVE_MINUTES - 16 * FIVE_MINUTES;
  const fill = (n, side, quantity, price) => ({
    type: 'fill',
    id: `sample-${n}`,
    venue,
    account: 'demo',
    symbol: 'SOL',
    time: base + n * FIVE_MINUTES,
    side,
    quantity,
    price,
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
        symbol: 'SOL',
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

// Attribute a prior outcome from this ledger only when order and account are
// unambiguous. Settlement at the exact next entry timestamp has no known order.
export function previousClosedPositions(positions) {
  const groups = new Map();
  for (const p of positions) {
    const account = key(p.venue, p.account, p.subaccount ?? null);
    if (!groups.has(account)) groups.set(account, []);
    groups.get(account).push(p);
  }
  const outcomes = new Map();
  for (const records of groups.values()) {
    const byExit = records.toSorted((a, b) => a.closedAt - b.closedAt);
    let cursor = 0;
    for (const p of records.toSorted((a, b) => a.openedAt - b.openedAt)) {
      while (cursor < byExit.length && byExit[cursor].closedAt < p.openedAt) cursor++;
      const previous = byExit[cursor - 1];
      const ambiguous =
        byExit[cursor]?.closedAt === p.openedAt ||
        (cursor >= 2 && byExit[cursor - 2].closedAt === previous.closedAt);
      outcomes.set(p.id, ambiguous ? null : (previous ?? null));
    }
  }
  return outcomes;
}

export function previousOutcomes(positions) {
  const groups = new Map();
  for (const [id, previous] of previousClosedPositions(positions)) {
    groups.set(id, !previous ? 'unknown' : previous.net > 0 ? 'win' : previous.net < 0 ? 'loss' : 'flat');
  }
  return groups;
}
