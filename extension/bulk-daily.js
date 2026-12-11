import { receiptValuations } from './guard-postings.js';
import { tr } from './i18n.js';
import { decimal, numeric, textAmount, UNIT } from './decimal.js';

const abs = x => x < 0n ? -x : x;
const usdStep = UNIT / 10n ** 18n;
const receipt = x => x / usdStep * usdStep;
const tolerance = decimal('0.00000001');
const held = dailyReason => ({ dailyComplete: false, cashflows: [], dailyReason });
const mismatch = () => held(tr(
  'BULKの約定・手数料・資金調達と決済集計が一致しません。',
  'BULK fills, fees or funding do not match the settlements.'
));
const missing = () => held(tr(
  'BULKの当日開始からの約定・資金調達・決済履歴をすべて確認できません。',
  'BULK fill, funding and settlement history is incomplete for this day.'
));
const unstable = () => held(tr(
  'BULKの通常口座の建玉と履歴を照合できません。次の更新をお待ちください。',
  'Cannot reconcile BULK master positions with history. Waiting for a refresh.'
));

export function sameMasterState(first, last) {
  if (!first || !last || first.positions.size !== last.positions.size) return false;
  // A round trip can leave the same positions but change realized receipts.
  if (['realizedPnl', 'fees', 'funding'].some(k => first.margin[k] !== last.margin[k])) return false;
  for (const [symbol, row] of first.positions) {
    const other = last.positions.get(symbol);
    if (!other || ['size', 'price', 'realizedPnl', 'fees', 'funding'].some(k => row[k] !== other[k]))
      return false;
  }
  return true;
}

// The three newest-first walks may start a few slots apart. Only use their
// complete intersection. A slot number alone cannot date a non-genesis start.
function completeWindow(intervals, all, start) {
  if (intervals.some(range => !range)) return false;
  const ranges = intervals.map(range => range.split('/').map(BigInt));
  if (ranges.some(([, end, asOf]) => end !== asOf)) return false;
  const low = ranges.reduce((n, [a]) => a > n ? a : n, 0n);
  const high = ranges.reduce((n, [, b]) => b < n ? b : n, ranges[0][1]);
  return high > 0n && low <= high && (low === 0n || all.some(r => r.slot >= low && r.slot <= high && r.event.time < start)) &&
    all.every(r => r.event.subaccount != null || (r.slot >= low && r.slot <= high));
}

