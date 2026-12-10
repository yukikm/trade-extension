import { database } from './storage.js';
import { tr } from './i18n.js';

// Keys are the same scoped IDs used by the current journal. Native fills use
// the venue's position lifecycle plus event ID; a reused PDA is not a new fill ID.
export function isEconomicRow(key) {
  return key[6] === 'events' || key[6] === 'nativePositions' ||
    (key[6] === 'bulkOrders' && key[8] === 'orders');
}

function archive(store, key, row, version, previousVersion, observedAt, revision, action, lookup) {
  const { value, ordinal } = row;
  const occurredAt = value?.time ?? value?.openedAt ?? value?.placedAt ?? null;
  store.add({ mode: key[0], venue: key[1], account: key[2], subaccount: key[3],
    market: key[4], source: key[5], kind: key[8] ?? key[6], sourceId: key[9] ?? key[7],
    parentId: key.length > 8 ? key[7] : null, version, previousVersion, observedAt, occurredAt,
    revision, action, ordinal, ...(row.scopeOrdinal != null && version > 0 && { scopeOrdinal: row.scopeOrdinal }), lookup: lookup ?? null, value: action === 'cancel' ? null : value }, [key, version]);
}

export function recordRevision(store, key, old, fresh, version, observedAt, revision, lookup) {
  const order = key[6] === 'bulkOrders' && key[8] === 'orders';
  const move = old && fresh && JSON.stringify(old.value) === JSON.stringify(fresh.value);
  const cancelled = order && fresh?.value.status?.startsWith('cancelled') && old?.value.status !== fresh.value.status;
  const action = !fresh ? (order ? 'removed' : 'cancel') : move ? 'reorder' :
    cancelled ? 'order_cancel' : old ? 'correct' : 'add';
  const save = previous => archive(store, key, fresh ?? old, version, previous, observedAt,
    revision, previous != null && action === 'add' ? 'reinstate' : action, lookup);
  if (old || version === 1) save(old?.ledgerVersion ?? null);
  else {
    const prior = store.openKeyCursor(IDBKeyRange.bound([key, 0], [key, version - 1]), 'prev');
    prior.onsuccess = () => save(prior.result?.key[1] ?? null);
  }
}

export function seedLegacyVersion(store, key, row, revision) {
  // Version 0 means already present when auditing was introduced; the
  // receipt time was never recorded by the previous schema.
  archive(store, key, row, 0, null, null, revision, 'baseline');
  return { ...row, ledgerVersion: 0 };
}

export function archivedGroup(key) {
  const [,venue,account,subaccount,,source,kind] = key;
  const native = kind === 'nativePositions';
  const scope = { venue, account, subaccount: Array.isArray(subaccount) ? null : subaccount,
    ...(native ? { native: true } : source === 'file' ? { importSource: 'file' } : {}) };
  const id = JSON.stringify([venue, account, scope.subaccount, ...(native ? ['native'] : source === 'file' ? ['file'] : [])]);
  return { id, scope };
}

// Each scoped top-level list and each parent's children have their own order.
export function nextScopeOrdinal(counts, key) {
  const lane = JSON.stringify([archivedGroup(key).id, key[6], ...key.slice(7, -1)]);
  const index = counts.get(lane) ?? 0;
  counts.set(lane, index + 1);
  return index;
}

function accountGroup(record) {
  const native = record.kind === 'nativePositions' || record.parentId !== null && record.kind === 'events';
  return JSON.stringify([record.venue, record.account, Array.isArray(record.subaccount) ? null : record.subaccount,
    ...(native ? ['native'] : []), ...(!native && record.source === 'file' ? ['file'] : [])]);
}

export function purgeRevisions(store, group) {
  const [venue, account] = JSON.parse(group);
  const req = store.index('account').openCursor(IDBKeyRange.only(['live', venue, account]));
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    if (accountGroup(cursor.value) === group) cursor.delete();
    cursor.continue();
  };
}

