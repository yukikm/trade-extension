import { competingReference } from './order-intent.js';
import { jupiterReceiptConflicts } from './jupiter-match.js';
import { gmSubmissionConflict, matchesGmEstimate } from './gmtrade-match.js';
import { jupiterSubmissionWindow, retainsJupiterReceipt, jupiterReceiptRevision } from './jupiter-receipt.js';
import { tr } from './i18n.js';
// Individual immutable records keep concurrent dashboard tabs from replacing each other's plans.
let connection;
export function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const req = indexedDB.open('perp-atlas', 8);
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
        // Either prior v7 schema may be present. Migrate ownership and refresh derived data for both.
        // Earlier dashboard receipt comparisons put the imported wallet in the
        // order-account field. Captured exchange plans have their own real account.
        if (oldVersion > 0 && oldVersion < 8) {
          const rows = req.transaction.objectStore('plans').openCursor();
          rows.onsuccess = () => {
            const cursor = rows.result;
            if (!cursor) return;
            const plan = cursor.value;
            if (plan.execution?.basis === 'order-receipts' && !plan.receiptAccount && plan.account &&
                !plan.capture && plan.dataMode !== 'live-order') {
              plan.receiptAccount = plan.account;
              delete plan.account;
              cursor.update(plan);
            }
            cursor.continue();
          };
        }
        // Rebuild earlier receipt and native fill projections from their stored source events.
        if (oldVersion >= 4 && oldVersion < 8) req.transaction.objectStore('journalMeta').delete('derivedRevision');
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
    [...new Set([plan.account, plan.dailyAccount, plan.referenceAccount, plan.receiptAccount].filter(Boolean))];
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
export function replaceEntryReference(plan, value, current, proof) {
  const automatic = value && !plan.entryReference && proof?.source === 'ticket-notice';
  return request('readwrite', (store, abort) => {
    const req = automatic ? store.getAll() : store.get(plan.id);
    req.onsuccess = () => {
      const saved = automatic ? req.result.find(p=>p.id===plan.id) : req.result;
      if (automatic && req.result.some(other=>competingReference(plan,other,value,proof))) {
        abort(Error(tr('この注文に対応する計画が複数あります。','More than one plan may match this order.')));
        return;
      }
      if (!saved || !current() || saved.account !== plan.account || saved.venue !== plan.venue ||
          saved.time !== plan.time || saved.gmSubmission || saved.entryReference !== plan.entryReference ||
          (saved.venue === 'jupiter' && jupiterReceiptRevision(saved) !== jupiterReceiptRevision(plan)) ||
          (saved.venue === 'pacifica' && saved.pacificaOrderRevision !== plan.pacificaOrderRevision) ||
          (saved.venue === 'gmtrade' && saved.gmSubmissionRevision !== plan.gmSubmissionRevision) ||
          (saved.venue === 'phoenix' && saved.phoenixOrderRevision !== plan.phoenixOrderRevision)) {
        abort(Error(tr('計画が変わりました。再度確認してください。', 'The plan changed. Check it again.')));
        return;
      }
      if (saved.venue === 'jupiter') saved.jupiterReceiptRevision = crypto.randomUUID();
      // A remove and re-register can restore the same ID in one millisecond.
      if (saved.venue === 'pacifica') saved.pacificaOrderRevision = crypto.randomUUID();
      if (saved.venue === 'gmtrade') saved.gmSubmissionRevision = crypto.randomUUID();
      if (saved.venue === 'phoenix') {
        delete saved.phoenixOrder;
        saved.phoenixOrderRevision = crypto.randomUUID();
      }
      if (saved.venue === 'phoenix' && proof?.packet === value && value)
        saved.phoenixOrder = {...proof,reference:value,checkedAt:Date.now()};
      // Keep the user's selected evidence separate from a manually typed ID.
      // An unlink or a different selection must discard the previous record.
      delete saved.entryReferenceEvidence;
      if (value && ((saved.venue === 'pacifica' && proof?.orderId === value) ||
          (['gmtrade','jupiter'].includes(saved.venue) && proof?.id === value)))
        saved.entryReferenceEvidence = proof;
      if (value) {
        saved.entryReference = value;
        if (saved.venue === 'pacifica') saved.entryReferenceRegisteredAt = Date.now();
      } else {
        delete saved.entryReference;
        delete saved.entryReferenceRegisteredAt;
      }
      store.put(saved);
    };
    return req;
  });
}

