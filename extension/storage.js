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
    const req = operation(tx.objectStore('plans'));
    tx.oncomplete = () => resolve(req.result);
    tx.onabort = () => reject(tx.error || new Error(tr('保存を中断しました', 'Save interrupted')));
  });
}
export const addPlan = (plan) => request('readwrite', (store) => store.add(plan));
export const getPlan = (id) => request('readonly', (store) => store.get(id));
export const removePlan = (id) => request('readwrite', (store) => store.delete(id));
export const allPlans = () => request('readonly', (store) => store.getAll());
