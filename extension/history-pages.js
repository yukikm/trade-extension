import {scanGaps,summarizeGaps,reconcilePageGaps} from './history-page-gaps.js';
import { database } from './storage.js';
import { tr } from './i18n.js';

// This journal contains unverified pages until the adapter reconciles the complete
// history. Only the existing import pipeline can publish them to Trade review.
const stores = ['scans', 'streams', 'pages'];
const range = scope => IDBKeyRange.bound([scope], [scope, []]);
const conflict = () => Error(tr('別の取得が先に進みました。保存位置を再読してください。',
  'Another import advanced first. Reload the saved checkpoint.'));
async function transaction(names, mode, run) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(names, mode);
    let value, error;
    const abort = reason => { error = reason; tx.abort(); };
    tx.oncomplete = () => resolve(value);
    tx.onabort = () => reject(error ?? tx.error ?? conflict());
    run(tx, result => { value = result; }, abort);
  });
}

export function scanProgress(scope) {
  return transaction(['scans'], 'readonly', (tx, done) => {
    const req = tx.objectStore('scans').get(scope);
    req.onsuccess = () => done(req.result);
  });
}

// Return only retrievals belonging to the selected journal account. A
// GMTrade position RPC is keyed by position address, not wallet address.
export async function accountScans(account, positions, asset='') {
  const owned=positions.filter(p=>p.account===account.account && p.venue===account.venue);
  const rpc=new Set(owned.filter(p=>p.position).map(p=>p.position));
  const ownerTag=account.venue==='gmtrade'?await rpcOwnerTag(account.account):null;
  const byPosition=new Map(owned.filter(p=>p.nativeId).map(p=>[encodeURIComponent(p.nativeId),p]));
  const pda = /^PDA (\d+) \/ /.exec(account.subaccount ?? '')?.[1];
  return transaction(['scans'], 'readonly', (tx, done) => {
    const rows = [];
    const prefix = ['live', account.venue];
    const request = tx.objectStore('scans').openCursor(IDBKeyRange.bound(prefix, [...prefix, []]));
    request.onsuccess = () => {
      const cursor = request.result;
      if (!cursor) return done(rows);
      const [, , address, index, source] = cursor.key;
      const matches = source === 'rpc-position' ? (cursor.value.ownerTags?.length
          ? cursor.value.ownerTags.includes(ownerTag) : rpc.has(address)) :
        address === account.account && (account.venue !== 'phoenix' || index === pda);
      if (matches) {
        const scan=cursor.value, shared=account.venue==='phoenix';
        const gaps=scanGaps(scan).flatMap(g=>{
          if (!shared) return [g];
          const id=/^positions\/([^/]+)\//.exec(g.stream??'')?.[1];
          const p=id && byPosition.get(id);
          if (p && (p.subaccount!==account.subaccount || (asset && asset!==p.symbol))) return [];
          return [{...g,scope:p?'position':'pda',...(p && {position:p.nativeId,symbol:p.symbol})}];
        });
        rows.push({address,source,...scan,...summarizeGaps(gaps),sharedPda:shared,
          positionScope:source==='rpc-position' && !cursor.value.ownerTags?.length,
          ...(shared && scan.last && {last:{name:'PDA '+index,next:scan.last.next==null?null:'…'}})});
      }
      cursor.continue();
    };
  });
}

// An outstanding position query may not reveal its owner until a later RPC
// response. Keep deletion fences only for the lifetime of that query.
export async function rpcOwnerTag(owner) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(owner));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
}

// A staged response can contain multiple subaccounts in a single upstream page.
// Discard its whole cursor chain when deleting a constituent account's history.
export function deleteHistoryPages(tx, { venue, account, subaccount, positions, rpcOwner }) {
  const scopes = tx.objectStore('scans');
  const cursor = scopes.openCursor(IDBKeyRange.bound(['live', venue], ['live', venue, []]));
  cursor.onsuccess = () => {
    const item = cursor.result;
    if (!item) return;
    const key = item.key;
    const [, , address, index, source] = key;
    const matches = source === 'rpc-position' ? positions.has(address) || item.value.ownerTags?.includes(rpcOwner) :
      address === account && (venue !== 'phoenix' || !subaccount || subaccount.startsWith('PDA ' + index + ' / '));
    if (matches) {
      for (const name of ['pages', 'streams']) tx.objectStore(name).delete(range(key));
      scopes.delete(key);
    } else if (source === 'rpc-position' && rpcOwner && !item.value.complete) {
      const excluded = new Set(item.value.excludedOwnerTags);
      excluded.add(rpcOwner);
      item.update({ ...item.value, excludedOwnerTags: [...excluded] });
    }
    item.continue();
  };
}

// The GMTrade RPC reads by position address. Bind its checkpoint to the
// journal revisions of all owners already seen for that position.
export function baselineForScan(scope, file) {
  const [, venue, address, , source] = scope;
  const revision = owner => file?.accountRevisions?.[JSON.stringify([venue, owner])] ?? null;
  if (source !== 'rpc-position') return revision(address);
  const owners = new Set((file?.nativePositions ?? [])
    .filter(p => p.venue === venue && p.position === address).map(p => p.account));
  return JSON.stringify([...owners].sort().map(owner => [owner, revision(owner)]));
}

