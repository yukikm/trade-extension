import { accountGeneration, allPlans, database, erasureKey } from './storage.js';
import { historyKey, loadStoredHistory, localHistoryChanges } from './review-history.js';
import { deleteHistoryPages, rpcOwnerTag } from './history-pages.js';
import { marketKey, writeReviewHistory } from './click-history.js';
import { tr } from './i18n.js';

export { accountGeneration } from './storage.js';
const changed = () => Error(tr('削除対象が変わりました。対象を再確認してください。',
  'The deletion scope changed. Review the affected data again.'));

async function revisionDigest(parts) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(parts)));
  return Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('');
}

// Apply the same ownership rules to saved records and to copies already on screen.
export function planAfterAccountErasure(plan, scope, ownership) {
  if (plan.venue !== scope.venue || plan.mode === 'demo' || plan.dataMode === 'demo') return plan;
  if (plan.account === scope.account) return null;
  const references = [plan.receiptAccount, plan.referenceAccount, plan.dailyAccount].filter(Boolean);
  // While a tab waits for the journal transaction it can redact source data
  // immediately. A verified order in a different account can still own the plan.
  if (!plan.account && ownership && !ownership.otherOrders.has(plan.id) &&
      (ownership.orders.has(plan.id) || (!references.length && ownership.claims.has(plan.id)))) return null;
  if (!references.includes(scope.account)) return plan;
  // A receipt source describes earlier orders. Erasing it alone must leave the
  // manual plan available to match the actual order placed on another account.
  if (!plan.account && !plan.receiptAccount && ownership && !ownership.otherOrders.has(plan.id) &&
      references.every(account => account === scope.account)) return null;
  const kept = { ...plan };
  if (plan.receiptAccount === scope.account) {
    delete kept.receiptAccount;
    delete kept.execution;
  }
  if (plan.referenceAccount === scope.account) {
    delete kept.referenceAccount;
    delete kept.similarSnapshot;
    delete kept.referenceGeneration;
    kept.similarEvidenceState = 'erased';
  }
  if (plan.dailyAccount === scope.account) {
    delete kept.dailyAccount;
    delete kept.dailyGeneration;
    delete kept.dailyProjection;
    delete kept.dailyPnl;
  }
  return kept;
}

function selectPlans(plans, scope, ownership) {
  const owned = [], legacy = [], redact = [];
  for (const plan of plans) {
    if (plan.venue !== scope.venue || plan.mode === 'demo' || plan.dataMode === 'demo') continue;
    const kept = planAfterAccountErasure(plan, scope, ownership);
    if (!kept) owned.push(plan);
    else if (kept !== plan) redact.push(kept);
    else if (!plan.account && ((plan.execution?.basis === 'order-receipts' && !plan.receiptAccount) ||
        (plan.similarSnapshot && !plan.referenceAccount) ||
        (plan.dailyProjection?.source === 'bulk' && !plan.dailyAccount))) legacy.push(plan);
  }
  return { owned, legacy, redact };
}

function affected(file, { venue, account }) {
  const matches = row => row.venue === venue && row.account === account;
  const books = venue === 'bulk' ? file.bulkOrders.filter(book => book.account === account) : [];
  const events = file.events.filter(matches), native = file.nativePositions.filter(matches);
  const links = file.orderLinks.filter(matches), points = file.syncPoints.filter(matches);
  const orders = new Set([...links, ...books.flatMap(book => book.links ?? [])].map(link => link.planId));
  const otherOrders = new Set([
    ...file.orderLinks.filter(link => link.venue === venue && link.account !== account),
    ...(venue === 'bulk' ? file.bulkOrders.filter(book => book.account !== account).flatMap(book => book.links ?? []) : []),
  ].map(link => link.planId));
  const claims = new Set(events.map(event => event.planId).filter(Boolean));
  const gaps = (file.bulkGaps ?? []).filter(matches);
  return { gaps, events, native, links, points, books, ownership:{ orders, otherOrders, claims }, matches };
}

async function staged(scope, positions, rpcOwner) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('scans'), scans = tx.objectStore('scans');
    const query = IDBKeyRange.bound(['live', scope.venue], ['live', scope.venue, []]);
    const req = scans.openCursor(query), items = [];
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      const [, , address, , source] = cursor.key;
      if (source === 'rpc-position' ? positions.has(address) || cursor.value.ownerTags?.includes(rpcOwner) : address === scope.account)
        items.push({ key: cursor.key, id: cursor.value.id, pages: cursor.value.pages });
      cursor.continue();
    };
    tx.oncomplete = () => resolve(items);
    tx.onabort = () => reject(tx.error);
  });
}

function derivedRange({ venue, account }) {
  return IDBKeyRange.bound(['scope', [venue, account]], ['scope', [venue, account, [[]]]]);
}

async function archivedData(scope) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['journalVersions', 'journalDerived']);
    const versions = tx.objectStore('journalVersions').index('account');
    const req = versions.openCursor(IDBKeyRange.only(['live', scope.venue, scope.account]));
    const indexes = tx.objectStore('journalDerived').count(derivedRange(scope));
    const subaccounts = new Set(), markets = new Set(), archivedMarketIds = new Set(), resolvedIds = new Set();
    let count = 0;
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) return;
      count++;
      const rowKey = cursor.primaryKey[0], subaccount = rowKey[3];
      // Click projections use each position's displayed symbol. A GMTrade
      // market key can be a pool address; the parent version still has its symbol.
      if ((rowKey[6] === 'events' || rowKey[6] === 'nativePositions') && rowKey.length === 8) {
        const marketId = JSON.stringify(rowKey[4]);
        archivedMarketIds.add(marketId);
        const key = marketKey(scope.venue,cursor.value.value?.symbol ?? rowKey[4]);
        if (key) { markets.add(key); resolvedIds.add(marketId); }
      }
      if (!Array.isArray(subaccount)) subaccounts.add(String(subaccount));
      cursor.continue();
    };
    tx.oncomplete = () => resolve({ versions: count, indexes: indexes.result, subaccounts: [...subaccounts],
      markets:archivedMarketIds.size === resolvedIds.size ? [...markets] : null });
    tx.onabort = () => reject(tx.error);
  });
}

