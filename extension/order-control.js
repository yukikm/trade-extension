import { tr } from './i18n.js';
import { dayBounds } from './daily-pnl.js';
import { decimal as exactDecimal } from './decimal.js';
import './order-decision.js';
const { decimal, validTime, evaluateOrder } = globalThis.PerpAtlasOrderDecision;
export { evaluateOrder };
const disabled = (value) => value === undefined || value === null || value === '';
function dailyRule({ now, timeZone, dailyLimit, cashflows, dailyComplete, dailyBasis }) {
  const settled = dailyBasis === 'closed-positions';
  const label = settled ? tr('当日決済分の損失上限', 'Daily closed-position loss limit') : tr('日次損失上限', 'Daily loss limit');
  const unknown = { label, status: 'unknown' };
  if (!(decimal(dailyLimit) > 0n) || !validTime(now) || !dailyComplete || !Array.isArray(cashflows))
    return unknown;
  const limit = settled ? exactDecimal(dailyLimit) : decimal(dailyLimit);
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
    // GMTrade settles at finer precision than the 18-place user input.
    // Keep sub-threshold fractions through the full day's accumulation.
    const amount = settled && typeof row.amount === 'string' && /^-?\d{1,38}(?:\.\d{1,30})?$/.test(row.amount)
      ? exactDecimal(row.amount) : settled ? null : decimal(row.amount);
    const group = groups.get(row.time) ?? { total: 0n, negative: 0n, incomplete: false, rows: [] };
    if (amount === null) group.incomplete = true;
    else {
      group.total += amount;
      group.rows.push({ amount, sequence: row.sequence });
      if (amount < 0n) group.negative += amount;
    }
    groups.set(row.time, group);
  }
  let running = 0n;
  let uncertain = false;
  for (const [time, group] of [...groups].sort(([a], [b]) => a - b)) {
    if (group.incomplete) return unknown;
    // BULK, Phoenix and GMTrade can supply an exact order within a timestamp.
    // Keep ties grouped if the complete source sequence is unavailable.
    if (group.rows.length > 1 && group.rows.every(row => Number.isSafeInteger(row.sequence)) &&
        new Set(group.rows.map(row => row.sequence)).size === group.rows.length) {
      for (const row of group.rows.sort((a, b) => a.sequence - b.sequence)) {
        running += row.amount;
        if (running <= -limit) return { label, status: 'active', until, time };
      }
      continue;
    }
    if (running + group.negative <= -limit) uncertain = true;
    running += group.total;
    if (running <= -limit) return { label, status: 'active', until, time };
  }
  return uncertain ? unknown : { label, status: 'inactive' };
}

function waitingRule({ now, lossThreshold, cooldownMs, closes, closesComplete, closesCoveredFrom }) {
  const label = tr('損失決済後の待機', 'Cooldown after a loss');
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
  let uncertain = !closesComplete || (closesCoveredFrom != null && closesCoveredFrom > now - cooldownMs);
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
