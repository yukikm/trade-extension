import { decimal, displayValue, numeric, positivePrice, textAmount } from './decimal.js';

// Only loadJupiterPositionReview provides a native opening, zero balance and
// matching update time. Earlier USD zero crossings on a reused PDA are not
// independently verified. Never infer a token quantity from the USD delta.
function normalize(account, p) {
  if (!p.verified || !p.verifiedOpening || ![p.gross, p.net, p.fees, p.borrow].every(numeric) ||
      !p.events.length || p.events[0].row.time !== p.openedAt || p.events.at(-1).row.time !== p.closedAt)
    return null;

  let gross = 0n, cost = 0n, borrow = 0n, added = 0n, removed = 0n;
  const events = [], transactions = new Set();
  for (const { row, kind, remaining } of p.events) {
    if (row.positionId !== p.id || row.mint !== p.mint || row.symbol !== p.symbol || row.side !== p.side ||
        !row.txHash || transactions.has(row.txHash) || row.time <= events.at(-1)?.time ||
        ![row.size, row.fee, row.borrowFee, remaining].every(numeric) ||
        (row.pnl != null && !numeric(row.pnl))) return null;
    transactions.add(row.txHash);
    const size = decimal(row.size), total = decimal(row.fee), interest = decimal(row.borrowFee);
    if (interest < 0n || total < interest) return null;
    if (row.kind === 'fill') {
      if (size <= 0n || !positivePrice(row.price)) return null;
      if (row.action === 'Increase') added += size;
      else if (row.action === 'Decrease' && row.pnl != null) removed += size;
      else return null;
    } else if (row.kind !== 'collateral' || size || !numeric(row.collateralUsdDelta) ||
        !decimal(row.collateralUsdDelta)) return null;
    if (added - removed !== decimal(remaining) || removed > added ||
        (removed === added && row.time !== p.closedAt)) return null;
    gross += decimal(row.pnl ?? '0');
    cost += total;
    borrow += interest;
    events.push({
      type: row.kind === 'fill' ? 'usdFill' : 'collateral', id: row.txHash, time: row.time, action: kind,
      sizeUsd: row.size, price: row.price, remainingUsd: remaining, collateralUsdDelta: row.collateralUsdDelta,
      // The API fee includes borrow. The common review shows them separately.
      reportedFee: row.fee, fee: textAmount(total - interest), borrow: row.borrowFee, gross: row.pnl,
    });
  }
  if (!added || added !== removed || gross !== decimal(p.gross) || cost !== decimal(p.fees) ||
      borrow !== decimal(p.borrow) || gross - cost !== decimal(p.net)) return null;

  const nativeId = JSON.stringify([p.id, p.openedAt]);
  return {
    native: true, venue: 'jupiter', account, subaccount: null, nativeId, positionId: p.id,
    id: JSON.stringify(['native', 'jupiter', account, null, nativeId]),
    ...(p.collateralMint && { marketMint: p.mint, collateralMint: p.collateralMint }),
    symbol: p.symbol, side: p.side, openedAt: p.openedAt, closedAt: p.closedAt, events,
    quantity: 0, entryQty: null, exitQty: null, avgEntry: null, avgExit: null,
    entryValue: displayValue(added), exitValue: displayValue(removed),
    fees: displayValue(cost - borrow), feesExact: textAmount(cost - borrow),
    borrow: displayValue(borrow), borrowExact: textAmount(borrow), funding: 0, fundingExact: '0',
    gross: displayValue(gross), grossExact: textAmount(gross),
    cost: displayValue(cost), costExact: textAmount(cost),
    net: displayValue(gross - cost), netExact: textAmount(gross - cost),
  };
}

export function jupiterImport(account, review) {
  const positions = [];
  if (review.account === account && !review.warning) {
    for (const p of review.positions) {
      const verified = normalize(account, p);
      if (verified) positions.push(verified);
    }
  }
  return { positions, excluded: review.positions.length - positions.length };
}
