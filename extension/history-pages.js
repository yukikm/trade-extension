import { tr } from './i18n.js';

// This journal contains unverified pages until the adapter reconciles the complete
// history. Only the existing import pipeline can publish them to Trade review.
let connection;
async function database() {
  if (!connection) connection = new Promise((resolve, reject) => {
    const req = indexedDB.open('perp-atlas-history-pages', 1);
    req.onupgradeneeded = () => {
      for (const store of ['scans', 'streams', 'pages']) req.result.createObjectStore(store);
    };
    req.onerror = () => { connection = undefined; reject(req.error); };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => { db.close(); connection = undefined; };
      resolve(db);
    };
  });
  return connection;
}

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

export function describeScan(info) {
  if (!info?.pages) return '';
  const period = [info.oldest, info.newest].filter(t => t != null).map(t => new Date(t).toISOString()).join(' – ');
  const { name, next } = info.last;
  const cursor = next == null ? tr('取得元の末尾', 'source exhausted')
    : tr('次の取得位置 ', 'next cursor ') + next;
  const gaps = info.pending ? tr(` 未取得範囲のある系列 ${info.pending}件。`, ` Streams with unrequested pages: ${info.pending}. `) : ' ';
  const updated = new Date(info.updatedAt).toISOString();
  return tr(`最終成功ページ ${info.pages}（${info.count}明細） ${updated}。観測範囲 ${period || '不明'}。`,
    `Last successful page ${info.pages} (${info.count} records) at ${updated}. Observed range ${period || 'unknown'}. `) +
    (info.complete ? tr('取込済み。', 'Imported. ') : tr('照合未完了。', 'Reconciliation is incomplete. ')) +
    (info.missing ? tr('欠損または範囲不明の取得ページ ' + info.missing + '件。', 'Pages with gaps or unknown coverage: ' + info.missing + '. ') : '') + gaps + name + ' · ' + cursor;
}

export async function openHistoryScan(scope, { resume = false, signal, onProgress, baseline = null, kind = 'full' } = {}) {
  signal?.throwIfAborted();
  const state = await transaction(stores, 'readwrite', (tx, done, abort) => {
    const scans = tx.objectStore('scans'), req = scans.get(scope);
    req.onsuccess = () => {
      if (resume) {
        if (!req.result || req.result.complete || req.result.baseline !== baseline) return abort(conflict());
        done(req.result);
      } else {
        for (const name of ['streams', 'pages']) tx.objectStore(name).delete(range(scope));
        const state = { id: crypto.randomUUID(), started: Date.now(), pages: 0, count: 0, baseline, kind };
        scans.put(state, scope);
        done(state);
      }
    };
  });
  return {
    started: state.started, kind: state.kind, resumed: resume,
    async assertCurrent() {
      signal?.throwIfAborted();
      const info = await scanProgress(scope);
      if (info?.id !== state.id || info.complete) throw conflict();
    },
    async advanceBaseline(previous, next) {
      await transaction(['scans'], 'readwrite', (tx, done, abort) => {
        const scans = tx.objectStore('scans'), req = scans.get(scope);
        req.onsuccess = () => {
          const info = req.result;
          if (info?.id !== state.id || info.complete || info.baseline !== previous) return abort(conflict());
          scans.put({ ...info, baseline: next }, scope);
        };
      });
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
      const { next, count, oldest, newest, missing } = inspect(page);
      if (cached != null) return page;
      const updated = await transaction(stores, 'readwrite', (tx, done, abort) => {
        const scans = tx.objectStore('scans'), streams = tx.objectStore('streams');
        const owner = scans.get(scope);
        owner.onsuccess = () => {
          const current = owner.result;
          if (signal?.aborted || current?.id !== state.id || current.complete) return abort(conflict());
          const req = streams.get([scope, stream]);
          req.onsuccess = () => {
            if ((req.result ? req.result.next : '') !== mark || (next != null && String(next) === mark))
              return abort(conflict());
            const updatedAt = Date.now();
            const end = next == null ? null : String(next);
            const pending = (current.pending ?? 0) + Number(end != null) - Number(req.result?.next != null);
            const info = { ...current, pages: current.pages + 1, count: current.count + count, updatedAt,
              pending, missing: (current.missing ?? 0) + Number(Boolean(missing)), last: { name: stream, next: end } };
            if (oldest != null) info.oldest = Math.min(current.oldest ?? oldest, oldest);
            if (newest != null) info.newest = Math.max(current.newest ?? newest, newest);
            streams.put({ next: end, updatedAt }, [scope, stream]);
            tx.objectStore('pages').add(page, key);
            scans.put(info, scope);
            done(info);
          };
        };
      });
      onProgress?.(updated);
      return page;
    },
    async finish() {
      const info = await transaction(stores, 'readwrite', (tx, done, abort) => {
        const scans = tx.objectStore('scans'), req = scans.get(scope);
        req.onsuccess = () => {
          if (req.result?.id !== state.id) return abort(conflict());
          for (const name of ['streams', 'pages']) tx.objectStore(name).delete(range(scope));
          const info = { ...req.result, complete: true };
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
