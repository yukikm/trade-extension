// Cache public three-day pool windows. Keys and values contain no account,
// position ID, matching result, or individual entry timestamp.
import { database } from './storage.js';
const prefix='publicReviewSpot', BAR=300000, WINDOW=864*BAR;
const bucket=t=>Math.ceil(t/WINDOW)*WINDOW;
const range=asset=>IDBKeyRange.bound([prefix,asset,0],[prefix,asset,Number.MAX_SAFE_INTEGER]);
export async function storeReviewWindow(asset,until,bars) {
  if (!globalThis.indexedDB) return;
  const db=await database();
  await new Promise((resolve,reject)=>{
    const tx=db.transaction('journalMeta','readwrite'), store=tx.objectStore('journalMeta');
    const key=[prefix,asset,bucket(until)], old=store.get(key);
    old.onsuccess=()=>{
      // Successive partial reads of the same UTC window replace revisions
      // without discarding previously observed bars omitted from a response.
      const rows=new Map((old.result?.bars??[]).map(b=>[b.time,b]));
      for (const b of bars) rows.set(b.time,b);
      store.put({bars:[...rows.values()],updatedAt:Date.now()},key);
    };
    tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
  });
}
export async function loadReviewWindows(asset,times) {
  if (!globalThis.indexedDB) return [];
  const db=await database();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('journalMeta'), store=tx.objectStore('journalMeta');
    let windows=[];
    if (times) {
      const buckets=new Set();
      for (const time of times) {
        const end=Math.floor(time/BAR)*BAR;
        // A response also covers the twelve preceding baseline bars.
        for (const key of [bucket(end-12*BAR),bucket(end),bucket(end)+WINDOW]) buckets.add(key);
      }
      for (const key of buckets) {
        const req=store.get([prefix,asset,key]);
        req.onsuccess=()=>{if(req.result) windows.push(req.result);};
      }
    } else {
      const req=store.getAll(range(asset));
      req.onsuccess=()=>{windows=req.result;};
    }
    tx.oncomplete=()=>resolve(windows.sort((a,b)=>a.updatedAt-b.updatedAt)); tx.onabort=()=>reject(tx.error);
  });
}
