import { isMarketSymbol } from './markets.js';
import { receiptTerms } from './order-intent.js';
import { matchesPacificaOrder } from './pacifica-order-match.js';
import { matchesPoolFill } from './pool-fill-reference.js';
// A user can register a venue receipt before the fills arrive. On every read
// recheck the reference against the independent journal. Never infer identity
// from proximity, a displayed price or the absence of competing clicks.
import { applyPhoenixPackets, phoenixPacket } from './phoenix-plan-link.js';
import { gmSubmissionConflict, matchesGmEstimate } from './gmtrade-match.js';
import { syncPoint } from './history-sync.js';
import { GMTRADE_POOLS, gmtradeRecordKey, gmtradeReceiptEconomics } from './gmtrade-settlement.js';
import { decimal } from './decimal.js';
import { tr } from './i18n.js';

const kinds = {
  pacifica: [/^[1-9]\d{0,19}$/, '注文ID', 'Order ID'],
  phoenix: [/^\d{1,20}\/\d{1,10}\/\d{1,10}$/, '約定IDまたは注文座標', 'Fill ID or order coordinates'],
  jupiter: [/^[1-9A-HJ-NP-Za-km-z]{64,88}$/, '約定のトランザクションID', 'Fill transaction ID'],
  gmtrade: [/^[1-9A-HJ-NP-Za-km-z]{32,44}$/, '注文アドレス', 'Order address'],
};
export function referenceLabel(p) {
  if (!Object.hasOwn(kinds, p?.venue) || p.mode !== 'live' || p.dataMode !== 'live-order' ||
      !p.account || !Number.isSafeInteger(p.time) || !['open','increase','open-or-increase'].includes(receiptTerms(p)?.purpose) ||
      !['long','short'].includes(p.side) || !isMarketSymbol(p.symbol)) return null;
  const [, ja, en] = kinds[p.venue];
  return tr(ja, en);
}
export function validReference(p, value) {
  return !!referenceLabel(p) && typeof value === 'string' && (kinds[p.venue][0].test(value) || (p.venue === 'phoenix' && phoenixPacket(value)));
}

const key = (p, id) => JSON.stringify([p.venue, p.account, p.subaccount ?? null, id]);
export function applyVerifiedPlans(positions, plans, file) {
  const blocked = applyPhoenixPackets(positions,plans,file);
  const refs = new Map(), taken = new Set((file.orderLinks ?? []).map(l => l.planId));
  for (const plan of plans) {
    const auto = plan.venue==='gmtrade' && plan.gmSubmission;
    const reference = plan.entryReference ?? (auto && auto.order);
    if (blocked.has(plan.id) || !validReference(plan,reference)) continue;
    const k = key(plan,reference);
    refs.set(k, refs.has(k) ? null : {plan, fills:[]});
  }
  if (!refs.size) return;
  // A JSON replacement invalidates this direct-import checkpoint. Also
  // reject a partial saved ledger before using any of its order identifiers.
  const counts = new Map();
  for (const row of file.events ?? []) {
    if (row.venue === 'pacifica' && row.importSource !== 'file') counts.set(row.account, (counts.get(row.account) ?? 0) + 1);
  }
  for (const p of [...positions.closed, ...positions.open]) {
    for (const e of p.events) {
      if (e.planId) taken.add(e.planId);
      if (p.importSource === 'file' || (p.venue !== 'pacifica' && !p.native)) continue;
      const id = p.venue === 'pacifica' ? e.orderId : p.venue === 'gmtrade' ? e.order : e.id;
      const target = id && refs.get(key(p, id));
      if (!target) continue;
      if (target.position && target.position !== p) target.conflict = true;
      target.position = p;
      target.fills.push(e);
    }
  }
  for (const match of refs.values()) {
    if (!match?.position || match.conflict) continue;
    const {plan, position:p, fills} = match;
    const symbol = p.symbol;
    if (taken.has(plan.id) || symbol !== plan.symbol || p.side !== plan.side ||
        fills.some(e => e.planId || !Number.isSafeInteger(e.time) || e.time < plan.time ||
          !['新規','増玉'].includes(e.action)) ||
        (receiptTerms(plan).purpose === 'open' && fills[0].action !== '新規') ||
        (receiptTerms(plan).purpose === 'increase' && fills[0].action !== '増玉')) continue;
    if (p.venue === 'pacifica') {
      const point = syncPoint(file, p.venue, p.account);
      if (p.native || !point || point.count !== counts.get(p.account) || point.checkedAt < plan.time ||
          !matchesPacificaOrder(plan,fills) ||
          fills.some(e => e.type !== 'fill' || e.time > point.through ||
          e.time > point.checkedAt || e.side !== (plan.side === 'long' ? 'buy' : 'sell'))) continue;
    } else if (p.venue==='gmtrade' && plan.gmSubmission && !plan.entryReference) {
      const r=plan.gmSubmission;
      if (gmSubmissionConflict(plan, plans) || !matchesGmEstimate(plan,r) ||
          !['indexer','rpc'].includes(p.historySource) || GMTRADE_POOLS.get(p.market)!==plan.symbol+'/USD [USDC-USDC]' ||
          !['market','limit'].includes(receiptTerms(plan).orderType) || r.kind!==({market:3,limit:6}[receiptTerms(plan).orderType]) ||
          r.owner!==p.account || r.pool!==p.market || r.side!==p.side || r.incomplete || !r.fills?.length ||
          !['partial','partialCanceled','filled'].includes(r.status) || fills.length!==r.fills.length ||
          new Set(fills.map(e=>e.tradeId)).size!==fills.length || fills.some(e=>!e.nativeEntryId || e.position!==r.position ||
          e.order!==r.order || e.store!==r.store || !r.fills.some(f=>f.tradeId===e.tradeId && f.previousId===e.previousId &&
            f.economics && JSON.stringify(f.economics)===JSON.stringify(gmtradeReceiptEconomics(e)) &&
            f.slot===e.slot && f.time===e.time && f.before===e.beforeUsd && f.after===e.afterUsd && f.atoms===e.deltaAtoms &&
            f.beforeAtoms===e.beforeAtoms && f.afterAtoms===e.afterAtoms && f.price===e.executionPerAtom &&
            (p.historySource==='rpc' ? f.signature===e.signature && f.instruction===e.instruction :
              gmtradeRecordKey.test(e.recordId) && Number(e.recordId.slice(0,12))===e.slot)))) continue;
    } else if (fills.length !== 1 || !fills[0].nativeEntryId ||
        (p.venue === 'gmtrade' && (!['indexer','rpc'].includes(p.historySource) ||
          GMTRADE_POOLS.get(p.market) !== plan.symbol + '/USD [USDC-USDC]'))) continue;
    // A search selection only verifies a single matching fill ID and its
    // recorded economics. It does not prove submission or the order type.
    if (['gmtrade','jupiter'].includes(p.venue) && plan.entryReference &&
        (plan.entryReferenceEvidence || !plan.capture || plan.capture.orderType) && !matchesPoolFill(plan,p,fills[0])) continue;
    if (['pacifica','phoenix'].includes(p.venue) && plan.inputUnit === symbol) {
      const amount = receiptTerms(plan).rawQuantity ?? String(plan.inputValue);
      if (!/^\d{1,20}(?:\.\d{1,18})?$/.test(amount) ||
          fills.reduce((n, e) => n + decimal(e.quantity), 0n) > decimal(amount)) continue;
    }
    for (const e of fills) {
      e.planId = plan.id;
      e.verifiedReference = true;
    }
  }
}
