// Session receipts own the compressed inputs they reference. Keep one copy per
// fingerprint, even across tabs, and release it when the last receipt changes.
import {packEvidence,unpackEvidence} from './plan-evidence.js';
const indexKey='perp-atlas/pending-evidence-index';
const blobKey=hash=>'perp-atlas/pending-evidence/'+hash;
const queues=new WeakMap();

function locked(session,run) {
  if (globalThis.navigator?.locks) return navigator.locks.request(indexKey,run);
  const task=(queues.get(session)??Promise.resolve()).catch(()=>{}).then(run);
  queues.set(session,task);
  return task;
}
async function update(session,key,receipt) {
  const index={...(await session.get(indexKey))[indexKey]};
  // A previously suspended worker may have committed a replacement but not
  // released its old blobs. Session keys also reflect tab or account cleanup.
  if (session.getKeys) {
    const keys=new Set(await session.getKeys());
    for (const owner of Object.keys(index)) if (!keys.has(owner)) delete index[owner];
    const retained=new Set(Object.values(index).flat().map(blobKey));
    for (const existing of keys) {
      if (existing.startsWith('perp-atlas/pending-evidence/') && !retained.has(existing)) await session.remove(existing);
    }
  }
  const old=index[key]??[];
  // Keep account-selected trade IDs and historical windows within the
  // account-erased tab receipt. Only public replay blobs enter the shared pool.
  if (receipt?.value?.similarSnapshot?.originalSpot) {
    const {similarSnapshot,...value}=receipt.value;
    receipt={...receipt,value:{...value,sessionSimilar:await packEvidence(JSON.stringify(similarSnapshot))}};
  }
  if (receipt?.value?.assessment) {
    const {assessment,...value}=receipt.value;
    receipt={...receipt,value:{...value,sessionAssessment:await packEvidence(JSON.stringify(assessment))}};
  }
  const pending=receipt?.value, reproduction=pending?.reproduction;
  const changes={};
  if (reproduction?.market?.gzip && reproduction?.result?.gzip) {
    const {market,result,...base}=reproduction;
    for (const part of [market,result]) changes[blobKey(part.sha256)]=part;
    index[key]=[market.sha256,result.sha256];
    changes[key]={...receipt,value:{...pending,reproduction:{...base,sessionParts:index[key]}}};
  } else {
    delete index[key];
    if (receipt) changes[key]=receipt;
  }
  if (Object.keys(index).length) changes[indexKey]=index;
  if (Object.keys(changes).length) await session.set(changes);
  // Delete the old receipt before removing the last blobs it referenced.
  if (!receipt) await session.remove(key);
  if (!Object.keys(index).length) await session.remove(indexKey);
  const used=new Set(Object.values(index).flat());
  for (const hash of new Set(old)) if (!used.has(hash)) await session.remove(blobKey(hash));
}
export const writePending=(session,key,receipt)=>locked(session,()=>update(session,key,receipt));
export const removePending=(session,key)=>locked(session,()=>update(session,key,null));
export function readPending(session,key) {
  return locked(session,async()=>{
    let receipt=(await session.get(key))[key];
    if (receipt?.value?.sessionAssessment) {
      const {sessionAssessment,...value}=receipt.value;
      receipt={...receipt,value:{...value,assessment:JSON.parse(await unpackEvidence(sessionAssessment))}};
    }
    if (receipt?.value?.sessionSimilar) {
      const {sessionSimilar,...value}=receipt.value;
      value.similarSnapshot=JSON.parse(await unpackEvidence(sessionSimilar));
      receipt={...receipt,value};
    }
    const prior=receipt?.value?.reproduction;
    if (!prior?.sessionParts) return receipt;
    const {sessionParts,...base}=prior;
    const [market,result]=await Promise.all(sessionParts.map(async hash=>(await session.get(blobKey(hash)))[blobKey(hash)]));
    if (market?.sha256!==sessionParts[0] || result?.sha256!==sessionParts[1]) return null;
    return {...receipt,value:{...receipt.value,reproduction:{...base,market,result}}};
  });
}
