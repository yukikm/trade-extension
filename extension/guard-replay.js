import { postings, mergeReversals } from './guard-replay-postings.js';
import { applyPostedReplay } from './guard-replay-daily.js';
export { postings, mergeReversals } from './guard-replay-postings.js';
import { convertedCost } from './cash-terms.js';
import { tr } from './i18n.js';
import { decimal, numeric, textAmount } from './decimal.js';
import { accountKey } from './similar-trades.js';
import { comparePhoenixEvents } from './phoenix-overlap.js';
import { compareGmtradeEvents } from './gmtrade-order.js';

const byTime = (a, b) => a.time - b.time ||
  ((a.subMs ?? '') < (b.subMs ?? '') ? -1 : (a.subMs ?? '') > (b.subMs ?? '') ? 1 : 0);
const clear = { status: 'clear' };
const tie = { status: 'tie' };
const missing = { status: 'missing' };
const tradeOnly = p => p.native && p.venue === 'gmtrade';
export const safeguardNet = p => tradeOnly(p) ? p.tradeNetExact : p.netExact;

function limit(value) {
  if (value == null || value === '') return null;
  if (!/^\d{1,32}(?:\.\d{1,18})?$/.test(String(value)) || decimal(value) <= 0n)
    throw Error(tr('損失額には正のUSD額を入力してください（小数18桁まで）。', 'Enter positive USD amounts with up to 18 decimal places.'));
  return decimal(value);
}

// Native timestamps can hide a loss followed by a recovery. Use the same
// ordering as the live guard, keeping ambiguous RPC transactions tied.
function settlementOrder(venue, timeline) {
  if (venue === 'phoenix') return (a, b) => byTime(a, b) || comparePhoenixEvents(a, b);
  const sources = new Map();
  for (const {event} of timeline) {
    const source = event.recordId?.slice(0, 18) ?? event.signature;
    if (!sources.has(event.slot)) sources.set(event.slot, source);
    else if (sources.get(event.slot) !== source) sources.set(event.slot, null);
  }
  return (a, b) => byTime(a, b) || a.slot - b.slot ||
    (sources.get(a.slot) ? compareGmtradeEvents(a, b) ?? 0 : 0);
}

