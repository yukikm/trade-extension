import { demoHistory, parseHistory, reconstructPositions } from './review.js';
import { checkedNativePositions, recheckHistoricalFunding } from './native-history.js';
import { gmtradeDisplayOrder } from './gmtrade-order.js';
import { comparePhoenixEvents } from './phoenix-overlap.js';
import { readJournal, saveJournal } from './journal-db.js';
import { tr } from './i18n.js';

export const historyKey = 'perp-review.history.v1';
export const historyRevisionKey = 'perp-review.revision.v2';
export const localHistoryChanges = new EventTarget();
export const journalBaseline = (file, venue, account) => file?.accountRevisions?.[JSON.stringify([venue, account])] ?? null;

function decodeHistory(data, eventSource = data) {
  return {
    ...parseHistory(eventSource, { allowSettlements: true, stored: true }),
    nativePositions: checkedNativePositions(data.nativePositions),
    revision: data.revision ?? null,
    ledgerVersion: data.ledgerVersion ?? 0,
    ledgerGroups: data.ledgerGroups ?? {},
    derivedRevision: data.derivedRevision,
    accountRevisions: data.accountRevisions ?? {},
    orderLinks: data.orderLinks ?? [],
    bulkOrders: data.bulkOrders ?? [],
    bulkGaps: data.bulkGaps ?? [],
    syncPoints: Array.isArray(data.syncPoints) ? data.syncPoints.filter(p => p?.version === 1) : [],
  };
}

let current;
export function storedHistory() {
  if (!current) throw Error(tr('口座履歴を読み込めませんでした。', 'Could not read account history.'));
  return current;
}

export function useCommittedHistory(file) {
  current = file;
}

export async function loadStoredHistory() {
  let saved = await readJournal();
  if (!saved) {
    const migrate = async () => {
      const existing = await readJournal();
      if (existing) return existing;
      const raw = localStorage.getItem(historyKey);
      const file = raw === null
        ? decodeHistory({ version: 1, startsFlat: true, events: [] })
        // Native summaries and metadata retain their original JS types. Read
        // normalized event amounts from the tokens while the text still exists.
        : decodeHistory(JSON.parse(raw), raw);
      if (raw !== null && file.revision == null) file.revision = crypto.randomUUID();
      file.accountRevisions = await saveJournal(file, { expected: undefined, valid: () => localStorage.getItem(historyKey) === raw });
      if (raw !== null && localStorage.getItem(historyKey) === raw) localStorage.removeItem(historyKey);
      return file;
    };
    saved = await navigator.locks.request('perp-atlas/journal-migration', migrate);
  }
  // A crash can occur after the complete journal transaction commits and
  // before the legacy duplicate is removed. IndexedDB is authoritative then.
  if (localStorage.getItem(historyKey) !== null) localStorage.removeItem(historyKey);
  if (!saved.ledgerGroups || saved.derivedRevision !== saved.revision) {
    await navigator.locks.request('perp-atlas/journal-migration', async () => {
      const prior = await readJournal();
      if (prior.ledgerGroups && prior.derivedRevision === prior.revision) return;
      try { await saveJournal(prior, { expected: prior.revision }); }
      catch (error) {
        const latest = await readJournal();
        if (!latest?.ledgerGroups || latest.derivedRevision !== latest.revision) throw error;
      }
    });
    saved = await readJournal();
  }
  return decodeHistory(saved);
}

// The lock also repairs a revision marker left pending by a tab closing
// immediately before or after the IndexedDB transaction committed.
export async function refreshStoredHistory() {
  return navigator.locks.request(historyKey, async () => {
    const file = await loadStoredHistory();
    useCommittedHistory(file);
    const revision = JSON.stringify(file.revision);
    if (localStorage.getItem(historyRevisionKey) !== revision)
      localStorage.setItem(historyRevisionKey, revision);
    return file;
  });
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
    ledger.closed.push(...file.nativePositions.map(recheckHistoricalFunding));
    ledger.closed.sort(newestFirst);
  }
  return ledger;
}

export function reviewAccountName(p) {
  const label = p.account + (p.subaccount ? ' / ' + p.subaccount : '');
  if (p.importSource === 'file') return 'JSON · ' + label;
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
