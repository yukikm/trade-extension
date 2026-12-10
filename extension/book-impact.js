// The order size is a quote notional. Walk only the visible side of one
// snapshot. A short sells into bids. Use quote proceeds as its size too.
import { decimal, displayValue, positive, PRECISION, textAmount, UNIT } from './decimal.js';

const exactAmount = value => positive(value) ? decimal(value, { exact: true }) : null;

export function priceAtSize(levels, side, notional) {
  const amount = exactAmount(notional);
  if (!['long', 'short'].includes(side) || !amount || !levels.length) return null;
  const budget = amount * UNIT;
  let remaining = budget, quantity = 0n;
  for (const [price, size] of levels) {
    const capacity = price * size;
    if (remaining <= capacity) {
      // Keep the last partial quantity as a fraction until computing the
      // average. Even a tiny size filled at the best bid has zero impact.
      const average = budget * price / (quantity * price + remaining);
      const best = levels[0][0];
      const bps = (average - best) * (side === 'long' ? 10000n : -10000n) * UNIT / best;
      return { average: displayValue(average), bps: displayValue(bps) };
    }
    quantity += size;
    remaining -= capacity;
  }
  // Summed price × size has twice the scale. Never round a shortfall up to a full fill.
  return { visible: textAmount(budget - remaining, 2 * Number(PRECISION)) };
}

export function orderBook(sides, unpack) {
  if (!Array.isArray(sides) || sides.length !== 2 || sides.some(side => !Array.isArray(side) || !side.length))
    return null;
  const book = [];
  for (const [i, side] of sides.entries()) {
    const prices = new Set(), levels = [];
    for (const row of side) {
      if (!row || typeof row !== 'object') return null;
      const [px, size] = unpack(row).map(exactAmount);
      if (!px || !size || prices.has(px)) return null;
      prices.add(px);
      levels.push([px, size]);
    }
    levels.sort(([a], [b]) => (a < b ? -1 : 1) * (i ? 1 : -1));
    book.push(levels);
  }
  return book;
}