export function describeScan(info) {
  const check = info?.reconciliation ?? info?.lastMismatch;
  const mismatch = check ? (info.reconciliation
    ? tr(` 未照合の既存明細 ${check.count}件　`, ` Unconfirmed saved records: ${check.count} · `)
    : tr(` 前回の照合不一致 ${check.count}件　`, ` Last recorded mismatch: ${check.count} · `)) +
    new Date(check.oldest).toISOString() + ' – ' + new Date(check.newest).toISOString() +
    tr(' · 確認日時 ', ' · Checked ') + new Date(check.checkedAt).toISOString() : '';
  if (!info?.pages) return mismatch.trim();
  const period = [info.oldest, info.newest].filter(t => t != null).map(t => new Date(t).toISOString()).join(' – ');
  const { name, next } = info.last;
  const cursor = next == null ? tr('取得元の末尾', 'source exhausted')
    : tr('次の取得位置 ', 'next cursor ') + next;
  const gaps = info.pending ? tr(` 未取得範囲のある系列 ${info.pending}件。`, ` Streams with unrequested pages: ${info.pending}. `) : ' ';
  const updated = new Date(info.updatedAt).toISOString();
  return tr(`最終成功ページ ${info.pages}（${info.count}明細） ${updated}。観測範囲 ${period || '不明'}。`,
    `Last successful page ${info.pages} (${info.count} records) at ${updated}. Observed range ${period || 'unknown'}. `) +
    (info.complete ? tr('取込済み。', 'Imported. ') : tr('照合未完了。', 'Reconciliation is incomplete. ')) +
    (info.missing ? tr('欠損または範囲不明の取得ページ ' + info.missing + '件。', 'Pages with gaps or unknown coverage: ' + info.missing + '. ') : '') + gaps + name + ' · ' + cursor + mismatch;
}

