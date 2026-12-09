import { demoHistory, parseHistory } from './review.js';

export const historyKey = 'perp-review.history.v1';

export function storedHistory() {
  const raw = localStorage.getItem(historyKey);
  if (raw == null) return { version: 1, startsFlat: true, events: [], revision: null };
  const data = JSON.parse(raw);
  return {
    ...parseHistory(data, { allowSettlements: true }),
    revision: data.revision ?? null,
    orderLinks: data.orderLinks ?? [],
    bulkOrders: data.bulkOrders ?? [],
  };
}

// Keep the example ledger identical in the chart preview and the full journal.
// Demo mode must never need access to the user's imported history.
export function reviewHistory({ demo, venue, spot, perp }) {
  return demo
    ? parseHistory(demoHistory(spot.at(-1)?.time ?? Date.now(), venue || 'bulk', perp))
    : storedHistory();
}