// Every fill is a single posting (realized change plus its signed fee).
// Maintain remaining entry value at scale² so a reduction followed by an
// increase reweights only the surviving lots. A flip pays its fee just once.
export function bulkDailyEvidence({ start, asOf, elapsed, intervals, all, native, before, after,
    events, closed, matched, settlements, scope }) {
  if (native.coverage !== 'complete' || !completeWindow(intervals, all, start)) return missing();
  if (!sameMasterState(before, after) || elapsed < 0 || elapsed >= 30_000) return unstable();
  const master = row => row.subaccount == null;
  const raw = all.filter(row => master(row.event));
  const count = matched.filter(master).length;
  if (raw.length !== events.filter(master).length || count !== closed.filter(master).length ||
      count !== native.positions.filter(master).length) return mismatch();
  if (native.positions.some(p => master(p) && p.closedAt >= start && p.reason !== 'normal')) return mismatch();
  // A confirmed flat boundary before midnight separates earlier costs and
  // liquidations. Do not cut through a reversal or a position held overnight.
  const prior = new Map();
  for (const p of matched) {
    if (master(p) && p.closedAt < start) {
      const exit = p.events.at(-1);
      prior.set(JSON.stringify([scope(p), exit.id]), decimal(exit.quantity));
    }
  }
  const flat = new Map();
  for (const [index, {event: e}] of raw.entries()) {
    if (e.time >= start) break;
    if (e.type === 'fill' && prior.get(JSON.stringify([scope(e), e.id])) === decimal(e.quantity))
      flat.set(e.symbol, index);
  }
  const live = new Map(), cashflows = [], receipts = [];
  let last;
  for (const [index, { event: e, unsupported, fundingSize, slot, seq }] of raw.entries()) {
    if (index <= (flat.get(e.symbol) ?? -1)) continue;
    if (unsupported || !e.symbol.endsWith('-USD')) return held(tr(
      'BULKに通常のUSD建て約定として照合できない明細があります。',
      'Some BULK records cannot be verified as ordinary USD trades.'
    ));
    if (e.time > asOf || (e.time === asOf && e.subMs) ||
        (last && (slot < last.slot || (slot === last.slot && seq <= last.seq)))) return missing();
    last = { slot, seq };
    const p = live.get(e.symbol) ?? { size: 0n, value: 0n, realized: 0n, fees: 0n, funding: 0n };
    let amount;
    if (e.type === 'funding') {
      if (!p.size || !numeric(fundingSize) || decimal(fundingSize) !== p.size)
        return mismatch();
      p.funding += decimal(e.amount);
      amount = -decimal(e.amount);
    } else {
      const price = decimal(e.price), qty = decimal(e.quantity);
      const delta = e.side === 'buy' ? qty : -qty;
      const old = p.size, remaining = old + delta;
      p.fees += decimal(e.fee);
      amount = -decimal(e.fee);
      if (!old || (old > 0n) === (delta > 0n)) {
        p.value += price * qty;
      } else {
        const reduced = qty < abs(old) ? qty : abs(old);
        const basis = p.value * reduced / abs(old);
        const profit = receipt((price * reduced - basis) * (old > 0n ? 1n : -1n) / UNIT);
        p.value -= basis;
        if (reduced < abs(old)) {
          amount += profit;
          p.realized += profit;
        } else {
          const settled = settlements.get(JSON.stringify([scope(e), e.id]));
          if (!settled || abs(decimal(settled.gross) - p.realized - profit) > tolerance ||
              abs(decimal(settled.funding) - p.funding) > tolerance) return mismatch();
          // Use only the remaining realized amount, never the entire lifecycle.
          amount += decimal(settled.gross) - p.realized;
          p.realized = p.funding = 0n;
          // The exchange splits a reversal fee between adjacent positions.
          // Reconcile the chain when flat without changing any posting time.
          p.fees -= decimal(settled.fees);
          const flipFee = remaining ? decimal(e.fee) : 0n;
          if (abs(p.fees) > abs(flipFee) + tolerance || (abs(p.fees) > tolerance && p.fees * flipFee < 0n))
            return mismatch();
          p.value = price * abs(remaining);
        }
      }
      p.size = remaining;
      if (remaining) live.set(e.symbol, p);
      else live.delete(e.symbol);
    }
    if (e.time >= start) {
      const fee = e.type === 'funding' ? -decimal(e.amount) : -decimal(e.fee);
      const components = e.type === 'funding' ? [['funding',fee]] : [['tradeFee',fee],['realized',amount-fee]];
      for (const [kind,value] of components) receipts.push({postedAt:e.time,kind,currency:'USD',originalAmount:textAmount(value),
        usdAmount:textAmount(value),conversion:{kind:'reported',rate:'1',source:'BULK USD receipts'}});
    }
    if (e.time >= start) cashflows.push({ time: e.time, ...(e.subMs && { subMs: e.subMs }), amount: textAmount(amount), sequence: cashflows.length });
  }
  if (live.size !== before.positions.size) return unstable();
  for (const [symbol, p] of live) {
    const first = before.positions.get(symbol);
    if (first?.size !== p.size || abs(first.price * abs(p.size) - p.value) > decimal('0.000001') * abs(p.size) ||
        (first.realizedPnl != null && abs(first.realizedPnl - p.realized) > tolerance) ||
        (first.fees != null && abs(first.fees + p.fees) > tolerance) ||
        (first.funding != null && abs(first.funding + p.funding) > tolerance)) return unstable();
  }
  return { dailyComplete: true, cashflows, dailyReason: null, valuations:receiptValuations(receipts,start,asOf),
    masterState: { positions: after.positions, margin: after.margin } };
}
