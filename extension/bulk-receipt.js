// A successful, single-action response is evidence of an order ID, never a
// substitute for the independently retrieved order and fill ledgers.
import './order-decision.js';
import { isOrderAsset } from './markets.js';
import { decimal, textAmount } from './decimal.js';

const amount = value => ['string', 'number'].includes(typeof value) &&
  /^-?\d{1,20}(?:\.\d{1,18})?$/.test(String(value)) ? decimal(value) : null;

export function bulkReceiptFor(plan, response) {
  const { orderId, status, filled, remaining, price } = response ?? {};
  if (!globalThis.PerpAtlasOrderDecision.validPublicKey(orderId) ||
      plan?.venue !== 'bulk' || plan.mode !== 'live' || plan.dataMode !== 'live-order' ||
      !isOrderAsset(plan.symbol) || plan.subaccount != null || plan.inputUnit !== plan.symbol ||
      !['open', 'increase'].includes(plan.capture?.purpose) || !['short', 'long'].includes(plan.side) ||
      !['limit', 'market'].includes(plan.capture.orderType)) return null;
  const quantity = amount(plan.capture.rawQuantity);
  if (!quantity || quantity <= 0n || Number(plan.capture.rawQuantity) !== plan.inputValue) return null;
  const receipt = { orderId, status };
  const limit = amount(response.limitPrice);
  if (plan.capture.orderType === 'limit') {
    if (!(limit > 0n) || (plan.capture.limitPrice != null && amount(plan.capture.limitPrice) !== limit)) return null;
    receipt.limitPrice = textAmount(limit);
  } else if (response.limitPrice !== undefined) return null;
  if (status === 'resting') return plan.capture.orderType === 'limit' &&
    [filled, remaining, price].every(x => x === undefined) ? receipt : null;
  if (!['working', 'filled', 'partiallyFilled'].includes(status) || !amount(filled) || !(amount(price) > 0n))
    return null;
  const direction = plan.side === 'long' ? 1n : -1n;
  if (limit && direction * (amount(price) - limit) > 0n) return null;
  const size = direction * amount(filled);
  if (size <= 0n || size > quantity || (status === 'filled') !== (size === quantity)) return null;
  if (status === 'working') {
    if (plan.capture.orderType !== 'limit' || !amount(remaining) ||
        direction * amount(remaining) !== quantity - size) return null;
  } else if (remaining !== undefined) return null;
  return { ...receipt, filled: textAmount(size), price: textAmount(amount(price)) };
}

// A receipt still identifies an order when an old bridge supplied no clock.
// Replaying the final decision also requires the resolver's own send time.
export function timedBulkReceipt(plan, response, receivedAt) {
  const receipt = bulkReceiptFor(plan, response);
  const submittedAt = response?.submittedAt;
  if (!receipt || !Number.isSafeInteger(plan.time) || !Number.isSafeInteger(receivedAt) ||
      !Number.isSafeInteger(submittedAt) || submittedAt < plan.time ||
      submittedAt > receivedAt || submittedAt - plan.time >= 15000) return receipt;
  return { ...receipt, submittedAt, source:'bulk.post.v1' };
}

// The immediate executions on a working order must be an exact prefix of
// the venue's fills. Later fills can change both total size and average price.
function matchesPrefix(fills, order, size, price) {
  let quantity = 0n, value = 0n;
  for (const fill of fills) {
    if (fill.orderId !== order.orderId || fill.side !== order.side) return false;
    const q = decimal(fill.quantity);
    quantity += q;
    value += q * decimal(fill.price);
    if (quantity > size) return false;
    if (quantity === size) {
      const error = value - size * price;
      return (error < 0n ? -error : error) <= size * decimal('0.000001');
    }
  }
  return false;
}

export function receiptMatches(plan, order, fills = []) {
  const receipt = plan.bulkReceipt;
  if ((order.symbol ?? 'SOL') !== plan.symbol || !receipt || receipt.orderId !== order.orderId || !globalThis.PerpAtlasOrderDecision.validPublicKey(order.orderId) ||
      plan.capture.orderType !== order.type || order.status.startsWith('rejected')) return false;
  if (order.type === 'limit' && (!(amount(receipt.limitPrice) > 0n) ||
      amount(receipt.limitPrice) !== decimal(order.price))) return false;
  if (receipt.status === 'resting') return order.type === 'limit';
  if (!amount(receipt.filled) || !(amount(receipt.price) > 0n)) return false;
  const size = amount(receipt.filled), total = amount(order.filled);
  if (size <= 0n || total < size) return false;
  if (receipt.status === 'working') {
    if (order.type !== 'limit' || size >= decimal(order.quantity)) return false;
    if (total > size) return matchesPrefix(fills, order, size, amount(receipt.price));
  } else if (!['filled', 'partiallyFilled'].includes(receipt.status) || total !== size ||
      order.status === 'open' || (receipt.status === 'filled') !== (order.status === 'filled')) return false;
  // Compare the actual executions directly with the response as well. Two
  // independent one-tick tolerances against the order VWAP do not compose.
  if (fills.length && !matchesPrefix(fills, order, size, amount(receipt.price))) return false;
  const difference = decimal(order.vwap) - amount(receipt.price);
  return (difference < 0n ? -difference : difference) <= decimal('0.000001');
}