function classify(records, { daily, loss, cooldownMs, calendar, linkedPlans, dailyBasis, accountPayments }, results) {
  const timeline = records.flatMap(p => postings(p, linkedPlans?.get(p)));
  for (const event of accountPayments ?? []) {
    const value = convertedCost(event.amount, event.cash);
    timeline.push({ position: event, event, amount: value == null || event.coverageHold ? null : -decimal(value) });
  }
  const phoenix = records[0].native && records[0].venue === 'phoenix';
  const onClose = dailyBasis === 'closed-positions' || (tradeOnly(records[0]) && dailyBasis == null);
  const nativeOrder = records.every(p => p.native) && (tradeOnly(records[0]) || phoenix) &&
    (onClose || dailyBasis === 'posted-cashflows');
  const compare = nativeOrder ? settlementOrder(records[0].venue, timeline) : byTime;
  timeline.sort((a, b) => compare(a.event, b.event));
  // Use final settlement values only for this explicitly scoped rule. Never
  // assign a posting time to funding or treat a partial close as a full one.
  mergeReversals(timeline);
  if (onClose) for (const row of timeline) {
    const net = safeguardNet(row.position);
    row.amount = !row.closing ? 0n : numeric(net) ? decimal(net) : null;
  }
  const unsupported = phoenix && !onClose;
  let date, running = 0n, dailyState = clear, lastLoss, lastMissing;
  for (let i = 0; i < timeline.length;) {
    const start = i, stamp = timeline[i++].event;
    while (i < timeline.length && !compare(stamp, timeline[i].event)) i++;
    const batch = timeline.slice(start, i);
    const day = daily && calendar.format(stamp.time);
    if (day !== date) {
      date = day;
      running = 0n;
      dailyState = unsupported ? { status: 'funding' } : clear;
    }
    // The ledger preserves fill order within a position, even on a tie.
    // Across positions only the sum of their lowest running balances bounds
    // the possible drawdown. Do not invent a sequence between markets.
    let change = 0n, dip = 0n, gaps = 0, triggers = 0, moving = 0, crossing;
    const own = new Map();
    for (const row of batch) {
      const { position, amount, closing } = row;
      const part = own.get(position) ?? { net: 0n, dip: 0n, gaps: 0, triggers: 0 };
      own.set(position, part);
      if (row.entry) {
        row.priorDip = part.dip;
        row.priorGaps = part.gaps;
        row.priorHit = part.crossing;
      }
      if (amount == null) {
        gaps++;
        part.gaps++;
      } else {
        change += amount;
        if (amount && !part.moving) {
          part.moving = true;
          moving++;
        }
        part.net += amount;
        if (part.net < part.dip) {
          dip += part.net - part.dip;
          part.dip = part.net;
          if (daily && !part.crossing && running + part.dip <= -daily)
            crossing = part.crossing = { status: 'hit', time: stamp.time, subMs: stamp.subMs, amount: textAmount(running + part.dip) };
        }
      }
      if (loss && closing && (!numeric(safeguardNet(position)) || decimal(safeguardNet(position)) <= -loss)) {
        triggers++;
        part.triggers++;
        if (row.flip) row.flip.ownTrigger = true;
      }
    }
    const active = row => row && byTime({ time: row.event.time + cooldownMs, subMs: row.event.subMs }, stamp) > 0;
    for (const row of batch) {
      const { position, event, entry, clicked } = row;
      if (!entry || !results.has(position)) continue;
      const part = own.get(position);
      const check = { event, clicked, ...(row.fillEvent && {fillEvent:row.fillEvent}) };
      // Observe the ledger immediately before the entry, without its own
      // fees, its subsequent results, or another simultaneous close.
      if (daily) check.daily = dailyState.status !== 'clear' ? dailyState
        : gaps > part.gaps || row.priorGaps ? tie
        : !clicked && moving === 1 && row.priorHit ? row.priorHit
        : running + dip - part.dip + row.priorDip <= -daily ? tie : clear;
      if (loss) check.cooldown = active(lastLoss)
        ? { status: 'hit', time: lastLoss.event.time, subMs: lastLoss.event.subMs, amount: safeguardNet(lastLoss.position) }
        : active(lastMissing) ? missing : triggers > part.triggers + (row.ownTrigger ? 1 : 0) ? tie : clear;
      // A resting increase can have been submitted before the order that
      // eventually opened this position. Only the opening owns its full P&L.
      const checks = results.get(position);
      if (event.action === '新規') checks.unshift(check);
      else checks.push(check);
    }
    if (daily && batch.some(row => row.conflict)) dailyState = { status: 'costs' };
    if (daily && ['clear', 'tie'].includes(dailyState.status)) {
      if (gaps) dailyState = missing;
      else if (moving === 1 && crossing) dailyState = crossing;
      else if (running + change <= -daily)
        dailyState = { status: 'hit', time: stamp.time, subMs: stamp.subMs, amount: textAmount(running + change) };
      else if (running + dip <= -daily) dailyState = tie;
      running += change;
    }
    if (loss) for (const row of batch) {
      if (!row.closing) continue;
      if (!numeric(safeguardNet(row.position))) lastMissing = row;
      else if (decimal(safeguardNet(row.position)) <= -loss) lastLoss = row;
    }
  }
}

function decision(check, rule) {
  const states = rule === 'either' ? [check.daily, check.cooldown] : [check[rule]];
  return states.some(s => s.status === 'hit') ? 'hit' :
    states.some(s => s.status !== 'clear') ? 'held' : 'clear';
}