// In-flight reads cannot restore evidence after unlink/relink or supersede a
// newer retrieval in another tab.
export function storePhoenixOrder(plan, result, current) {
  return request('readwrite', (store, abort) => {
    const req = store.get(plan.id);
    req.onsuccess = () => {
      const saved = req.result;
      if (!current() || !saved || saved.venue !== 'phoenix' || saved.account !== plan.account ||
          saved.subaccount !== plan.subaccount || saved.symbol !== plan.symbol || saved.side !== plan.side ||
          saved.time !== plan.time || saved.entryReference !== plan.entryReference ||
          saved.phoenixOrderRevision !== plan.phoenixOrderRevision) {
        abort(Error(tr('計画が更新されました。開き直してください。', 'The plan changed. Reopen it.')));
        return;
      }
      saved.phoenixOrder = {...result,reference:saved.entryReference,checkedAt:Date.now()};
      saved.phoenixOrderRevision = crypto.randomUUID();
      store.put(saved);
    };
    return req;
  });
}

// Compare the version in the same transaction that writes the public receipt.
// An older read, deletion, unlink or manual reassignment always wins over an in-flight RPC.
export function replaceJupiterReceipt(plan,receipt,current) {
  return request('readwrite',(store,abort)=>{
    const req=store.getAll();
    req.onsuccess=()=>{
      const plans=req.result, saved=plans.find(p=>p.id===plan.id);
      if(!saved || !current() || saved.account!==plan.account || saved.venue!=='jupiter' ||
          saved.time!==plan.time || saved.entryReference!==plan.entryReference ||
          jupiterReceiptRevision(saved)!==jupiterReceiptRevision(plan)) {
        abort(Error(tr('計画または照合内容が変わりました。','The plan or receipt changed.')));
        return;
      }
      const prior=saved.jupiterReceipt, revision=crypto.randomUUID();
      if (receipt) {
        const projected={...saved,jupiterReceipt:receipt};
        const candidates=plans.map(p=>p.id===saved.id?projected:p);
        if(jupiterReceiptConflicts(candidates).has(saved.id)) {
          abort(Error(tr('同じ送信に合う別の計画があるため、照合を保留しました。','Another saved plan fits this submission. Matching is on hold.')));
          return;
        }
        if(!prior && receipt.status==='unconfirmed' && (Date.now()<saved.time || Date.now()-saved.time>=jupiterSubmissionWindow)) {
          abort(Error(tr('計画の記録時刻から送信期限内であることを確認できません。','Could not verify submission within the window from the recorded plan time.')));
          return;
        }
        if(!retainsJupiterReceipt(prior,receipt)) {
          abort(Error(tr('以前に確定した送信・成立明細を再確認できません。保存済みの結果を維持しました。',
            'Could not reconfirm the finalized submission and fills. Preserved the saved result.')));
          return;
        }
        saved.jupiterReceipt={...receipt,revision};
      } else delete saved.jupiterReceipt;
      saved.jupiterReceiptRevision=revision;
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
        const conflict=gmSubmissionConflict(plan,rows.result,receipt);
        if(!matchesGmEstimate(saved,receipt)) {
          abort(Error(tr('計画の数量や指値を確認できません。','The plan quantity or limit could not be verified.')));return;
        }
        if(conflict) { abort(Error(tr('同じ送信結果または該当し得る計画が複数あります。自動照合は保留します。',
          'The submission is already used or multiple plans could match. Linking is withheld.')));return; }
        if(saved.gmSubmission && (receipt.submit!==saved.gmSubmission.submit || receipt.order!==saved.gmSubmission.order)) {
          abort(Error(tr('先に現在の送信結果の照合を解除してください。','Remove the current submission link first.')));return;
        }
        const prior=saved.gmSubmission;
        // A refresh can add fee evidence and terminal slot/time missing
        // from legacy receipts only when every recorded field still agrees.
        const preserves = (old,fresh) => fresh && Object.entries(old).every(([key,value]) =>
          Object.hasOwn(fresh,key) && JSON.stringify(fresh[key])===JSON.stringify(value));
        if (prior && (prior.terminal && !preserves(prior.terminal,receipt.terminal) ||
            prior.filled!=null && receipt.incomplete ||
            prior.fills.some(f=>!receipt.fills.some(row=>row.economics && preserves(f,row))))) {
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
