import { decimal, positivePrice, textAmount, UNIT } from './decimal.js';
import { createExitMarkets, loadExitDays, missingExitDays } from './exit-markets.js';
import { indexExitBars, replayExit } from './exit-replay.js';

const holds = [15, 30, 60];

// The caller has already matched one opening and one closing fill. Keep the
// amounts local and use the review's day-scoped public trade candles only.
export async function clickExits(venue, symbol, trade, { now = Date.now(), fetcher, signal } = {}) {
  const { side, entry, quantity, openedAt, closedAt, exit, openedAfterMs, closedAfterMs } = trade ?? {};
  if (signal?.aborted || !['long', 'short'].includes(side) ||
      ![entry, quantity, exit].every(positivePrice)) return [];

  // Both legs of this comparison exclude fees, funding and slippage. With
  // costs set to zero the replay's difference is relative to actual gross.
  const signedSize = decimal(quantity) * (side === 'long' ? 1n : -1n);
  const actual = signedSize * (decimal(exit) - decimal(entry)) / UNIT;
  const position = {
    venue, symbol, side, openedAt, closedAt, openedAfterMs, closedAfterMs,
    netExact: textAmount(actual),
    events: [{ type: 'fill', action: '新規', time: openedAt, quantity, price: entry, fee: 0 }],
  };
  const historicalExits = { bars: new Map() };
  const marketFor = createExitMarkets({ venue, historicalExits });
  const market = marketFor(position);
  if (!market) return [];
  function simulate(series) {
    const bars = indexExitBars(series.perp, now);
    return holds.map(holdMinutes => replayExit({
      position, venue, symbol: series.symbol, asOf: now, bars, holdMinutes,
      feeBps: 0, slippageBps: 0, carryBpsPerHour: 0,
    }));
  }

  // A first pass without candles identifies only fully elapsed exit bars.
  // Reusing replayExit also preserves its sub-millisecond boundary handling.
  const days = missingExitDays([{ position, results: simulate(market) }], marketFor);
  if (!days.length) return [];
  await loadExitDays(days, { venue, historicalExits, now, fetcher, signal });
  if (signal?.aborted) return [];
  const loaded = createExitMarkets({ venue, historicalExits })(position);
  return simulate(loaded).flatMap(({ status, exitTime, exitPrice, gross, difference }, i) =>
    status === 'reference' && [exitPrice, gross, difference].every(Number.isFinite)
      ? [{ minutes: holds[i], time: exitTime, price: exitPrice, gross, difference }]
      : []
  );
}