export async function journalRevisions({ venue, account, group, atVersion = Number.MAX_SAFE_INTEGER, current = false, limit = Infinity, sourceId }) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('journalVersions');
    const rows = [], latest = new Map();
    let scoped = false;
    const range = IDBKeyRange.bound(['live', venue, account, 0], ['live', venue, account, atVersion]);
    const req = tx.objectStore('journalVersions').index('accountVersion').openCursor(range, current ? 'next' : 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const row = cursor.value;
      const id = Array.isArray(row.sourceId) ? row.sourceId[1] : row.sourceId;
      if (!group || accountGroup(row) === group) {
        if (current) {
          // Older archives used whole-file indexes. Translate the last legacy
          // snapshot once before applying the first scope-relative revision.
          if (!scoped && row.scopeOrdinal != null) {
            scoped = true;
            const counts = new Map();
            for (const [key, prior] of [...latest].sort((a, b) => a[1].ordinal - b[1].ordinal))
              prior.scopeOrdinal = nextScopeOrdinal(counts, JSON.parse(key));
          }
          const key = JSON.stringify(cursor.primaryKey[0]);
          if (row.action === 'cancel' || row.action === 'removed') latest.delete(key);
          else latest.set(key, row);
        } else if (!sourceId || id === sourceId) rows.push(row);
      }
      if (current || rows.length < limit) cursor.continue();
    };
    tx.oncomplete = () => resolve(current ? [...latest.values()]
      .filter(row => !sourceId || (Array.isArray(row.sourceId) ? row.sourceId[1] : row.sourceId) === sourceId)
      .sort((a, b) => (a.scopeOrdinal ?? a.ordinal) - (b.scopeOrdinal ?? b.ordinal))
      : rows.sort((a, b) => b.version - a.version));
    tx.onabort = () => reject(tx.error);
  });
}

export async function verifyPastWithdrawals(events, atVersion) {
  if (!events.length) return;
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('journalVersions'), store = tx.objectStore('journalVersions');
    let unknown = 0;
    for (const e of events) {
      const id = [e.type, e.id, ...(e.idScope != null ? [e.idScope] : [])];
      const key = ['live', e.venue, e.account, e.subaccount ?? [], e.symbol, 'file', 'events', id];
      const req = store.openCursor(IDBKeyRange.bound([key, 0], [key, atVersion]), 'prev');
      req.onsuccess = () => { if (req.result?.value.action !== 'cancel') unknown++; };
    }
    tx.oncomplete = () => unknown ? reject(Error(tr(
      `取下げ対象の元明細とIDの有効範囲を照合できません（${unknown}件）。履歴を維持しました。`,
      `Could not match ${unknown} withdrawal(s) to an event in the stated ID scope. Saved history is unchanged.`))) : resolve();
    tx.onabort = () => reject(tx.error);
  });
}

export function assertCorrectionOrder(previous, incoming) {
  const buckets = rows => {
    const map = new Map();
    for (const row of rows) {
      const key = JSON.stringify([row.venue, row.account, row.subaccount, row.symbol, row.importSource, row.time, row.subMs]);
      if (!map.has(key)) map.set(key, []);
      map.get(key).push(row);
    }
    return map;
  };
  const saved = buckets(previous);
  const id = row => JSON.stringify([row.type, row.idScope, row.id]);
  for (const [key, next] of buckets(incoming)) {
    const before = saved.get(key);
    if (next.length < 2) continue;
    const ids = next.map(id), old = (before ?? []).map(id), present = new Set(ids);
    const retained = old.filter(value => present.has(value));
    if (ids.length === retained.length && ids.every((value, i) => value === retained[i])) continue;
    if (next.every(row => row.sourceOrder != null) && new Set(next.map(row => row.sourceOrder)).size === next.length) continue;
    throw Error(tr('同時刻明細の執行順を確認できません。同時刻の全明細に一意な sourceOrder を指定してください。',
      'Cannot verify simultaneous records in this import. Supply a unique sourceOrder for each record at that time.'));
  }
}
