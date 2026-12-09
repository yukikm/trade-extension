// A position's trade counter can restart after a close. Compare the indexer's
// ordered event IDs or the instruction offsets within a single transaction.
// Separate transaction signatures do not establish order within a slot.
export function compareGmtradeEvents(a, b) {
  if (a.slot !== b.slot) return a.slot - b.slot;
  if (a.recordId && b.recordId) {
    // Same 12-digit slot and five-character block identifier are required.
    if (a.recordId.slice(0, 18) !== b.recordId.slice(0, 18)) return null;
    return a.recordId === b.recordId ? 0 : a.recordId < b.recordId ? -1 : 1;
  }
  if (!a.signature || a.signature !== b.signature) return null;
  const offsets = e => /^\d+\.\d+$/.test(e.instruction) ? e.instruction.split('.').map(Number) : [];
  const left = offsets(a), right = offsets(b);
  if (left.length !== 2 || right.length !== 2 || ![...left, ...right].every(Number.isSafeInteger)) return null;
  return left[0] - right[0] || left[1] - right[1];
}

// A stable grouping for display only. A pair of unrelated transactions is
// still unordered for reconciliation, but cannot split up a known sequence.
export function gmtradeDisplayOrder(a, b) {
  const order = compareGmtradeEvents(a, b);
  if (order !== null) return order;
  const group = e => e.recordId ? 'i' + e.recordId.slice(0, 18) : 's' + e.signature;
  const left = group(a), right = group(b);
  return left < right ? -1 : left > right ? 1 : 0;
}
