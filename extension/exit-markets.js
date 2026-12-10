import { exitBasis } from './exit-reference.js';
import { exitContract, exitPriceBars, loadExitDay } from './market.js';
import { decimal, numeric } from './decimal.js';

const BAR = 300_000;
const DAY = 86_400_000;
const dayOf = time => time - time % DAY;
const dayKey = (contract, time) => contract + '/' + dayOf(time);
export const EXIT_DAY_LIMIT = 20;

// A rolling feed or a delayed chart can overlap an earlier day lookup.
// Keep late revisions out of the original candle and withhold any two
// conflicting on-time observations, including a GMTrade entry close.
function reconcileBar(original, next) {
  if (!original) return next;
  const end = original.time + BAR;
  if (!next || original.open == null || original.availableAt > end || next.availableAt > end) return original;
  for (const field of ['open', 'high', 'low', 'close', 'volume']) {
    const a = original[field], b = next[field];
    if (a === b || (a == null && b == null) || (numeric(a) && numeric(b) && decimal(a) === decimal(b))) continue;
    return { time: original.time, availableAt: end };
  }
  return original;
}

// One review owns the extra bars for a single venue. Reuse a market object for
// all positions of that contract so the replay can index its price series once.
export function createExitMarkets({ venue, demo, perp = [], historicalExits, priceBasis = 'trade' }) {
  const markets = new Map();
  return position => {
    if (position.venue !== venue) return null;
    const contract = demo ? null : exitContract(venue, position.symbol, priceBasis);
    const sourceSymbol = historicalExits?.sourceSymbol ?? 'SOL';
    if (demo ? position.symbol !== sourceSymbol : !contract || priceBasis !== exitBasis(venue, false)) return null;
    if (!markets.has(contract)) {
      const symbol = demo ? sourceSymbol : venue === 'bulk' ? contract.slice(0, -4) : contract;
      const base = symbol === sourceSymbol ? exitPriceBars(perp) : [];
      const times = new Set(base.map(bar => bar?.time));
      const extra = [];
      // A newer public history read cannot replace a late or conflicting
      // revision in the original series with a price assumed known at close.
      const past = contract && historicalExits?.bars.get(contract);
      for (const bar of past?.values() ?? []) {
        if (!times.has(bar.time)) extra.push(bar);
      }
      const merged = past?.size ? base.map(bar => reconcileBar(bar, past.get(bar?.time))) : base;
      markets.set(contract, {
        symbol, contract, priceBasis, recent: venue === 'gmtrade', perp: extra.length ? [...merged, ...extra] : merged,
        needsBar(time) {
          const through = historicalExits?.checkedThrough?.get(dayKey(contract, venue === 'gmtrade' ? 0 : time)) ?? 0;
          return !!contract && time >= through && !times.has(time) && !past?.has(time);
        },
      });
    }
    return markets.get(contract);
  };
}

export function missingExitDays(rows, marketFor) {
  const days = new Map();
  for (const { position, results } of rows) {
    const market = marketFor(position);
    if (!market?.contract) continue;
    for (const { missingExitBarAt: time } of results) {
      if (!Number.isSafeInteger(time) || time < 0 || time % BAR || !market.needsBar(time)) continue;
      const key = dayKey(market.contract, market.recent ? 0 : time);
      days.set(key, { contract: market.contract, time: dayOf(time) });
    }
  }
  return [...days.values()].sort((a, b) => b.time - a.time);
}

// Only the public contract and a UTC day go to the exchange, even when many
// positions share an exit. Keep each successful day on cancellation or error.
export async function loadExitDays(days, { venue, historicalExits, signal, onProgress, fetcher, now = Date.now() }) {
  const signals = [historicalExits.signal, signal].filter(Boolean);
  const stop = AbortSignal.any(signals);
  let completed = 0, failed = 0, lastError = '';
  const progress = () => ({ completed, failed, remaining: days.length - completed - failed, lastError });
  // Try untouched days before retries so a failed first page cannot block
  // older contracts. Equal retry counts preserve the original newest-first order.
  const failures = historicalExits.failures ??= new Map();
  const recent = venue === 'gmtrade';
  const attempts = day => failures.get(dayKey(day.contract, recent ? 0 : day.time)) ?? 0;
  const queue = days.toSorted((a, b) => attempts(a) - attempts(b));
  for (const { contract, time } of queue.slice(0, EXIT_DAY_LIMIT)) {
    if (stop.aborted) break;
    const key = dayKey(contract, recent ? 0 : time);
    let bars;
    try {
      bars = await loadExitDay(venue, contract, time, { now, signal: stop, fetcher, priceBasis: exitBasis(venue, false) });
    } catch (error) {
      if (stop.aborted) break;
      failures.set(key, (failures.get(key) ?? 0) + 1);
      failed++;
      lastError = error.message;
      onProgress?.(progress());
      if ([401, 403, 429].includes(error.status)) break;
      continue;
    }
    if (stop.aborted) break;
    const cache = historicalExits.bars;
    if (!cache.has(contract)) cache.set(contract, new Map());
    const past = cache.get(contract);
    for (const bar of exitPriceBars(bars)) past.set(bar.time, reconcileBar(past.get(bar.time), bar));
    // Empty days are still checked. For today's partial response only mark
    // bars whose close had already passed at the start of this request.
    const checked = historicalExits.checkedThrough ??= new Map();
    failures.delete(key);
    const end = Math.min(recent ? now : dayOf(time) + DAY, now - now % BAR);
    checked.set(key, Math.max(checked.get(key) ?? 0, end));
    completed++;
    onProgress?.(progress());
  }
  return progress();
}
