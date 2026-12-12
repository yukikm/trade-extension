import { phoenixGroup } from './phoenix-plan-link.js';
import { isEntryCapture } from './confirmation-ledger.js';
import { fileLane, sourceEventKey } from './review.js';
import { tr } from './i18n.js';
import { entryProof, referenceId } from './native-plan-link.js';
import { GMTRADE_POOLS } from './gmtrade-settlement.js';
import { receiptTerms } from './order-intent.js';
// A user's association is kept beside the imported records. An exchange re-import
// can update fills without erasing the choice or changing which account/order it means.
const entry = (event) => (event.type === 'fill' || !!event.nativeEntryId) && ['新規', '増玉'].includes(event.action);
const scope = (value) => JSON.stringify([value.venue, value.account, value.subaccount ?? null, value.symbol, ...(value.native ? ['native'] : []), ...fileLane(value)]);
export const orderKey = (value, orderId) => JSON.stringify([scope(value), orderId]);

function samePlanScope(plan, p, mode = 'live') {
  // Native market identifiers are already canonical. Only the normalized
  // ledger can use aliases such as SOL-USD for a SOL plan.
  const asset = p.native ? p.symbol : p.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '');
  return plan?.mode === mode && plan.venue === p.venue && plan.side === p.side && plan.symbol === asset &&
    (!plan.account || (plan.account === p.account && (plan.subaccount ?? null) === (p.subaccount ?? null)));
}

function matchesAction(plan, p, first) {
  const terms = receiptTerms(plan);
  if (!terms) return true;
  const purpose = terms.purpose;
  if (!isEntryCapture(terms) || (p.native && purpose === 'reverse') || (purpose === 'open' && first.action !== '新規') ||
      (purpose === 'increase' && first.action !== '増玉')) return false;
  // Both the bound form and the captured button refer to this exact pool.
  if (p.native && p.venue === 'gmtrade' && GMTRADE_POOLS.get(p.market)!==plan.symbol+'/USD [USDC-USDC]') return false;
  return true;
}

function savedBy(plan, firstFillTime) {
  if (!Number.isSafeInteger(plan.time) || plan.time > firstFillTime) return false;
  if (plan.dataMode !== 'live-order' || plan.capture) return true;
  if (plan.savedAt !== undefined)
    return Number.isSafeInteger(plan.savedAt) && plan.time <= plan.savedAt && plan.savedAt <= firstFillTime;
  // Older manual panel plans recorded the estimate time. Their save action
  // required an unexpired quote, so its expiry bounds the latest possible save.
  const until = plan.quote?.validUntil;
  return Number.isSafeInteger(until) && plan.time < until && until <= firstFillTime;
}

// Imported IDs are assertions, not proof of a unique order. The same ID on
// both legs of a reversal, several positions or conflicting orders is unsafe.
export function indexPlanFills(positions, plans, mode, orders) {
  const saved = new Map(plans.map((plan) => [plan.id, plan]));
  const claims = new Map(), submittedOrders = new Map();
  const byPosition = new Map();
  for (const p of [...positions.closed, ...positions.open]) {
    for (const e of p.events) {
      if (!e.planId) continue;
      const id = e.planId;
      const indexed = phoenixGroup(e) ?? (!e.jupiterSubmit && referenceId(e) && orders.get(orderKey(p, referenceId(e))));
      let order = saved.get(id)?.capture?.purpose === 'reverse' && indexed?.reverse ? indexed.reverse : indexed;
      if (order?.closing?.includes(e)) continue;
      // Manual links use original fill IDs. Only a verified submission can
      // group several GMTrade entry IDs into the same actual order.
      if (e.verifiedReference && p.venue==='gmtrade' && saved.get(id)?.gmSubmission?.order===e.order) {
        if (!submittedOrders.has(id)) submittedOrders.set(id,{position:p,fills:[]});
        order=submittedOrders.get(id);
        order.fills.push(e);
      }
      const claim = claims.get(id) ?? { plan: saved.get(id), position: p, order, fills: [] };
      claims.set(id, claim);
      if (!entry(e) || claim.position !== p || order !== claim.order || (order && order.position !== p))
        claim.conflict = true;
      if (entry(e)) claim.fills.push(e);
      if (!byPosition.has(p)) byPosition.set(p, new Map());
      byPosition.get(p).set(id, claim);
    }
  }
  for (const [id, claim] of claims) {
    const { plan, position, fills, order, conflict } = claim;
    if (!fills.length)
      claim.reason = tr('計画IDが決済だけに付いています。決済から外し、新規・増玉の明細に指定してください。', 'The plan ID appears only on exit fills. Move it to the opening and add-on fills.');
    else if (conflict || order?.closing?.some(e=>e.planId && e.planId !== id) || (order && order.fills.some((e) => e.planId && e.planId !== id)))
      claim.reason = tr('複数の注文・建玉または決済に同じ計画や注文のIDが含まれています。', 'A plan or order ID appears on multiple orders, positions or exits.');
    else if (!samePlanScope(plan, position, mode) || !matchesAction(plan, position, fills[0]) ||
        ((plan.entryReference || plan.gmSubmission) && fills.some(e => !e.verifiedReference)))
      claim.reason = tr('保存計画がないか、口座・市場・方向・注文用途・登録IDが一致しません。', 'No saved plan matches the account, market, side, order purpose and registered ID.');
    else if (!savedBy(plan, (order?.closing ?? order?.fills ?? fills)[0].time))
      claim.reason = tr('最初の約定以前に保存された計画を確認できません。', 'No matching plan was saved by the first fill.');
    else if (order && order.fills.length !== fills.length)
      claim.reason = tr('同じ注文IDの一部の約定に計画IDがありません。', 'Some fills for this order are missing the plan ID.');
  }
  for (const [id, claim] of claims) if (!claim.reason && claim.order?.closing) {
    claim.reversal = claim.order;
    for (const e of claim.order.closing) if (e.planId === id) e.reversalCloseFor = id;
  }
  return byPosition;
}

