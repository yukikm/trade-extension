import { decimal } from './decimal.js';
import { syncFailed } from './history-sync.js';
import { jupiterImport } from './jupiter-import.js';
import { jupiterMints } from './markets.js';

export function savedJupiter(file, account) {
  return (file?.nativePositions ?? []).filter(p => p.native === true &&
    p.venue === 'jupiter' && p.account === account && p.subaccount === null);
}

// Include the most recent saved lifecycle for overlap, as well as the entire
// latest lifecycle of every PDA, even a position opened before the last sync.
export function jupiterBoundary(account, saved, snapshots) {
  if (!Array.isArray(saved) || !saved.length || !snapshots?.length) syncFailed();
  const byPda = new Map(snapshots.map(p => [p.id, p]));
  let newest;
  for (const p of saved) {
    const snapshot = byPda.get(p.positionId);
    if (p.account !== account || p.venue !== 'jupiter' || p.native !== true || p.subaccount !== null ||
        !snapshot || p.side !== snapshot.side || !Object.hasOwn(jupiterMints, p.symbol) || jupiterMints[p.symbol] !== snapshot.mint ||
        !Number.isSafeInteger(p.openedAt) ||
        !Number.isSafeInteger(p.closedAt) || p.closedAt > snapshot.updatedAt ||
        (p.openedAt !== snapshot.openedAt && p.closedAt >= snapshot.openedAt)) syncFailed();
    // The API timestamps are in seconds. Recheck every close tied for
    // latest, even when all of those PDAs have since been reopened.
    if (!newest || p.closedAt > newest.closedAt ||
        (p.closedAt === newest.closedAt && p.openedAt < newest.openedAt)) newest = p;
  }
  const start = Math.min(newest.openedAt, ...snapshots.map(p => p.openedAt));
  if (!Number.isSafeInteger(start) || start <= 0 || start % 1000 !== 0) syncFailed();
  return start;
}

const equal = (a,b) => a == null || b == null ? a === b : decimal(a) === decimal(b);
function sameEvent(row, event) {
  return row.txHash === event.id && row.time === event.time &&
    (row.kind === 'fill' ? event.type === 'usdFill' &&
      row.action === (['新規','増玉'].includes(event.action) ? 'Increase' : 'Decrease')
      : row.kind === 'collateral' && event.type === 'collateral') &&
    equal(row.size, event.sizeUsd) && equal(row.price, event.price) &&
    equal(row.collateralUsdDelta, event.collateralUsdDelta) && equal(row.pnl, event.gross) &&
    equal(row.borrowFee, event.borrow) && decimal(row.fee) === decimal(event.fee) + decimal(event.borrow);
}

// The API can reuse a PDA. The old close remains evidence for its original
// interval only. Never promote a historical USD zero crossing to a new close.
export function verifyJupiterUpdate(review, saved, snapshots, from) {
  if (review.warning || !review.scopeComplete || !snapshots?.length) syncFailed();
  const loaded = new Map();
  for (const row of review.rows) {
    if (row.time < from) syncFailed();
    if (!loaded.has(row.positionId)) loaded.set(row.positionId, new Map());
    const records = loaded.get(row.positionId);
    if (records.has(row.txHash)) syncFailed();
    records.set(row.txHash, row);
  }
  // Check both directions. A late collateral fee can leave every previously
  // saved record and the closing size intact. A reused PDA only certifies its
  // latest lifecycle, so it cannot repair that older settlement on this path.
  const cursors = new Map();
  for (const position of saved.toSorted((a, b) => a.openedAt - b.openedAt)) {
    if (position.closedAt < from) continue;
    const records = loaded.get(position.positionId);
    if (!records) syncFailed();
    if (!cursors.has(position.positionId)) cursors.set(position.positionId, {
      rows: [...records.values()].sort((a, b) => a.time - b.time), index: 0,
    });
    const cursor = cursors.get(position.positionId);
    while (cursor.rows[cursor.index]?.time < position.openedAt) cursor.index++;
    for (const event of position.events) {
      if (event.time < from) continue;
      const row = cursor.rows[cursor.index++];
      if (!row || row.symbol !== position.symbol || !sameEvent(row, event)) syncFailed();
    }
    if (cursor.rows[cursor.index]?.time <= position.closedAt) syncFailed();
  }
  const batch = jupiterImport(review.account, review);
  const checked = new Set([...batch.positions.map(p => p.positionId), ...review.open.map(p => p.id)]);
  if (snapshots.some(s => !checked.has(s.id))) syncFailed();
  return batch;
}
