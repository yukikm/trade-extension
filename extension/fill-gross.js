import { decimal, numeric, UNIT } from './decimal.js';

const usdQuantum = UNIT / 10n ** 18n;

// Keep the cost basis of the remaining quantity after each partial close.
// Both the position total and the dated receipts use the same exit amounts.
export function realizedFillAmounts(position) {
  const amounts = new Map();
  const direction = position.side === 'long' ? 1n : -1n;
  let held = 0n, basis = 0n, realized = 0n;
  for (const event of position.events) {
    if (event.type !== 'fill' || !numeric(event.price) || !numeric(event.quantity)) continue;
    const quantity = decimal(event.quantity), value = quantity * decimal(event.price);
    if (event.action === '新規' || event.action === '増玉') {
      held += quantity;
      basis += value;
      continue;
    }
    if (!['部分決済', '決済'].includes(event.action) || !held || quantity > held) continue;
    const removed = basis * quantity / held;
    const closing = position.closedAt != null && event === position.events.at(-1);
    const profit = numeric(event.reportedGross) ? decimal(event.reportedGross) :
      closing && numeric(position.grossExact) ? decimal(position.grossExact) - realized :
      direction * (value - removed) / UNIT / usdQuantum * usdQuantum;
    amounts.set(event, profit);
    realized += profit;
    basis -= removed;
    held -= quantity;
  }
  return amounts;
}
