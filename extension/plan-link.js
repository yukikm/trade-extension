// A user's association is kept beside the imported records. An exchange re-import
// can update fills without erasing the choice or changing which account/order it means.
const entry = (event) => event.type === 'fill' && ['新規', '増玉'].includes(event.action);
const scope = (value) => JSON.stringify([value.venue, value.account, value.subaccount ?? null, value.symbol]);
const orderKey = (value, orderId) => JSON.stringify([scope(value), orderId]);

function samePlanScope(plan, p) {
  const asset = p.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '');
  return plan?.mode === 'live' && plan.venue === p.venue && plan.side === p.side && plan.symbol === asset &&
    (!plan.account || (plan.account === p.account && (plan.subaccount ?? null) === (p.subaccount ?? null)));
}

export function orderIndex(positions) {
  const index = new Map();
  for (const p of [...positions.closed, ...positions.open]) {
    for (const event of p.events) {
      if (!event.orderId) continue;
      const key = orderKey(p, event.orderId);
      if (!index.has(key)) index.set(key, { position: p, fills: [] });
      const order = index.get(key);
      // A reversal spanning two positions, or any closing fill, is ambiguous.
      if (order.position !== p || !entry(event)) order.position = null;
      order.fills.push(event);
    }
  }
  return index;
}

function current(link, index) {
  const order = link && index.get(orderKey(link, link.orderId));
  if (!order?.position || !link.planId || order.position.id !== link.positionId) return false;
  const first = order.fills[0];
  return first.id === link.firstId && first.time === link.firstTime && first.side === link.fillSide &&
    order.fills.every((e) => !e.planId || e.planId === link.planId);
}

export function retainOrderLinks(links, index, history) {
  if (!Array.isArray(links)) return [];
  const occupied = new Map();
  for (const e of history.events) {
    if (!e.planId) continue;
    const key = orderKey(e, e.orderId);
    if (!occupied.has(e.planId)) occupied.set(e.planId, key);
    else if (occupied.get(e.planId) !== key) occupied.set(e.planId, null);
  }
  return links.filter((link) => current(link, index) &&
    (!occupied.has(link.planId) || occupied.get(link.planId) === orderKey(link, link.orderId)));
}

export function applyOrderLinks(links, index) {
  for (const link of links) {
    const order = index.get(orderKey(link, link.orderId));
    for (const fill of order.fills) {
      if (!fill.planId) {
        fill.planId = link.planId;
        fill.confirmedOrder = true;
      }
    }
  }
}

export function eligiblePlans(plans, position, fills, history, links) {
  if (!fills.length || fills.some((e) => e.planId)) return [];
  const taken = new Set(links.map((l) => l.planId));
  for (const event of history.events) if (event.planId) taken.add(event.planId);
  return plans.filter((plan) => samePlanScope(plan, position) && Number.isSafeInteger(plan.time) &&
    plan.time <= fills[0].time && !taken.has(plan.id)).sort((a, b) => b.time - a.time);
}

export function confirmPlanOrder(plan, position, orderId, index, history, links) {
  const order = index.get(orderKey(position, orderId));
  if (order?.position !== position || links.some((l) => orderKey(l, l.orderId) === orderKey(position, orderId)) ||
      !eligiblePlans([plan], position, order.fills, history, links).length)
    throw Error('注文と計画の口座・市場・方向・時刻または既存の照合を確認してください。');
  const first = order.fills[0];
  return { venue: position.venue, account: position.account, subaccount: position.subaccount ?? null,
    symbol: position.symbol, positionId: position.id, orderId, firstId: first.id, firstTime: first.time,
    fillSide: first.side, planId: plan.id };
}