async function inspect(scope) {
  const [file, plans, generation] = await Promise.all([loadStoredHistory(), allPlans(), accountGeneration(scope)]);
  const data = affected(file, scope);
  const { owned, legacy, redact } = selectPlans(plans, scope, data.ownership);
  const positions = new Set(data.native.map(p => p.position).filter(Boolean));
  const rpcOwner = scope.venue === 'gmtrade' ? await rpcOwnerTag(scope.account) : null;
  const [scans, archived] = await Promise.all([staged(scope, positions, rpcOwner), archivedData(scope)]);
  const counts = {
    history: data.events.length + data.gaps.reduce((n,g) => n + Math.max(1,g.fragments.length), 0) + data.native.reduce((n, p) => n + p.events.length, 0) +
      data.books.reduce((n, b) => n + b.orders.length, 0),
    plans: owned.length + redact.length, links: data.links.length + data.books.reduce((n, b) => n + (b.links?.length ?? 0), 0),
    indexes: archived.indexes, versions: archived.versions,
    scans: scans.length,
  };
  const markets = archived.markets && [...new Set([...archived.markets,
    ...[...data.events, ...data.native, ...data.gaps].map(row => marketKey(scope.venue, row.symbol)).filter(Boolean)])];
  const subaccounts = [...new Set([...archived.subaccounts, ...[...data.events, ...data.native, ...data.gaps, ...data.links, ...owned, ...data.points]
    .map(row => row.subaccount).filter(value => value != null).map(String)])].sort();
  const ids = records => records.map(p => p.id).sort();
  const revision = await revisionDigest([file.revision, generation, counts, ids(owned), ids(legacy), ids(redact), scans]);
  const legacyPlans = legacy.map(({ id, time, symbol }) => ({ id, time, symbol }));
  return { file, data, positions, rpcOwner, owned: ids(owned), legacy: ids(legacy), redact:ids(redact), preview: { markets, subaccounts, counts, legacyPlans, revision } };
}

export async function previewAccountErasure(scope) {
  return (await inspect(scope)).preview;
}

export async function eraseAccountData(scope, { revision, legacyPlanIds = [], token }) {
  if (typeof token !== 'string' || !token || !Array.isArray(legacyPlanIds)) throw changed();
  return navigator.locks.request(historyKey, async () => {
    const key = await erasureKey(scope);
    if (await accountGeneration(scope) === token) return { revision: (await loadStoredHistory()).revision };
    const { file, data, owned, legacy, redact, positions, rpcOwner, preview } = await inspect(scope);
    if (preview.revision !== revision || legacyPlanIds.some(id => !legacy.includes(id))) throw changed();
    const dropPlans = new Set([...owned, ...legacyPlanIds]);
    const next = {
      ...file, revision: 'erased/' + crypto.randomUUID(),
      events: file.events.filter(e => !data.matches(e)),
      nativePositions: file.nativePositions.filter(p => !data.matches(p)),
      orderLinks: file.orderLinks.filter(link => !data.matches(link) && !dropPlans.has(link.planId)),
      syncPoints: file.syncPoints.filter(point => !data.matches(point)),
      bulkGaps: (file.bulkGaps ?? []).filter(g => !data.matches(g)),
      bulkOrders: file.bulkOrders.filter(book => !data.books.includes(book)),
    };
    const remove = (tx, accountRevisions, ledgerGroups) => {
      const versions = tx.objectStore('journalVersions').index('account');
      const reqVersions = versions.openCursor(IDBKeyRange.only(['live', scope.venue, scope.account]));
      reqVersions.onsuccess = () => {
        const cursor = reqVersions.result;
        if (!cursor) return;
        cursor.delete();
        cursor.continue();
      };
      tx.objectStore('journalDerived').delete(derivedRange(scope));
      for (const [id, owner] of Object.entries(ledgerGroups)) {
        if (owner.venue === scope.venue && owner.account === scope.account) delete ledgerGroups[id];
      }
      delete accountRevisions[JSON.stringify([scope.venue, scope.account])];
      const store = tx.objectStore('plans'), req = store.getAll();
      req.onsuccess = () => {
        const actual = selectPlans(req.result, scope, data.ownership);
        if ([['owned', owned], ['legacy', legacy], ['redact', redact]].some(([kind, ids]) =>
          JSON.stringify(actual[kind].map(p => p.id).sort()) !== JSON.stringify(ids))) {
          tx.abort();
          return;
        }
        for (const id of dropPlans) store.delete(id);
        for (const plan of actual.redact) store.put(plan);
      };
      deleteHistoryPages(tx, { ...scope, positions, rpcOwner });
      tx.objectStore('journalMeta').put(token, key);
    };
    const saved = await writeReviewHistory(next, undefined, undefined, file, { erase: { scope, remove } });
    localHistoryChanges.dispatchEvent(new CustomEvent('change', { detail: { history: saved, fromJournal: true } }));
    return { revision: saved.revision };
  });
}
