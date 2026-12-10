import { receiptValuations } from './guard-postings.js';
import { decimal, textAmount } from './decimal.js';
import { jupiterCashBounds } from './jupiter-cash-order.js';

// Check the full response before splitting a reused PDA into lifecycles. A
// transaction can affect several PDAs, but cannot be booked twice on one.
function unverifiedPostings(rows) {
  const first = new Map(), invalid = new Set();
  for (const row of rows) {
    const key = JSON.stringify([row.positionId, row.txHash]);
    if (first.has(key)) {
      invalid.add(first.get(key));
      invalid.add(row);
    } else first.set(key, row);
    const borrow = decimal(row.borrowFee);
    if (borrow < 0n || borrow > decimal(row.fee)) invalid.add(row);
  }
  return invalid;
}

// Same-second increases can fund decreases. Increases first, collateral
// movements while non-flat, and decreases last give a feasible size path
// exactly when the timestamp and lifecycle endpoints reconcile. Remember
// constraints only where a different permutation could violate that path.
function cashSizesMatch(records, anchor, cashMoves) {
  if (anchor && (records[0]?.time !== anchor.openedAt || records.at(-1)?.time !== anchor.updatedAt)) return false;
  let held = 0n;
  for (let i = 0; i < records.length;) {
    const start = i, time = records[i].time;
    let increases = 0n, decreases = 0n, zero = false;
    while (records[i]?.time === time) {
      const row = records[i++], size = decimal(row.size);
      if (!size) zero = true;
      else if (row.action === 'Increase') increases += size;
      else decreases += size;
    }
    const next = held + increases - decreases;
    if (next < 0n || held + increases === 0n || (anchor && next === 0n && i < records.length)) return false;
    if (i-start > 1 && (decreases > held || (!held && zero) ||
        (held === decreases && (zero || (anchor && increases))))) {
      for (let j = start; j < i; j++) {
        const row = records[j];
        cashMoves.set(row,{pda:row.positionId,held,delta:decimal(row.size)*(row.action === 'Increase' ? 1n : -1n),
          latest:!!anchor, count:i-start});
      }
    }
    held = next;
  }
  return held === (anchor ? decimal(anchor.sizeMicros) / 1000000n : 0n);
}

// Trade sizes in /trades are USD deltas rounded by Jupiter. A position PDA
// can be reused. Only the period named in /positions has native opening,
// update and residual-size evidence; older zero crossings use displayed USD.
export function groupJupiterPositions(rows, snapshots) {
  const invalid = unverifiedPostings(rows);
  const histories = new Map();
  for (const row of rows) {
    const series = histories.get(row.positionId) ?? [];
    series.push(row);
    histories.set(row.positionId, series);
  }
  const closed = [],
    open = [];
  let unmatched = 0, cashFrom = null;
  const cashAnchors = new Set(), cashMoves = new Map();
  const native = new Map(snapshots.map((snapshot) => [snapshot.id, snapshot]));
  for (const [id, history] of histories) {
    const snapshot = native.get(id);
    // A position address fixes its market and direction even across reopens.
    if (snapshot && history.some(row => row.mint !== snapshot.mint || row.side !== snapshot.side)) {
      unmatched += history.length;
      continue;
    }
    const ordered = history.slice().sort((a, b) => a.time - b.time);
    const earliestNative = snapshot ? ordered.findIndex((row) => row.time >= snapshot.openedAt) : -1;
    const segments =
      earliestNative >= 0
        ? [
            [ordered.slice(0, earliestNative), null],
            [ordered.slice(earliestNative), snapshot],
          ]
        : [[ordered, null]];
    for (const [records, anchor] of segments) {
      if (snapshot) {
        if (cashSizesMatch(records, anchor, cashMoves)) {
          if (anchor) cashAnchors.add(id);
        } else if (!anchor) {
          // An earlier use of this PDA must finish flat before its verified
          // reopening. A missing receipt there cannot affect subsequent days.
          cashFrom = Math.max(cashFrom ?? 0, snapshot.openedAt);
        }
      }
      // These records belong to the latest native lifecycle. A missing
      // boundary proves the segment cannot describe that complete position.
      if (anchor && (records[0]?.time !== anchor.openedAt || records.at(-1)?.time !== anchor.updatedAt)) {
        unmatched += records.length;
        continue;
      }
      let position = null;
      let held = 0n;
      let gross = 0n;
      let fees = 0n;
      let borrow = 0n;
      let knownPnl = true;
      for (let i = 0; i < records.length; i++) {
        const row = records[i];
        if (
          row.time === records[i + 1]?.time ||
          (position && position.symbol !== row.symbol) ||
          (position && position.side !== row.side) ||
          (anchor && row.time > anchor.updatedAt)
        ) {
          // No event sequence for conflicting timestamps. Keep the individual
          // records, but avoid allocating their costs to an invented cycle.
          unmatched += (position?.events.length ?? 0) + records.length - i;
          position = null;
          break;
        }
        if (!position) {
          if (row.kind !== 'fill' || row.action !== 'Increase') {
            unmatched += records.length - i;
            break;
          }
          position = { id, symbol: row.symbol, mint: row.mint, side: row.side, openedAt: row.time,
            ...(anchor?.collateralMint && { collateralMint: anchor.collateralMint }),
            verifiedOpening: Boolean(anchor && row.time === anchor.openedAt), events: [] };
          held = gross = fees = borrow = 0n;
          knownPnl = true;
        }
        const delta = decimal(row.size) * (row.action === 'Increase' ? 1n : -1n);
        held += delta;
        const last = i === records.length - 1;
        if (held < 0n || (anchor && held === 0n && (!last || anchor.sizeMicros !== '0'))) {
          unmatched += position.events.length + records.length - i;
          position = null;
          break;
        }
        const kind =
          row.kind === 'fill'
            ? row.action === 'Increase'
              ? position.events.length
                ? '増玉'
                : '新規'
              : held === 0n
                ? '決済'
                : '部分決済'
            : row.kind === 'collateral'
              ? '担保移動'
              : '用途未確認';
        position.events.push({ row, kind, remaining: textAmount(held) });
        fees += decimal(row.fee);
        borrow += decimal(row.borrowFee);
        if (row.pnl != null) gross += decimal(row.pnl);
        else if (row.action === 'Decrease' && row.kind === 'fill') knownPnl = false;
        if (row.kind === 'unclassified' || invalid.has(row)) knownPnl = false;
        if (held !== 0n) continue;
        const verified = Boolean(
          position.verifiedOpening && last && anchor.sizeMicros === '0'
        );
        closed.push({
          ...position,
          closedAt: row.time,
          verified,
          gross: knownPnl ? textAmount(gross) : null,
          fees: textAmount(fees),
          borrow: textAmount(borrow),
          net: knownPnl ? textAmount(gross - fees) : null,
        });
        position = null;
      }
      if (position) {
        if (position.verifiedOpening && BigInt(anchor.sizeMicros) > 0n && decimal(anchor.sizeMicros) / 1000000n === held) {
          open.push({ ...position, remaining: textAmount(held) });
        } else unmatched += position.events.length;
      }
    }
  }
  return { positions: closed.sort((a, b) => b.closedAt - a.closedAt), open, unmatched, cashAnchors, cashFrom, cashMoves };
}