export function orderIndex(positions) {
  const index = new Map(), parents = new Map();
  for (const p of [...positions.closed, ...positions.open]) {
    for (const event of p.events) {
      const id = referenceId(event);
      if (!id) continue;
      const key = orderKey(p, id);
      if (!index.has(key)) index.set(key, { position: p, fills: [] });
      const order = index.get(key);
      // A reversal spanning two positions, or any closing fill, is ambiguous.
      if (order.position !== p || !entry(event) || (p.native && order.fills.length)) order.position = null;
      order.fills.push(event);
      parents.set(event,p);
    }
  }
  for (const order of index.values()) {
    if (order.position) continue;
    const fills = order.fills.filter(entry), closing = order.fills.filter(e => !entry(e));
    const p = parents.get(fills[0]), old = parents.get(closing[0]);
    const first = fills[0], last = closing.at(-1);
    if (!old || !p || p === old || p.native || old.side === p.side || !first || first.action !== '新規' ||
        last.action !== '決済' || p.events[0] !== first || old.events.at(-1) !== last ||
        !fills.every(e=>parents.get(e) === p && e.side === first.side) ||
        !closing.every(e=>parents.get(e) === old && e.type === 'fill' && e.side === first.side)) continue;
    const sameFill = first.part === 'open' && last.part === 'close' && sourceEventKey(first) === sourceEventKey(last);
    if (sameFill || p.previousOrderClose === sourceEventKey(last))
      order.reverse = {position:p, fills, closing, oldPosition:old, oldPositionId:old.id};
  }
  return index;
}

function current(link, index) {
  const indexed = link && index.get(orderKey(link, referenceId(link)));
  const order = link?.closingPositionId ? indexed?.reverse : indexed;
  if (link?.closingPositionId && (order?.oldPositionId !== link.closingPositionId ||
      order.closing.some(e=>e.planId && e.planId !== link.planId))) return false;
  if (!order?.position || !link.planId || order.position.id !== link.positionId) return false;
  const first = order.fills[0];
  return (!order.position.native || link.entryProof === entryProof(order.position, first)) &&
    first.id === link.firstId && first.time === link.firstTime && first.side === link.fillSide &&
    order.fills.every((e) => !e.planId || e.planId === link.planId);
}

export function retainOrderLinks(links, index) {
  if (!Array.isArray(links)) return [];
  // A competing claim in another account can suspend comparison, but must
  // never erase the user's choice for an otherwise unchanged order.
  return links.filter((link) => current(link, index));
}

export function applyOrderLinks(links, index) {
  for (const link of links) {
    const indexed = index.get(orderKey(link, referenceId(link)));
    const order = link.closingPositionId ? indexed.reverse : indexed;
    for (const fill of order.fills) {
      if (!fill.planId) {
        fill.planId = link.planId;
        fill.confirmedOrder = true;
      }
    }
  }
}

export function eligiblePlans(plans, position, fills, history, links, closing) {
  if (!fills.length || fills.some((e) => e.planId)) return [];
  const reversal = !!closing || fills[0].part === 'open';
  const taken = new Set(links.map((l) => l.planId));
  for (const event of history.events) if (event.planId) taken.add(event.planId);
  return plans.filter((plan) => !plan.entryReference && !plan.jupiterReceipt && !plan.gmSubmission && (!reversal || plan.capture?.purpose === 'reverse') && samePlanScope(plan, position) &&
    matchesAction(plan, position, fills[0]) && savedBy(plan, (closing ?? fills)[0].time) &&
    !taken.has(plan.id)).sort((a, b) => b.time - a.time);
}

export function confirmPlanOrder(plan, position, orderId, index, history, links) {
  const indexed = index.get(orderKey(position, orderId));
  const order = plan.capture?.purpose === 'reverse' && indexed?.reverse ? indexed.reverse : indexed;
  if (order?.closing && (!savedBy(plan,order.closing[0].time) || order.closing.some(e=>e.planId))) throw Error(
    tr('反転の決済側を照合できません。', 'Cannot verify the closing side of the reversal.'));
  if (order?.position !== position || links.some((l) => orderKey(l, referenceId(l)) === orderKey(position, orderId)) ||
      !eligiblePlans([plan], position, order.fills, history, links, order.closing).length)
    throw Error(tr('注文と計画の口座・市場・方向・時刻または既存の照合を確認してください。', 'Check the account, market, side, timestamps and existing links for the order and plan.'));
  const first = order.fills[0];
  return { venue: position.venue, account: position.account, subaccount: position.subaccount ?? null,
    symbol: position.symbol, positionId: position.id, ...(order.closing && {closingPositionId:order.oldPositionId}),
    ...(position.importSource && { importSource: position.importSource }),
    ...(position.native ? { native: true, nativeEntryId: orderId, entryProof: entryProof(position, first) } : { orderId }),
    firstId: first.id, firstTime: first.time,
    fillSide: first.side, planId: plan.id };
}
