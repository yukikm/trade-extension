import { tr } from './i18n.js';
// Individual immutable records keep concurrent dashboard tabs from replacing each other's plans.
let connection;
export function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open('perp-atlas', 5);
      req.onupgradeneeded = ({ oldVersion }) => {
        const db = req.result;
        if (oldVersion < 1) db.createObjectStore('plans', { keyPath: 'id' });
        if (oldVersion < 2) {
          db.createObjectStore('journalRows');
          db.createObjectStore('journalMeta');
        }
        if (oldVersion < 3) {
          for (const name of ['scans', 'streams', 'pages']) db.createObjectStore(name);
        }
        if (oldVersion < 4) {
          const versions = db.createObjectStore('journalVersions');
          versions.createIndex('account', ['mode', 'venue', 'account']);
          versions.createIndex('accountVersion', ['mode', 'venue', 'account', 'version']);
          db.createObjectStore('journalDerived');
        }
        // Rebuild the projections, including receipts on pre-upgrade imports.
        if (oldVersion >= 4 && oldVersion < 5) req.transaction.objectStore('journalMeta').delete('derivedRevision');
      };
      req.onsuccess = () => {
        const db = req.result;
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };
        resolve(db);
      };
      req.onerror = () => {
        connection = undefined;
        reject(req.error);
      };
    });
  return connection;
}
async function request(mode, operation) {
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction('plans', mode);
    let failure;
    const req = operation(tx.objectStore('plans'), error => {
      failure = error;
      tx.abort();
    });
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(failure || tx.error || new Error(tr('保存を中断しました', 'Save interrupted')));
  });
}
export const addPlan = (plan) => request('readwrite', (store) => store.add(plan));
export const getPlan = (id) => request('readonly', (store) => store.get(id));
export const removePlan = (id) => request('readwrite', (store) => store.delete(id));
export const allPlans = () => request('readonly', (store) => store.getAll());

// Only the receipt beside a captured snapshot may change. Read and update in
// one transaction so a delayed WebSocket result cannot recreate a deleted plan.
export async function attachBulkReceipt(id, account, validate) {
  let attached = false;
  await request('readwrite', store => {
    const req = store.get(id);
    req.onsuccess = () => {
      const plan = req.result;
      if (!plan || plan.account !== account || plan.bulkReceipt || plan.ignoreBulkReceipt) return;
      const bulkReceipt = validate(plan);
      if (!bulkReceipt) return;
      store.put({ ...plan, bulkReceipt });
      attached = true;
    };
    return req;
  });
  return attached;
}

// Run in the journal's transaction so a failed import preserves plan receipts too.
export function forgetBulkReceipts(store, account, planId) {
  const req = store.openCursor(planId);
  req.onsuccess = () => {
    const cursor = req.result;
    if (!cursor) return;
    const plan = cursor.value;
    if (plan.venue === 'bulk' && plan.account === account && plan.subaccount == null && plan.capture &&
        (plan.bulkReceipt || plan.time >= Date.now() - 20000)) {
      delete plan.bulkReceipt;
      plan.ignoreBulkReceipt = true;
      cursor.update(plan);
    }
    cursor.continue();
  };
}

// Compare-and-set so a stale tab cannot recreate a deleted plan or override
// a newer choice. A reference is a public identifier, never a transaction.
export function replaceEntryReference(plan, value, current) {
  return request('readwrite', (store, abort) => {
    const req = store.get(plan.id);
    req.onsuccess = () => {
      const saved = req.result;
      if (!saved || !current() || saved.account !== plan.account || saved.venue !== plan.venue ||
          saved.time !== plan.time || saved.entryReference !== plan.entryReference) {
        abort(Error(tr('計画が変わりました。再度確認してください。', 'The plan changed. Check it again.')));
        return;
      }
      if (value) saved.entryReference = value;
      else delete saved.entryReference;
      store.put(saved);
    };
    return req;
  });
}
