import { receiptTerms } from './order-intent.js';
import { decimal } from './decimal.js';

export const phoenixPacket = value => typeof value === 'string' && /^order:(?:0|[1-9]\d{0,15})(?:\/(?:0|[1-9]\d{0,9})){3}$/.test(value);
export const currentPhoenixProof = (plan,receipt) => receipt?.proofVersion===2 &&
  ['market','limit'].includes(receiptTerms(plan)?.orderType) && receipt.orderType===receiptTerms(plan).orderType;
const groups = new WeakMap();
export const phoenixGroup = event => groups.get(event);
const scoped = (p,id) => JSON.stringify([p.account,p.subaccount,p.symbol,id]);

// An explicitly registered packet can contain several entry events. Keep
// manual fill references working and hold both sides of competing claims.
export function applyPhoenixPackets(positions,plans,file) {
  const owners = new Map(), candidates = [], blocked = new Set();
  const reserved = new Set((file.orderLinks ?? []).map(link=>link.planId));
  for (const p of plans) {
    if (p.venue!=='phoenix' || p.mode!=='live' || p.dataMode!=='live-order' || !p.entryReference) continue;
    const proof = p.phoenixOrder;
    const ids = new Set([p.entryReference]);
    if (currentPhoenixProof(p,proof) && proof.packet && proof.reference===p.entryReference) {
      ids.add(proof.packet);
      for (const fill of proof.fills) ids.add(fill.id);
      if (phoenixPacket(p.entryReference)) candidates.push(p);
    }
    for (const id of ids) {
      const key = scoped(p,id), old = owners.get(key);
      if (old) { blocked.add(p.id); blocked.add(old); }
      owners.set(key,p.id);
    }
  }
  if (!candidates.length) return blocked;
  const events = new Map();
  for (const pos of [...positions.closed,...positions.open]) for (const e of pos.events) {
    if (e.planId) reserved.add(e.planId);
    if (!pos.native || pos.venue!=='phoenix') continue;
    const key = scoped(pos,e.id);
    events.set(key,events.has(key)?null:{pos,e});
  }
  for (const plan of candidates) {
    if (blocked.has(plan.id) || reserved.has(plan.id)) continue;
    const proof = plan.phoenixOrder, rows = proof.fills.map(f=>events.get(scoped(plan,f.id)));
    if (!rows.length || rows.some((match,i)=>{
      const f = proof.fills[i], p = match?.pos, e = match?.e;
      return !e?.nativeEntryId || e.planId || p.side!==plan.side || p!==rows[0]?.pos ||
        e.side!==(p.side==='long'?'buy':'sell') || e.time!==f.time || (e.subMs??'')!==f.subMs || e.time<plan.time ||
        decimal(e.quantity)!==decimal(f.quantity) || decimal(e.price)!==decimal(f.price) || decimal(e.fee)!==decimal(f.fee);
    })) continue;
    const first = [...rows].sort((a,b)=>a.pos.events.indexOf(a.e)-b.pos.events.indexOf(b.e))[0].e;
    if (receiptTerms(plan)?.purpose==='open' && first.action!=='新規' ||
        receiptTerms(plan)?.purpose==='increase' && first.action!=='増玉') continue;
    const group={position:rows[0].pos,fills:rows.map(r=>r.e)};
    for (const {e} of rows) {
      e.planId=plan.id;
      e.verifiedReference=true;
      groups.set(e,group);
    }
  }
  return blocked;
}
