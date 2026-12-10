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
    revision, action, ordinal, lookup: lookup ?? null, value: action === 'cancel' ? null : value }, [key, version]);
}

export function recordRevision(store, key, old, fresh, version, observedAt, revision, lookup) {
  const action = !fresh ? 'cancel' : old ? 'correct' : 'add';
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
    const range = IDBKeyRange.bound(['live', venue, account, 0], ['live', venue, account, atVersion]);
    const req = tx.objectStore('journalVersions').index('accountVersion').openCursor(range, current ? 'next' : 'prev');
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const row = cursor.value;
      const id = Array.isArray(row.sourceId) ? row.sourceId[1] : row.sourceId;
      if ((!sourceId || id === sourceId) && (!group || accountGroup(row) === group)) {
        if (current) latest.set(JSON.stringify(cursor.primaryKey[0]), row);
        else rows.push(row);
      }
      if (current || rows.length < limit) cursor.continue();
    };
    tx.oncomplete = () => resolve(current ? [...latest.values()].filter(row => row.action !== 'cancel').sort((a, b) => a.ordinal - b.ordinal)
      : rows.sort((a, b) => b.version - a.version));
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
    if (!before?.length || next.length < 2) continue;
    const ids = next.map(id), old = before.map(id), present = new Set(ids);
    const retained = old.filter(value => present.has(value));
    if (ids.length === retained.length && ids.every((value, i) => value === retained[i])) continue;
    if (next.every(row => row.sourceOrder != null) && new Set(next.map(row => row.sourceOrder)).size === next.length) continue;
    throw Error(tr('訂正後の同時刻明細の順序を確認できません。同時刻の全明細に一意な sourceOrder を指定してください。',
      'Cannot verify simultaneous records after revision. Supply a unique sourceOrder for each record at that time.'));
  }
}