export async function openHistoryScan(scope, { resume = false, after, signal, onProgress, baseline = null, kind = 'full' } = {}) {
  signal?.throwIfAborted();
  const state = await transaction(stores, 'readwrite', (tx, done, abort) => {
    const scans = tx.objectStore('scans'), req = scans.get(scope);
    req.onsuccess = () => {
      if (after !== undefined && (req.result?.id !== after || !req.result.complete)) return abort(conflict());
      if (resume) {
        if (!req.result || req.result.complete || req.result.baseline !== baseline) return abort(conflict());
        done(req.result);
      } else {
        for (const name of ['streams', 'pages']) tx.objectStore(name).delete(range(scope));
        const inherited=scanGaps(req.result).map(g=>({...g,prior:true}));
        const state = { id: crypto.randomUUID(), started: Date.now(), pages: 0, count: 0, baseline, kind,
          ...summarizeGaps(inherited),remainingPrior:inherited,
          ...(req.result?.ownerTags?.length && {ownerTags:req.result.ownerTags}) };
        const lastMismatch = req.result?.reconciliation ?? req.result?.lastMismatch;
        if (lastMismatch) state.lastMismatch = lastMismatch;
        scans.put(state, scope);
        done(state);
      }
    };
  });
  return {
    scope, id: state.id, started: state.started, kind: state.kind, resumed: resume,
    async assertCurrent() {
      signal?.throwIfAborted();
      const info = await scanProgress(scope);
      if (info?.id !== state.id || info.complete) throw conflict();
    },
    async read(stream, cursor, fetchPage, inspect, { recheck = false } = {}) {
      signal?.throwIfAborted();
      const mark = String(cursor ?? ''), key = [scope, stream, mark];
      const cached = await transaction(['scans', 'pages'], 'readonly', (tx, done, abort) => {
        const owner = tx.objectStore('scans').get(scope);
        owner.onsuccess = () => {
          if (owner.result?.id !== state.id || owner.result.complete) return abort(conflict());
          const req = tx.objectStore('pages').get(key);
          req.onsuccess = () => done(req.result);
        };
      });
      // Live order attribution requires a fresh exchange tip even when the
      // journal has the first page. Changed coverage invalidates the order book.
      if (cached != null && recheck && JSON.stringify(cached) !== JSON.stringify(await fetchPage()))
        throw Error(tr('保存ページの取得範囲が変わりました。履歴を取得し直してください。',
          'The exchange history changed. Start a fresh lookup.'));
      const page = cached ?? await fetchPage();
      signal?.throwIfAborted();
      const { next, count, oldest, newest, missing, ownerTags,sourceRange,missingRefs,verifiedRefs } = await inspect(page);
      if (cached != null) return page;
      const updated = await transaction(stores, 'readwrite', (tx, done, abort) => {
        const scans = tx.objectStore('scans'), streams = tx.objectStore('streams');
        const owner = scans.get(scope);
        owner.onsuccess = () => {
          const current = owner.result;
          if (signal?.aborted || current?.id !== state.id || current.complete) return abort(conflict());
          // Deletion can commit while the first owner-bearing page is in flight.
          if (ownerTags?.some(tag => current.excludedOwnerTags?.includes(tag))) {
            for (const name of ['pages', 'streams']) tx.objectStore(name).delete(range(scope));
            scans.delete(scope);
            done(null);
            return;
          }
          const req = streams.get([scope, stream]);
          req.onsuccess = () => {
            if ((req.result ? req.result.next : '') !== mark || (next != null && String(next) === mark))
              return abort(conflict());
            const updatedAt = Date.now();
            const end = next == null ? null : String(next);
            const pending = (current.pending ?? 0) + Number(end != null) - Number(req.result?.next != null);
            const info = { ...current, pages: current.pages + 1, count: current.count + count, updatedAt,
              pending, missing: (current.missing ?? 0) + Number(Boolean(missing)), last: { name: stream, next: end } };
            const prior=scanGaps(current).filter(g=>g.prior);
            const currentGaps=scanGaps(current).filter(g=>!g.prior);
            if (missing) currentGaps.push({stream,...(Number.isSafeInteger(oldest) && oldest<=newest && {from:oldest,to:newest}),
              ...(sourceRange && {remaining:[sourceRange]}),...(missingRefs?.length && {refs:missingRefs})});
            // The retained gaps stay visible while a new scan is in progress.
            // Apply its successful checks only after reconciliation commits.
            info.remainingPrior=reconcilePageGaps(current.remainingPrior??prior,stream,missing?null:sourceRange,verifiedRefs);
            Object.assign(info,summarizeGaps([...prior,...currentGaps]));
            if (ownerTags?.length) info.ownerTags = [...new Set([...(current.ownerTags ?? []), ...ownerTags])];
            if (oldest != null) info.oldest = Math.min(current.oldest ?? oldest, oldest);
            if (newest != null) info.newest = Math.max(current.newest ?? newest, newest);
            streams.put({ next: end, updatedAt }, [scope, stream]);
            tx.objectStore('pages').add(page, key);
            scans.put(info, scope);
            done(info);
          };
        };
      });
      if (!updated) throw conflict();
      onProgress?.(updated);
      return page;
    },
    async discard() {
      await transaction(stores, 'readwrite', tx => {
        const scans = tx.objectStore('scans'), req = scans.get(scope);
        req.onsuccess = () => {
          if (req.result?.id !== state.id) return;
          for (const name of ['streams', 'pages']) tx.objectStore(name).delete(range(scope));
          scans.delete(scope);
        };
      });
    },
    async recordMismatch(details) {
      const info = await transaction(['scans'], 'readwrite', (tx, done) => {
        const scans = tx.objectStore('scans'), req = scans.get(scope);
        req.onsuccess = () => {
          if (signal?.aborted || req.result?.id !== state.id || req.result.complete) return;

          const next = { ...req.result, reconciliation: { ...details, checkedAt: Date.now() } };
          scans.put(next, scope);
          done(next);
        };
      });
      if (info) onProgress?.(info);
    },
    async finish() {
      const info = await transaction(stores, 'readwrite', (tx, done, abort) => {
        const scans = tx.objectStore('scans'), req = scans.get(scope);
        req.onsuccess = () => {
          if (req.result?.id !== state.id) return abort(conflict());
          for (const name of ['streams', 'pages']) tx.objectStore(name).delete(range(scope));
          const info = { ...req.result, complete: true };
          if (info.remainingPrior && !info.pending && !info.reconciliation) {
            Object.assign(info,summarizeGaps([...info.remainingPrior,...scanGaps(info).filter(g=>!g.prior)]));
          }
          delete info.remainingPrior;
          delete info.excludedOwnerTags;
          if (info.reconciliation) info.lastMismatch = info.reconciliation;
          delete info.reconciliation;
          scans.put(info, scope);
          done(info);
        };
      });
      onProgress?.(info);
    },
  };
}

// Time bounds describe only observed records, never coverage of empty intervals.
export function pageBounds(rows, getTime) {
  let oldest, newest;
  for (const row of rows) {
    const t = getTime(row);
    if (!Number.isSafeInteger(t) || t < 0 || t > 8.64e15) continue;
    oldest = Math.min(oldest ?? t, t);
    newest = Math.max(newest ?? t, t);
  }
  return { count: rows.length, oldest, newest };
}

// Some exchange cursors repeat the previous boundary. Only identical rows from
// the immediately preceding page qualify; conflicting or repeated IDs fail.
export function distinctPageRows(rows, identity, previous) {
  const current = new Map(), result = [];
  for (const row of rows) {
    const key = identity(row), value = JSON.stringify(row);
    if (current.has(key) || (previous.has(key) && previous.get(key) !== value))
      throw Error(tr('ページ境界の明細が一致しません。', 'History records conflict at a page boundary.'));
    current.set(key, value);
    if (!previous.has(key)) result.push(row);
  }
  previous.clear();
  for (const [key, value] of current) previous.set(key, value);
  return result;
}
