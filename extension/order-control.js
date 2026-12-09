import './order-decision.js';
const { decimal, validTime, evaluateOrder } = globalThis.PerpAtlasOrderDecision;
export { evaluateOrder };
const disabled = (value) => value === undefined || value === null || value === '';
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
