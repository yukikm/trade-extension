// Simulator inputs use one account, one market and one quantity unit. Callers are
// responsible for establishing that scope and validating the venue's final route.
const factor = 10n ** 18n;
const disabled = (value) => value === undefined || value === null || value === '';
function decimal(value) {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const match = /^(-?)(\d{1,38})(?:\.(\d{1,18}))?$/.exec(String(value));
  if (!match) return null;
  const magnitude = BigInt(match[2]) * factor + BigInt((match[3] || '').padEnd(18, '0'));
  return match[1] ? -magnitude : magnitude;
}

const validTime = (t) => Number.isSafeInteger(t) && Math.abs(t) < 8.64e15;
const hour = 3600000;
function dayBounds(now, timeZone) {
  const format = new Intl.DateTimeFormat('en-US', {
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    timeZone,
  });
  const today = format.format(now);
  // Search for the first matching instant, then the first nonmatching instant.
  // A local date can contain 23 or 25 hours or begin after a skipped midnight.
  function boundary(first, last, lookingForToday) {
    while (last - first > 1) {
      const middle = first + Math.floor((last - first) / 2);
      if ((format.format(middle) === today) === lookingForToday) last = middle;
      else first = middle;
    }
    return last;
  }
  return [boundary(now - 48 * hour, now, true), boundary(now, now + 48 * hour, false)];
}

function dailyRule({ now, timeZone, dailyLimit, cashflows, dailyComplete }) {
  const label = '日次損失上限';
  const unknown = { label, status: 'unknown' };
  const limit = decimal(dailyLimit);
  if (limit === null || limit <= 0n || !validTime(now) || !dailyComplete || !Array.isArray(cashflows))
    return unknown;
  let bounds;
  try {
    bounds = dayBounds(now, timeZone);
  } catch {
    return unknown;
  }
  const [start, until] = bounds;

  // With no source sequence for simultaneous events, collect the worst possible
  // intratimestamp dip and the ending balance, which is independent of order.
  const groups = new Map();
  for (const row of cashflows) {
    if (!validTime(row?.time)) return unknown;
    if (row.time < start || row.time > now) continue;
    const amount = decimal(row.amount);
    const group = groups.get(row.time) ?? { total: 0n, negative: 0n, incomplete: false };
    if (amount === null) group.incomplete = true;
    else {
      group.total += amount;
      if (amount < 0n) group.negative += amount;
    }
    groups.set(row.time, group);
  }
  let running = 0n;
  let uncertain = false;
  for (const [time, group] of [...groups].sort(([a], [b]) => a - b)) {
    if (group.incomplete) return unknown;
    if (running + group.negative <= -limit) uncertain = true;
    running += group.total;
    if (running <= -limit) return { label, status: 'active', until, time };
  }
  return uncertain ? unknown : { label, status: 'inactive' };
}

function waitingRule({ now, lossThreshold, cooldownMs, closes, closesComplete }) {
  const label = '損失決済後の待機';
  const threshold = decimal(lossThreshold);
  const unknown = { label, status: 'unknown' };
  if (
    threshold === null ||
    threshold <= 0n ||
    !validTime(now) ||
    !Number.isSafeInteger(cooldownMs) ||
    cooldownMs <= 0 ||
    !Array.isArray(closes)
  )
    return unknown;
  let last = null;
  let uncertain = !closesComplete;
  for (const row of closes) {
    if (!validTime(row?.time)) {
      uncertain = true;
      continue;
    }
    if (row.time > now || row.time <= now - cooldownMs) continue;
    const pnl = decimal(row.pnl);
    if (pnl === null) uncertain = true;
    else if (pnl <= -threshold && (last === null || last < row.time)) last = row.time;
  }
  if (last !== null) return { label, status: 'active', time: last, until: last + cooldownMs };
  return uncertain ? unknown : { label, status: 'inactive' };
}

export function evaluateRules(input = {}) {
  const rules = [];
  if (!disabled(input.dailyLimit)) rules.push(dailyRule({ timeZone: 'UTC', ...input }));
  if (!disabled(input.lossThreshold)) rules.push(waitingRule(input));
  return rules;
}

function purposeOf(order) {
  if (order.routeVerified !== true) return 'unknown';
  if (order.operation === 'cancel' || order.operation === 'reduceOnly') return order.operation;
  if (!['order', 'replace'].includes(order.operation) || order.positionFresh !== true) return 'unknown';

  const position = decimal(order.position);
  const quantity = decimal(order.quantity);
  if (position === null || quantity === null || quantity <= 0n || !['buy', 'sell'].includes(order.side))
    return 'unknown';
  if (order.mode === 'hedge') {
    // position is the nonnegative remaining quantity of the *identified* leg.
    if (position < 0n || !['long', 'short'].includes(order.leg)) return 'unknown';
    const increasesLeg = order.side === (order.leg === 'long' ? 'buy' : 'sell');
    if (order.effect === 'open' && increasesLeg) return position === 0n ? 'open' : 'increase';
    if (order.effect !== 'close' || increasesLeg || quantity > position) return 'unknown';
    return quantity === position ? 'close' : 'reduce';
  }
  if (order.mode !== 'net') return 'unknown';
  if (position === 0n) return 'open';
  if (position > 0n === (order.side === 'buy')) return 'increase';
  const remaining = position > 0n ? position : -position;
  if (quantity === remaining) return 'close';
  return quantity < remaining ? 'reduce' : 'reverse';
}

export function evaluateOrder(order = {}) {
  const purpose = purposeOf(order);
  const result = (decision, reason, activeRules = []) => ({ decision, purpose, reason, activeRules });
  if (purpose === 'unknown')
    return result('unknown', '確定経路・建玉・注文数量を照合できないため通過します。');
  if (['cancel', 'reduceOnly', 'reduce', 'close'].includes(purpose)) {
    return result('pass', '取消または建玉を減らす操作のため通過します。');
  }
  if (!validTime(order.now) || !Array.isArray(order.rules))
    return result('unknown', '休止条件を照合できないため通過します。');
  const active = order.rules.filter(
    (rule) => rule?.status === 'active' && validTime(rule.until) && rule.until > order.now
  );
  if (active.length) return result('pause', '新規建玉を含み、休止条件に達しています。', active);
  if (order.rules.some((rule) => rule?.status !== 'inactive'))
    return result('unknown', '休止条件の根拠が不足しているため通過します。');
  return result('pass', '有効な休止条件に達していないため通過します。');
}
