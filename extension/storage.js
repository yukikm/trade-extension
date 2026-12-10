import { tr } from './i18n.js';
// Individual immutable records keep concurrent dashboard tabs from replacing each other's plans.
let connection;
function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open('perp-atlas', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('plans', { keyPath: 'id' });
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

// Run the synchronous journal write after all cursor updates succeeded, while
// IndexedDB can still abort them if the journal write hits its quota.
export function forgetBulkReceipts(account, planId, saveJournal) {
  return request('readwrite', (store, abort) => {
    const req = store.openCursor(planId);
    req.onsuccess = () => {
      const cursor = req.result;
      if (!cursor) {
        try { saveJournal(); } catch (error) { abort(error); }
        return;
      }
      const plan = cursor.value;
      if (plan.venue === 'bulk' && plan.account === account && plan.subaccount == null && plan.capture &&
          (plan.bulkReceipt || plan.time >= Date.now() - 20000)) {
        delete plan.bulkReceipt;
        plan.ignoreBulkReceipt = true;
        cursor.update(plan);
      }
      cursor.continue();
    };
    return req;
  });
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
