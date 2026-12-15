import { database } from './storage.js';
import { reviewPositions } from './review-history.js';
import { cashPostings, cashDays } from './cash-postings.js';
import { orderIndex, retainOrderLinks } from './plan-link.js';
import { withNativeReferences } from './native-plan-link.js';
import { keyedClickHistory, marketKey } from './click-history.js';
import { gmtradeSymbol } from './gmtrade-pools.js';

export const scopeKey = r => [r.venue, r.account, r.subaccount ?? [], r.symbol,
  r.native ? r.market ?? r.symbol : r.symbol, r.native ? 'native' : r.importSource === 'file' ? 'file' : 'ledger'];
const accountKey = key => JSON.stringify([...key.slice(0, 3), key.at(-1)]);

function scopes(file) {
  const groups = new Map();
  for (const row of [...(file?.events ?? []), ...(file?.nativePositions ?? [])]) {
    const key = scopeKey(row), id = JSON.stringify(key);
    if (!groups.has(id)) groups.set(id, { key, events: [], nativePositions: [], orderLinks: [] });
    groups.get(id)[row.native ? 'nativePositions' : 'events'].push(row);
  }
  // Account receipts post in their own source market once. Other markets in
  // the same import can depend on them for position attribution, not day cash.
  const shared = new Map();
  for (const g of groups.values()) {
    const payments = g.events.filter(e => e.allocation === 'account');
    if (payments.length) {
      const k = accountKey(g.key);
      if (!shared.has(k)) shared.set(k, []);
      shared.get(k).push(...payments);
    }
  }
  for (const g of groups.values())
    g.otherPayments = (shared.get(accountKey(g.key)) ?? []).filter(e => e.symbol !== g.key[3]);
  for (const link of file?.orderLinks ?? []) {
    // Old native links need not include a GMTrade pool ID. The position
    // lifecycle ID already contains the owner's address and market identity.
    const group = link.native
      ? [...groups.values()].find(g => g.nativePositions.some(p => p.id === link.positionId))
      : groups.get(JSON.stringify(scopeKey(link)));
    group?.orderLinks.push(link);
  }
  return groups;
}

function materialize(group) {
  const records = new Map();
  if (!group) return records;
  const add = (type, id, value) => {
    const key = ['scope', group.key, type, id];
    records.set(JSON.stringify(key), { key, value });
  };
  const positions = reviewPositions({ ...group, events: [...group.events, ...group.otherPayments] });
  const all = [...positions.closed, ...positions.open];
  const receipts = cashPostings(all, group.events.filter(e => e.allocation === 'account'));
  add('meta', '', { complete: true });
  for (const p of all) add('position', p.id, p);
  for (const row of receipts) {
    const id = [row.sourceType ?? '', row.idScope ?? '', row.sourceId, row.field, row.part ?? '', row.positionId ?? ''];
    add('posting', id, { ...row, symbol: group.key[3] });
  }
  for (const day of cashDays(receipts)) add('day', day.day, day);
  const orders = orderIndex(withNativeReferences(positions));
  for (const link of retainOrderLinks(group.orderLinks, orders))
    add('link', [link.planId, link.orderId ?? link.nativeEntryId], link);
  return records;
}

export async function prepareDerived(previous, file, { rebuild = false } = {}) {
  const before = scopes(previous), after = scopes(file);
  const puts = [], removes = [], markets = new Set();
  for (const id of new Set([...before.keys(), ...after.keys()])) {
    const old = before.get(id), next = after.get(id);
    if (!rebuild && JSON.stringify(old) === JSON.stringify(next)) continue;
    const records = materialize(next);
    const prior = rebuild ? new Map() : materialize(old);
    for (const [key, entry] of prior) if (!records.has(key)) removes.push(entry.key);
    for (const [key, entry] of records) {
      if (JSON.stringify(prior.get(key)?.value) !== JSON.stringify(entry.value)) puts.push(entry);
    }
    if (rebuild || JSON.stringify(old?.events) !== JSON.stringify(next?.events) ||
        JSON.stringify(old?.otherPayments) !== JSON.stringify(next?.otherPayments) ||
        JSON.stringify(old?.nativePositions) !== JSON.stringify(next?.nativePositions)) {
      const [venue,,,symbol] = (next ?? old).key;
      markets.add(marketKey(venue, symbol));
    }
  }
  for (const market of markets) {
    if (!market) continue;
    const selected = [...after.values()].filter(({ key: [venue,,,symbol] }) => marketKey(venue, symbol) === market);
    const index = await keyedClickHistory({ events: [...new Set(selected.flatMap(g => [...g.events, ...g.otherPayments]))],
      nativePositions: selected.flatMap(g => g.nativePositions) });
    const key = ['click', market];
    if (index.has(market)) puts.push({ key, value: index.get(market) });
    else removes.push(key);
  }
  return { rebuild, puts, removes };
}

export function publishDerived(tx, { rebuild, puts, removes }, revision) {
  const store = tx.objectStore('journalDerived');
  if (rebuild) store.clear();
  for (const key of removes) store.delete(key);
  for (const { key, value } of puts) store.put(value, key);
  tx.objectStore('journalMeta').put(revision ?? null, 'derivedRevision');
}