// Cash is booked on each trade event, including open and collateral-move fees.
// A position need not be closed during that same local day. evaluateRules
// separately handles same-second ordering, local day boundaries and unknowns.
export function jupiterDailyEvidence(review, start, posted = false, asOf = Infinity) {
  const { rows, warning, scopeComplete } = review;
  if (warning || (!scopeComplete && review.cashFrom == null) || !Array.isArray(rows))
    return { cashflows: [], dailyComplete: false };
  const invalid = unverifiedPostings(rows);
  let cashflows = rows.map((row) => {
    let amount = null;
    if (
      row.kind !== 'unclassified' && !invalid.has(row) &&
      (row.pnl != null || row.action === 'Increase' || row.kind === 'collateral')
    ) {
      amount = textAmount(decimal(row.pnl ?? '0') - decimal(row.fee));
    }
    return { time: row.time, amount };
  });
  if (posted) {
    const transactions = new Map();
    for (const [i,row] of rows.entries()) {
      const flow = cashflows[i], move = review.cashMoves?.get(row);
      const tx = transactions.get(row.txHash) ?? {time:row.time,amount:0n,moves:[]};
      // A transaction is atomic across PDAs and has a single timestamp.
      if (row.time !== tx.time) return {cashflows:[],dailyComplete:false};
      tx.amount = flow.amount == null || tx.amount == null ? null : tx.amount + decimal(flow.amount);
      if (move) tx.moves.push(move);
      transactions.set(row.txHash,tx);
    }
    cashflows = [];
    for (const [time,txs] of Map.groupBy(transactions.values(),tx=>tx.time)) {
      if (start != null && time < start) continue;
      const bounds = txs.some(tx => tx.moves.length) ? jupiterCashBounds(txs) : null;
      if (bounds?.invalid) return {cashflows:[],dailyComplete:false};
      for (const [i,tx] of txs.entries()) cashflows.push({time,amount:tx.amount == null ? null : textAmount(tx.amount),
        ...(i === 0 && bounds && {cashBounds:bounds})});
    }
  }
  // An omitted close can share the reopening second. Only a strictly later
  // local midnight excludes that unresolved transaction from the selected day.
  const receipts = posted ? rows.filter(row => !invalid.has(row) && row.fee != null && row.borrowFee != null)
    .flatMap(row => [['realized',decimal(row.pnl ?? 0)],['tradeFee',decimal(row.borrowFee)-decimal(row.fee)],['borrow',-decimal(row.borrowFee)]]
      .map(([kind,value]) => ({postedAt:row.time,currency:'USD',kind,originalAmount:textAmount(value),usdAmount:textAmount(value),
        conversion:{kind:'reported',rate:'1',source:'Jupiter JLP USD receipts'}}))) : [];
  return { cashflows, ...(posted && {valuations:receiptValuations(receipts,start,asOf)}), dailyComplete: scopeComplete === true || (start != null && start > review.cashFrom) };
}
