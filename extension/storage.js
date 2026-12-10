import { tr } from './i18n.js';
// Individual immutable records keep concurrent dashboard tabs from replacing each other's plans.
let connection;
export function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open('perp-atlas', 6);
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
        // Rebuild earlier receipt and native fill projections from their stored source events.
        if (oldVersion >= 4 && oldVersion < 6) req.transaction.objectStore('journalMeta').delete('derivedRevision');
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
// Keep only a non-reversible scope marker once the account itself is erased.
export async function erasureKey({ venue, account }) {
  if (!['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade'].includes(venue) ||
      typeof account !== 'string' || !account.trim() || account.length > 200)
    throw Error(tr('削除対象の口座を確認してください。', 'Check the account selected for deletion.'));
  const bytes = new TextEncoder().encode(JSON.stringify([venue, account]));
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return ['erasure', Array.from(new Uint8Array(digest), b => b.toString(16).padStart(2, '0')).join('')];
}

export async function accountGeneration(scope) {
  const [db, key] = await Promise.all([database(), erasureKey(scope)]);
  return new Promise((resolve, reject) => {
    const tx = db.transaction('journalMeta');
    const req = tx.objectStore('journalMeta').get(key);
    tx.oncomplete = () => resolve(req.result ?? null);
    tx.onabort = () => reject(tx.error);
  });
}

export async function addPlan(plan, generations = {}) {
  const accounts = plan.mode === 'demo' || plan.dataMode === 'demo' ? [] :
    [...new Set([plan.account, plan.dailyAccount, plan.referenceAccount].filter(Boolean))];
  // A native click records what was displayed at the moment of activation.
  // An explicit save must still refer to the active evidence at commit time.
  const assessment = !plan.capture && plan.assessment?.digest;
  if (!accounts.length && !assessment) return request('readwrite', store => store.add(plan));
  const records = await Promise.all(accounts.map(async account => ({
    key: await erasureKey({ venue: plan.venue, account }),
    expected: generations[JSON.stringify([plan.venue, account])] ?? null,
  })));
  if (assessment) records.push({key:['activeAssessment',plan.venue,plan.symbol],expected:assessment,assessment:true});
  const db = await database();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['plans', 'journalMeta'], 'readwrite');
    let failure, pending = records.length;
    for (const { key, expected, assessment } of records) {
      const req = tx.objectStore('journalMeta').get(key);
      req.onsuccess = () => {
        const current = assessment ? req.result?.digest : req.result ?? null;
        if (current !== expected) {
          failure = Error(assessment ? tr('固定評価資料が変わりました。試算を更新してください。','Evaluation data changed. Refresh the estimate.') :
            tr('口座データが変更されました。再取得してください。', 'Account data changed. Reload it.'));
          if (assessment) failure.name='AssessmentChangedError';
          tx.abort();
        } else if (--pending === 0) tx.objectStore('plans').add(plan);
      };
    }
    tx.oncomplete = () => resolve(plan.id);
    tx.onabort = () => reject(failure ?? tx.error);
  });
}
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
          saved.time !== plan.time || saved.gmSubmission || saved.entryReference !== plan.entryReference) {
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

// A public submission is associated only after the user selects its plan and
// the finalized Store instruction has been verified. Serialize competing tabs.
export function replaceGmSubmission(plan, receipt, current) {
  return request('readwrite',(store,abort) => {
    const rows=store.getAll();
    rows.onsuccess=()=>{
      const saved=rows.result.find(p=>p.id===plan.id);
      if (!saved || !current() || saved.venue!=='gmtrade' || saved.account!==plan.account || saved.symbol!==plan.symbol ||
          saved.side!==plan.side || saved.time!==plan.time || saved.entryReference ||
          saved.gmSubmissionRevision!==plan.gmSubmissionRevision) {
        abort(Error(tr('計画が変更されました。再度確認してください。','The plan changed. Check it again.')));return;
      }
      if(receipt) {
        const conflict=rows.result.some(p=>p.id!==plan.id && p.venue==='gmtrade' && (
          p.gmSubmission?.submit===receipt.submit || p.gmSubmission?.order===receipt.order ||
          p.account===plan.account && (p.entryReference===receipt.order ||
          !p.entryReference && !p.gmSubmission && p.capture?.purpose==='open-or-increase' &&
          p.symbol===plan.symbol && p.side===plan.side && p.time<=receipt.time && receipt.time-p.time<=15*60000)));
        if(conflict) { abort(Error(tr('同じ送信結果または該当し得る計画が複数あります。自動照合は保留します。',
          'The submission is already used or multiple plans could match. Linking is withheld.')));return; }
        if(saved.gmSubmission && (receipt.submit!==saved.gmSubmission.submit || receipt.order!==saved.gmSubmission.order)) {
          abort(Error(tr('先に現在の送信結果の照合を解除してください。','Remove the current submission link first.')));return;
        }
        const prior=saved.gmSubmission;
        // Old receipts predate the independently decoded fee and oracle proof.
        // A successful refresh may add it if every previously recorded field agrees.
        const preservesFill = (old, fresh) => {
          if (!Object.hasOwn(old,'economics') && !fresh.economics) return false;
          return Object.entries(old).every(([key,value]) =>
            Object.hasOwn(fresh,key) && JSON.stringify(fresh[key])===JSON.stringify(value));
        };
        if (prior && (prior.terminal && JSON.stringify(prior.terminal)!==JSON.stringify(receipt.terminal) ||
            prior.filled!=null && receipt.incomplete ||
            prior.fills.some(f=>!receipt.fills.some(row=>preservesFill(f,row))))) {
          abort(Error(tr('以前の確定明細を再確認できません。保存済みの照合を保持します。',
            'The previous finalized evidence could not be reverified. The saved link was retained.')));return;
        }
        saved.gmSubmission=receipt;
      } else delete saved.gmSubmission;
      saved.gmSubmissionRevision=crypto.randomUUID();
      store.put(saved);
    };
    return rows;
  });
}
