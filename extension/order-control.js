import { tr } from './i18n.js';
import { dayBounds } from './daily-pnl.js';
import { cashStreams, prefixBounds, slotPrefixBounds } from './guard-cash-order.js';
import { decimal as exactDecimal } from './decimal.js';
import './order-decision.js';
const { decimal, validTime, evaluateOrder } = globalThis.PerpAtlasOrderDecision;
export { evaluateOrder };
const disabled = (value) => value === undefined || value === null || value === '';
function dailyRule({ now, timeZone, dailyLimit, cashflows, dailyComplete, dailyBasis }) {
  const settled = dailyBasis === 'closed-positions';
  const posted = dailyBasis === 'posted-cashflows';
  const label = posted ? tr('計上日基準の損失上限', 'Posted-cashflow daily loss limit') : settled ? tr('当日決済分の損失上限', 'Daily closed-position loss limit') : tr('日次損失上限', 'Daily loss limit');
  const unknown = { label, status: 'unknown' };
  if (!(decimal(dailyLimit) > 0n) || !validTime(now) || !dailyComplete || !Array.isArray(cashflows))
    return unknown;
  const precise = posted || settled;
  const limit = precise ? exactDecimal(dailyLimit) : decimal(dailyLimit);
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
    let subMs = posted ? row.subMs ?? '' : '';
    if (typeof subMs !== 'string' || !/^\d*$/.test(subMs)) return unknown;
    subMs = subMs.replace(/0+$/, '');
    if (row.time < start || row.time > now || row.time === now && subMs) continue;
    // GMTrade settles at finer precision than the 18-place user input.
    // Keep sub-threshold fractions through the full day's accumulation.
    const amount = precise && typeof row.amount === 'string' && /^-?\d{1,38}(?:\.\d{1,30})?$/.test(row.amount)
      ? exactDecimal(row.amount) : precise ? null : decimal(row.amount);
    const slot = posted && Number.isSafeInteger(row.slot) ? row.slot : null;
    const key = JSON.stringify([row.time, subMs, slot]);
    const group = groups.get(key) ?? { time: row.time, subMs, slot, incomplete: false, rows: [] };
    group.rows.push({amount,sequence:row.sequence,stream:row.stream,streamOrder:row.streamOrder});
    if (posted && row.cashBounds) group.cashBounds = row.cashBounds;
    if (amount === null) group.incomplete = true;
    groups.set(key, group);
  }
  let running = 0n;
  let uncertain = false;
  const ordered = [...groups.values()].sort((a, b) =>
    a.time - b.time || (a.subMs < b.subMs ? -1 : a.subMs > b.subMs ? 1 : 0) || a.slot - b.slot);
  for (const group of ordered) {
    const time = group.time + Number(Boolean(group.subMs));
    if (group.rows.every(row => Number.isSafeInteger(row.sequence)) &&
        new Set(group.rows.map(row => row.sequence)).size === group.rows.length) {
      for (const row of group.rows.sort((a, b) => a.sequence - b.sequence)) {
        if (row.amount == null) return unknown;
        running += row.amount;
        if (running <= -limit) return { label, status: 'active', until, time };
      }
      continue;
    }
    const constrained = group.cashBounds ?? (group.slot == null ? null : slotPrefixBounds(group.rows));
    if (group.incomplete) {
      if (constrained && running + constrained.best <= -limit) return {label,status:'active',until,time};
      return unknown;
    }
    const {worst,best,total} = constrained ?? prefixBounds(cashStreams(group.rows));
    if (running + best <= -limit) return { label, status: 'active', until, time };
    if (running + worst <= -limit) uncertain = true;
    running += total;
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
