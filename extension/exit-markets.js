import { exitContract, exitPriceBars, loadExitDay } from './market.js';

const BAR = 300_000;
const DAY = 86_400_000;
const dayOf = time => time - time % DAY;
const dayKey = (contract, time) => contract + '/' + dayOf(time);
export const EXIT_DAY_LIMIT = 20;

// One review owns the extra bars for a single venue. Reuse a market object for
// all positions of that contract so the replay can index its price series once.
export function createExitMarkets({ venue, demo, perp = [], historicalExits, priceBasis = 'trade' }) {
  const markets = new Map();
  return position => {
    if (position.venue !== venue) return null;
    const contract = demo ? null : exitContract(venue, position.symbol);
    if (demo ? position.symbol !== 'SOL' : !contract || priceBasis !== 'trade') return null;
    if (!markets.has(contract)) {
      const symbol = demo ? 'SOL' : venue === 'bulk' ? contract.slice(0, -4) : contract;
      const base = symbol === (historicalExits?.sourceSymbol ?? 'SOL') ? exitPriceBars(perp) : [];
      const times = new Set(base.map(bar => bar?.time));
      const extra = [];
      // A newer public history read cannot replace a late or conflicting
      // revision in the original series with a price assumed known at close.
      const past = contract && historicalExits?.bars.get(contract);
      for (const bar of past?.values() ?? []) {
        if (!times.has(bar.time)) extra.push(bar);
      }
      markets.set(contract, {
        symbol, contract, perp: extra.length ? [...base, ...extra] : base,
        needsBar(time) {
          const through = historicalExits?.checkedThrough?.get(dayKey(contract, time)) ?? 0;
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
      days.set(dayKey(market.contract, time), { contract: market.contract, time: dayOf(time) });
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
  const attempts = day => failures.get(dayKey(day.contract, day.time)) ?? 0;
  const queue = days.toSorted((a, b) => attempts(a) - attempts(b));
  for (const { contract, time } of queue.slice(0, EXIT_DAY_LIMIT)) {
    if (stop.aborted) break;
    const key = dayKey(contract, time);
    let bars;
    try {
      bars = await loadExitDay(venue, contract, time, { now, signal: stop, fetcher });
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
    for (const bar of exitPriceBars(bars)) if (!past.has(bar.time)) past.set(bar.time, bar);
    // Empty days are still checked. For today's partial response only mark
    // bars whose close had already passed at the start of this request.
    const checked = historicalExits.checkedThrough ??= new Map();
    failures.delete(key);
    const end = Math.min(dayOf(time) + DAY, now - now % BAR);
    checked.set(key, Math.max(checked.get(key) ?? 0, end));
    completed++;
    onProgress?.(progress());
  }
  return progress();
}
