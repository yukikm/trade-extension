import { realizedFillAmounts } from './fill-gross.js';
import { decimal, numeric } from './decimal.js';
import { accountKey } from './similar-trades.js';

// Realized cash, never mark-to-market. Carry the basis of the remaining lots
// across additions. Only the last fill sees the final USD settlement adjustment.
export function postings(position, plans) {
  const rows = [], orders = new Set();
  const gains = realizedFillAmounts(position);
  let fees = 0n, funding = 0n;
  for (const event of position.events) {
    const closing = position.closedAt != null && event === position.events.at(-1);
    let amount = null, grossAmount = null;
    if (['tradeFee', 'rebate', 'liquidation', 'funding', 'borrow'].includes(event.type)) {
      if (numeric(event.amount)) {
        amount = -decimal(event.amount);
        if (event.type === 'funding') funding -= amount;
      }
    } else if (position.native && position.venue === 'jupiter') {
      const needsPnl = ['部分決済', '決済'].includes(event.action);
      if (numeric(event.fee) && numeric(event.borrow) && (numeric(event.gross) || (!needsPnl && event.gross == null)))
        amount = decimal(event.gross ?? 0) - decimal(event.fee) - decimal(event.borrow);
    } else if (event.type === 'fill' && numeric(event.price) && numeric(event.quantity)) {
      if (numeric(event.fee)) { amount = -decimal(event.fee); fees -= amount; }
      if (event.action !== '新規' && event.action !== '増玉') {
        grossAmount = gains.get(event) ?? null;
        amount = amount != null && grossAmount != null ? amount + grossAmount : null;
      }
    }
    // Split fills of one known order are not independent decisions.
    const entry = event.action === '新規' || (event.action === '増玉' && (!event.orderId || !orders.has(event.orderId)));
    if (entry && event.orderId) orders.add(event.orderId);
    // An unmatched BULK cost adjustment has no known posting date. It can
    // still be used for the settled cooldown, never as a new cash receipt.
    const settled = closing && !position.native && event.settlement;
    const feeGap = settled && numeric(position.feesExact) ? fees - decimal(position.feesExact) : null;
    const conflict = settled && (!numeric(position.feesExact) || !numeric(position.fundingExact) || funding !== decimal(position.fundingExact));
    // Only the verified order book can bind an earlier button click to this
    // fill. A manual plan, a JSON planId or proximity is not a timestamp.
    const claim = entry && event.bulkOrder && plans?.get(event.planId);
    const plan = claim?.plan;
    const clicked = plan?.capture && !claim.reason && claim.fills[0] === event &&
      Number.isSafeInteger(plan.time) && plan.time <= event.time;
    if (clicked) rows.push({
      position, event: { time: plan.time, action: event.action }, amount: 0n, entry: true, clicked: true, fillEvent:event,
    });
    rows.push({ position, event, amount, grossAmount, closing, conflict, feeGap, entry: entry && !clicked });
  }
  return rows;
}

// One fill can end one position and open another. Its close cannot have
// triggered a cooldown before its own opening, and its cash posts only once.
export function mergeReversals(rows) {
  const key = row => JSON.stringify([accountKey(row.position), row.position.symbol, row.event.idScope, row.event.id]);
  const closes = new Map(), settled = new Map(), carried = new Set();
  for (const row of rows) {
    if (row.closing && row.event.type === 'fill') closes.set(key(row), row);
    if (row.feeGap != null) settled.set(row.position, row);
  }
  for (const opening of rows) {
    if (opening.event.type !== 'fill' || opening.event.action !== '新規') continue;
    const closing = closes.get(key(opening));
    if (!closing || closing.event.time !== opening.event.time || (closing.event.subMs ?? '') !== (opening.event.subMs ?? '')) continue;
    closing.flip = opening;
    const wholeFee = opening.event.accountFee;
    if (wholeFee && closing.event.accountFee?.usd === wholeFee.usd && closing.grossAmount != null)
      opening.amount = closing.grossAmount - decimal(wholeFee.usd);
    else opening.amount = opening.amount == null || closing.amount == null ? null : opening.amount + closing.amount;
    closing.amount = 0n;
    if (closing.feeGap != null) carried.add(opening.position);
  }
  // BULK can allocate a different fraction of a reversal fee to each
  // lifecycle than the ledger's proportional split. Carry only the residual
  // of that actual fee and require an exact match when the chain ends.
  for (const [position, start] of settled) {
    if (carried.has(position)) continue;
    let gap = 0n;
    for (let close = start; close; close = settled.get(close.flip?.position)) {
      gap += close.feeGap;
      if (!close.flip) {
        if (gap) close.conflict = true;
        break;
      }
      const allocated = decimal(close.flip.event.fee);
      const fee = decimal(close.event.fee) + allocated, remaining = allocated + gap;
      if (fee < 0n ? remaining < fee || remaining > 0n : remaining < 0n || remaining > fee) {
        close.conflict = true;
        gap = 0n;
      } else if (gap) {
        close.allocatedFee = fee - remaining;
        close.flip.allocatedFee = remaining;
      }
    }
  }
}
