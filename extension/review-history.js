import { demoHistory, parseHistory, reconstructPositions } from './review.js';
import { checkedNativePositions, checkHistorySize } from './native-history.js';
import { gmtradeDisplayOrder } from './gmtrade-order.js';
import { comparePhoenixEvents } from './phoenix-overlap.js';
import { tr } from './i18n.js';

export const historyKey = 'perp-review.history.v1';
// The browser's storage event is sent only to other documents.
export const localHistoryChanges = new EventTarget();

export function storedHistory() {
  const raw = localStorage.getItem(historyKey);
  if (raw == null) return { version: 1, startsFlat: true, events: [], revision: null };
  const data = JSON.parse(raw);
  const history = {
    ...parseHistory(data, { allowSettlements: true }),
    nativePositions: checkedNativePositions(data.nativePositions),
    revision: data.revision ?? null,
    orderLinks: data.orderLinks ?? [],
    bulkOrders: data.bulkOrders ?? [],
    syncPoints: Array.isArray(data.syncPoints) ? data.syncPoints.filter(p => p?.version === 1) : [],
  };
  checkHistorySize(history);
  return history;
}

// Different imports can add a newer close at the same wall-clock time.
// Preserve the existing ledger's stable order and break native ties by chain order.
function newestFirst(a, b) {
  const left = a.events.at(-1), right = b.events.at(-1);
  const time = b.closedAt - a.closedAt || (right.subMs ?? '').localeCompare(left.subMs ?? '');
  if (time || !a.native || !b.native) return time || Number(!!a.native) - Number(!!b.native);
  if (a.venue !== b.venue) return a.venue.localeCompare(b.venue);
  if (a.venue === 'phoenix') return comparePhoenixEvents(right, left);
  if (a.venue === 'gmtrade') return gmtradeDisplayOrder(right, left);
  return 0;
}

export function reviewPositions(file) {
  const ledger = reconstructPositions(file);
  // The native records are closed snapshots. Never feed USD deltas or
  // GMTrade settlement estimates through the linear base-quantity ledger.
  if (file.nativePositions?.length) {
    ledger.closed.push(...file.nativePositions);
    ledger.closed.sort(newestFirst);
  }
  return ledger;
}

export function reviewAccountName(p) {
  const label = p.account + (p.subaccount ? ' / ' + p.subaccount : '');
  if (p.native) return tr('取引所履歴 · ', 'Exchange history · ') + label;
  return ['phoenix', 'jupiter', 'gmtrade'].includes(p.venue) && p.account !== 'demo' ? 'JSON · ' + label : label;
}

// Keep the example ledger identical in the chart preview and the full journal.
// Demo mode must never need access to the user's imported history.
export function reviewHistory({ demo, venue, spot, perp, sourceSymbol = 'SOL' }) {
  return demo
    ? parseHistory(demoHistory(spot.at(-1)?.time ?? Date.now(), venue || 'bulk', perp, sourceSymbol))
    : storedHistory();
}