export async function initializeDerived(file) {
  const patch = await prepareDerived(null, file, { rebuild: true });
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['journalMeta', 'journalDerived'], 'readwrite');
    const meta = tx.objectStore('journalMeta'), current = meta.get('revision');
    const published = meta.get('derivedRevision');
    published.onsuccess = () => {
      if (current.result === file.revision && published.result !== current.result)
        publishDerived(tx, patch, file.revision);
    };
    tx.oncomplete = resolve;
    tx.onabort = () => reject(tx.error);
  });
}

async function verifiedRead(lookup, requiredRevision) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['journalDerived', 'journalMeta']);
    const meta = tx.objectStore('journalMeta'), store = tx.objectStore('journalDerived');
    const revision = meta.get('revision'), published = meta.get('derivedRevision');
    const result = lookup(store);
    tx.oncomplete = () => {
      if (revision.result === undefined || published.result !== revision.result ||
        (requiredRevision !== undefined && requiredRevision !== revision.result)) return resolve(null);
      try { resolve(result(revision.result)); } catch (error) { reject(error); }
    };
    tx.onabort = () => reject(tx.error);
  });
}

export function readClickProjection(market) {
  return verifiedRead(store => {
    const request = store.get(['click', market]);
    return () => request.result ?? null;
  });
}

// Market projections deliberately omit account identifiers. Check the scope
// keys in the same transaction before reading any of those projections.
export function readVenueClickProjection(venue) {
  const range = IDBKeyRange.bound(['scope', [venue]], ['scope', [venue, []]]);
  return verifiedRead(store => {
    const scopes = store.openKeyCursor(range);
    const markets = new Map(), projections = [];
    let account, multiple = false;
    scopes.onsuccess = () => {
      const cursor = scopes.result;
      if (!cursor) {
        for (const [symbol, keys] of markets) {
          const market = marketKey(venue, keys[0][3]);
          if (keys.length === 1 && market) {
            projections.push({ symbol, request:store.get(['click', market]) });
            continue;
          }
          // Case-sensitive tickers can supply counts without a click target.
          // Only distinct verified GMTrade pools may share a reference asset.
          if (keys.length > 1 && !(venue === 'gmtrade' && keys.every(key =>
            key[5] === 'native' && key[3] === symbol && gmtradeSymbol(key[4]) === symbol))) continue;
          for (const key of keys) {
            const prefix = ['scope', key, 'position'];
            const request = store.getAll(IDBKeyRange.bound(prefix, [...prefix, []]));
            projections.push({ symbol, request, positions:true });
          }
        }
        return;
      }
      const [, key] = cursor.key;
      if (key[1] !== 'demo') {
        const scope = accountKey(key);
        if (account && account !== scope) {
          multiple = true;
          return;
        }
        account = scope;
        const symbol = globalThis.PerpAtlasHistoryMarket.spotReferenceAsset({venue, symbol:key[3]});
        if (symbol) {
          if (!markets.has(symbol)) markets.set(symbol, []);
          markets.get(symbol).push(key);
        }
      }
      // Record types are strings. Jump over every posting, day and position
      // for this scope without loading any journal values.
      cursor.continue(['scope', key, []]);
    };
    return () => {
      if (multiple) return { multiple:true };
      const rows = [];
      for (const {symbol, request, positions} of projections) {
        for (const row of request.result ?? []) {
          if (row.closedAt == null) continue;
          rows.push(positions ? {
            symbol, market:row.market, side:row.side, openedAt:row.openedAt, closedAt:row.closedAt,
            closedAfterMs:row.closedAfterMs, net:row.netExact,
            ...(venue === 'gmtrade' && row.native && { tradeNet:row.tradeNetExact ?? null }),
          } : { ...row, symbol });
        }
      }
      rows.sort((a, b) => b.closedAt - a.closedAt || Number(!!b.closedAfterMs) - Number(!!a.closedAfterMs));
      return { rows };
    };
  });
}

export function readDerivedRows({ venue, account, subaccount = null, symbol, revision }) {
  const prefix = [venue, account, subaccount ?? [], ...(symbol ? [symbol] : [])];
  const range = IDBKeyRange.bound(['scope', prefix], ['scope', [...prefix, []]]);
  return verifiedRead(store => {
    const keys = store.getAllKeys(range), values = store.getAll(range);
    return revision => {
      const scopes = new Map();
      for (const [i, [, key, type]] of keys.result.entries()) {
        const id = JSON.stringify(key), value = values.result[i];
        if (!scopes.has(id)) scopes.set(id, { key, positions: { closed: [], open: [] }, days: [], postings: [], orderLinks: [], complete: false });
        const group = scopes.get(id);
        if (type === 'meta') group.complete = value.complete;
        if (type === 'position') group.positions[value.closedAt == null ? 'open' : 'closed'].push(value);
        if (type === 'day') group.days.push(value);
        if (type === 'posting') group.postings.push(value);
        if (type === 'link') group.orderLinks.push(value);
      }
      return { revision, scopes: [...scopes.values()] };
    };
  }, revision);
}