function scenario(rows, rule, total) {
  let avoided = 0n, forgone = 0n;
  const groups = { hit: [], held: [], add: [], clear: [] };
  for (const { position, checks } of rows) {
    const first = checks[0];
    let check = first, status = first ? decision(first, rule) : 'held';
    if (status === 'hit') {
      const net = decimal(safeguardNet(position));
      if (net < 0n) avoided -= net;
      else forgone += net;
    } else if (status === 'clear') {
      // An add on its own does not own the whole position's P&L.
      const add = checks.find(c => decision(c, rule) === 'hit');
      const unknown = checks.find(c => decision(c, rule) === 'held');
      if (add || unknown) {
        status = add ? 'add' : 'held';
        check = add ?? unknown;
      }
    }
    groups[status].push({ position, check, status });
  }
  const assessed = groups.hit.length + groups.clear.length;
  return {
    groups, assessed,
    avoided: assessed ? textAmount(avoided) : null,
    forgone: assessed ? textAmount(forgone) : null,
    difference: assessed ? textAmount(avoided - forgone) : null,
    remaining: assessed ? textAmount(total + avoided - forgone) : null,
  };
}

// Replay the imported event stream once per source and account. The visible
// sample limits which outcomes are compared, never which events set a rule.
// This fixed-history comparison does not recursively remove later triggers.
export function replayGuards({ positions, sample = positions, linkedPlans, dailyLimit, lossThreshold, cooldownMs, timeZone = 'UTC', dailyBasis, accountPayments = [] }) {
  const daily = limit(dailyLimit), loss = limit(lossThreshold);
  if (dailyBasis != null && !['posted-cashflows','closed-positions'].includes(dailyBasis))
    throw Error(tr('日次上限の集計対象を確認してください。', 'Check the basis for the daily limit.'));
  if (!daily && !loss) throw Error(tr('試す損失額を1つ以上入力してください。', 'Enter at least one loss threshold to test.'));
  if (loss && (!Number.isInteger(cooldownMs) || cooldownMs % 60_000 || cooldownMs < 60_000 || cooldownMs > 86_400_000))
    throw Error(tr('待機時間は1〜1440分の整数で指定してください。', 'Enter a whole number of minutes from 1 to 1,440.'));
  let calendar;
  try {
    if (daily) calendar = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' });
  } catch {
    throw Error(tr('日付を区切るタイムゾーンを確認してください。', 'Check the time zone for daily limits.'));
  }
  const accounts = new Map(), results = new Map();
  let total = 0n;
  for (const p of sample) {
    if (!Number.isSafeInteger(p.closedAt) || !numeric(safeguardNet(p)) ||
        !numeric(tradeOnly(p) ? p.tradeCostExact : p.costExact) || results.has(p)) continue;
    results.set(p, []);
    total += decimal(safeguardNet(p));
  }
  for (const p of positions) {
    const key = accountKey(p);
    if (!accounts.has(key)) accounts.set(key, []);
    accounts.get(key).push(p);
  }
  for (const [key, records] of accounts) {
    const payments = accountPayments.filter(e => e.allocation === 'account' && accountKey(e) === key);
    const posted = daily && dailyBasis === 'posted-cashflows';
    classify(records, { daily:posted ? null : daily, loss, cooldownMs, calendar, linkedPlans, dailyBasis,
      accountPayments:posted || dailyBasis === 'closed-positions' ? [] : payments }, results);
    if (posted) applyPostedReplay(records, payments, results, daily, calendar, timeZone);
  }
  const rows = [...results].map(([position, checks]) => ({ position, checks }));
  const scenarios = {};
  if (daily) scenarios.daily = scenario(rows, 'daily', total);
  if (loss) scenarios.cooldown = scenario(rows, 'cooldown', total);
  if (daily && loss) scenarios.either = scenario(rows, 'either', total);
  return {
    scenarios, count: rows.length, excluded: sample.length - rows.length,
    clicks: rows.filter(({ checks }) => checks[0]?.clicked).length,
    total: rows.length ? textAmount(total) : null,
    overlap: rows.filter(({ checks: [c] }) => c?.daily?.status === 'hit' && c.cooldown?.status === 'hit').length,
  };
}
