import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';
import { BPS, decimal, displayValue, numeric, positive, textAmount, UNIT } from './decimal.js';
import { planAllocation } from './plan-allocation.js';
import { cashPostings } from './cash-postings.js';
import { entryNotional, scenarioSettlement } from './analysis.js';

// Keep the saved net estimates authoritative. Only reconstruct their cost
// breakdown if all inputs survive and reproduce that version's result.
function plannedCosts(plan) {
  if (![plan.feeBps, plan.slippageBps, plan.carryBpsPerHour].every(numeric) ||
      !Number.isSafeInteger(plan.holdMinutes) || !positive(plan.notional)) return {};
  try {
    const amounts = scenarioSettlement({
      ...plan,
      notional: entryNotional(plan.notional, plan.inputUnit, plan.side, plan.limitEntry ? 0 : plan.slippageBps),
    });
    const result = {};
    for (const [level, row] of Object.entries(amounts)) {
      if (row && displayValue(row.net) === plan.exits?.[level])
        result[level] = -(row.entryFee + row.exitFee + row.carry);
    }
    return result;
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return {};
  }
}

const pair = (planned, actual) => ({
  planned: planned == null ? null : textAmount(planned),
  actual: actual == null ? null : textAmount(actual),
  delta: planned == null || actual == null ? null : textAmount(actual - planned),
});

// Reconstruct the exit from the actual position legs. The ledger has already
// split reversals; rounded display averages would lose precision on split fills.
function closingValue(position, plan, quantity) {
  if (!isOrderAsset(plan.symbol) || position.symbol?.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '') !== plan.symbol || plan.side !== position.side || quantity <= 0n) return null;
  const sell = plan.side === 'long';
  let closed = 0n, value = 0n;
  for (const e of position.events) {
    if (e.type !== 'fill' || ['新規', '増玉'].includes(e.action)) continue;
    if (!['部分決済', '決済'].includes(e.action) || e.side !== (sell ? 'sell' : 'buy') ||
        !positive(e.quantity) || !positive(e.price)) return null;
    const size = decimal(e.quantity);
    closed += size;
    value += size * decimal(e.price);
  }
  return closed === quantity ? value : null;
}

// First change quantity at the planned spread, then replace each execution
// price at the actual quantity. A verified limit caps adverse entry slippage.
// Keep price × quantity products intact until converting each effect to USD.
function attribution(plan, row, quantity, target, entryValue, exitValue) {
  if (row.cost.delta == null || exitValue == null) return null;
  const raw = plan.capture?.rawQuantity ?? plan.inputValue;
  if (plan.capture?.rawQuantity != null && (!positive(raw) || !positive(plan.inputValue) ||
      decimal(raw) !== decimal(plan.inputValue))) return null;
  if (isOrderAsset(plan.symbol) && plan.inputUnit === plan.symbol) {
    // The worker stores a JS numeric product. Some exact decimal inputs
    // produce a neighboring number when the worker multiplies them.
    const workerProduct = Number.isFinite(plan.inputValue) && Number.isFinite(plan.entryPrice) &&
      plan.inputValue * plan.entryPrice === plan.notional;
    if (!target || (!workerProduct && target * decimal(plan.entryPrice) / UNIT !== decimal(plan.notional)))
      return null;
  } else if (plan.inputUnit === 'USD') {
    if (!positive(raw) || decimal(raw) !== decimal(plan.notional)) return null;
  } else if (plan.inputUnit != null || raw != null || plan.dataMode === 'live-order') return null;

  const sign = plan.side === 'long' ? 1n : -1n;
  const slip = sign * decimal(plan.slippageBps);
  const plannedEntry = decimal(plan.entryPrice) * (plan.limitEntry ? BPS : BPS + slip);
  const plannedExit = decimal(row.price) * (BPS - slip);
  const scale = BPS * UNIT;
  // For USD plans, compare notionals at the same slipped entry before dividing.
  // Rounding gross P&L first can create a nonzero size effect for an exact fill.
  const valueDifference = target == null
    ? quantity * plannedEntry - decimal(plan.notional) * scale
    : (quantity - target) * plannedEntry;
  const size = sign * valueDifference * (plannedExit - plannedEntry) / (plannedEntry * scale);
  const entry = sign * (quantity * plannedEntry - entryValue * BPS) / scale;
  const exit = sign * (exitValue * BPS - quantity * plannedExit) / scale;
  const cost = -decimal(row.cost.delta);
  // Preserve the actual venue settlement and the original saved net, including
  // exchange adjustments and any differences from numeric rounding.
  const residual = decimal(row.net.delta) - size - entry - exit - cost;
  return {
    size: textAmount(size), entry: textAmount(entry), exit: textAmount(exit),
    cost: textAmount(cost), residual: textAmount(residual),
  };
}

// A saved all-new reference scenario cannot price a reversal. Reuse only
// its recorded new-exposure scenario after reproducing both fixed-point nets.
function reversalPlan(plan) {
  const comparison = plan.positionComparison, leg = comparison?.current;
  if (comparison?.mode !== 'net' || comparison.symbol !== plan.symbol || leg?.purpose !== 'reverse' ||
      leg.side !== plan.side || leg.unit !== plan.symbol || plan.inputUnit !== plan.symbol ||
      ![leg.closed, leg.added, leg.quantity, leg.openingNotional, plan.entryPrice].every(positive) ||
      decimal(leg.closed) + decimal(leg.added) !== decimal(leg.quantity) ||
      !positive(plan.capture.rawQuantity) || decimal(leg.quantity) > decimal(plan.capture.rawQuantity) ||
      plan.observation?.account !== plan.account || !plan.account || !positive(plan.inputValue) ||
      decimal(plan.capture.rawQuantity) !== decimal(plan.inputValue) || !numeric(plan.slippageBps)) return null;
  const quantity = decimal(leg.quantity), raw = decimal(plan.capture.rawQuantity), lot = comparison.lot;
  if (quantity !== raw && !(lot?.unit === plan.symbol && lot.rounding === 'floor' && positive(lot.step) &&
      raw / decimal(lot.step) * decimal(lot.step) === quantity)) return null;
  const factor = BPS + (plan.limitEntry ? 0n : (plan.side === 'long' ? 1n : -1n) * decimal(plan.slippageBps));
  if (decimal(plan.entryPrice) * factor * decimal(leg.added) / (BPS * UNIT) !== decimal(leg.openingNotional)) return null;
  try {
    const expected = scenarioSettlement({...plan, notional:leg.openingNotional});
    const costs = {}, exits = {};
    for (const key of ['takeProfit','stopLoss']) {
      const row = expected[key], recorded = leg.exits?.[key];
      if (!row || !numeric(recorded?.net) || decimal(recorded.net) !== row.net ||
          !numeric(leg.openingFee) || decimal(leg.openingFee) !== -row.entryFee ||
          !numeric(recorded.exitFee) || decimal(recorded.exitFee) !== -row.exitFee ||
          !numeric(recorded.carry) || decimal(recorded.carry) !== -row.carry) return null;
      exits[key] = recorded.net;
      costs[key] = -(row.entryFee + row.exitFee + row.carry);
    }
    return {leg, costs, plan:{...plan, inputValue:leg.added, notional:textAmount(decimal(leg.added)*decimal(plan.entryPrice)/UNIT),
      capture:{...plan.capture,rawQuantity:leg.added},exits}};
  } catch (error) {
    if (!(error instanceof RangeError)) throw error;
    return null;
  }
}

function reversalReceipt(reversal, position, fillQty, recorded) {
  const rows = cashPostings([reversal.oldPosition, position]).filter(row=>row.positionId===reversal.oldPositionId);
  const ids = new Set(reversal.closing.map(e=>JSON.stringify([e.idScope??null,e.id])));
  const cash = rows.filter(r=>r.sourceType==='fill' && ids.has(JSON.stringify([r.idScope??null,r.sourceId])));
  const closed = reversal.closing.reduce((n,e)=>n+decimal(e.quantity),0n);
  const feeRows = cash.filter(r=>r.kind!=='realized');
  const grossRows = cash.filter(r=>r.kind==='realized');
  const total = items => items.length===reversal.closing.length && items.every(r=>!r.reason && numeric(r.usdAmount))
    ? items.reduce((n,r)=>n+decimal(r.usdAmount),0n) : null;
  const fees = total(feeRows), gross = total(grossRows);
  return {closed:pair(recorded ? decimal(recorded.closed) : null,closed),
    opened:pair(recorded ? decimal(recorded.added) : null,fillQty),
    quantity:pair(recorded ? decimal(recorded.quantity) : null,closed+fillQty),
    closingNet:gross==null || fees==null ? null : textAmount(gross+fees),
    plannedClosingNet:recorded?.realized ?? null, fees:fees==null ? null : textAmount(-fees),
    closing:reversal.closing, oldPositionId:reversal.oldPositionId};
}

// "fills" contains only the entry legs of this one verified association.
// An order's filled size never shrinks when the trader later takes profit.
export function compareExecution(position, plan, fills, reversal) {
  const tradeOnly = position.native && position.venue === 'gmtrade';
  const usdSize = position.native && (position.venue === 'jupiter' || tradeOnly);
  let quantity = 0n, value = 0n, entryProduct = 0n, priceActual = null, fees = 0n;
  if (usdSize) {
    // Jupiter reports a USD change, not a base fill. GMTrade SOL has a
    // verified token scale. Never infer BTC/ETH units from index prices.
    const [e] = fills;
    const grouped = tradeOnly
      ? plan.gmSubmission?.fills?.length === fills.length && fills.every(row =>
          row.verifiedReference && row.nativeEntryId && row.order === plan.gmSubmission.order)
      : fills.every(row => row.jupiterSubmit && row.jupiterSubmit === plan.jupiterReceipt?.submit);
    if (!e.nativeEntryId || (fills.length !== 1 && !grouped)) throw new RangeError('Unverified native entry');
    if (tradeOnly) {
      const sized=fills.every(row=>positive(row.quantitySol) && positive(row.executionUsd));
      quantity=sized ? 0n : null;
      fees=position.tradeCostExact!=null ? 0n : null;
      for (const row of fills) {
        value+=decimal(row.afterUsd)-decimal(row.beforeUsd);
        if (sized) {
          quantity+=decimal(row.quantitySol);
          entryProduct+=decimal(row.quantitySol)*decimal(row.executionUsd);
        }
        fees=fees!==null && numeric(row.fees?.order?.valueUsd) ? fees+decimal(row.fees.order.valueUsd) : null;
      }
      priceActual=sized ? entryProduct/quantity : null;
    } else {
      quantity = null;
      value = fills.reduce((n,f)=>n+decimal(f.sizeUsd),0n);
      priceActual = fills.length===1 ? decimal(e.price) : null;
      fees = fills.reduce((n,f)=>n+decimal(f.fee)+decimal(f.borrow),0n);
    }
  } else {
    for (const e of fills) {
      const size = decimal(e.quantity);
      quantity += size;
      value += size * decimal(e.price);
      fees = fees != null && numeric(e.fee) ? fees + decimal(e.fee) : null;
    }
    entryProduct = value;
    priceActual = value / quantity;
    value /= UNIT;
  }
  const isReverse = plan.capture?.purpose === 'reverse';
  const recorded = isReverse && reversal && reversalPlan(plan);
  if (recorded) plan = recorded.plan;
  const mixed = position.events.some(e => e.planId !== plan.id && (e.planId != null && e.planId !== e.reversalCloseFor || ['新規','増玉'].includes(e.action)));
  const allocation = !position.native && position.closedAt != null && (mixed || position.events.some(e=>e.entryAllocations))
    ? planAllocation(position, fills, plan.id) : null;
  const netActual = allocation ? allocation.net : tradeOnly ? position.tradeNetExact : position.netExact;
  const costActual = allocation ? allocation.cost : tradeOnly ? position.tradeCostExact : position.costExact;
  const raw = plan.capture?.rawQuantity ?? plan.inputValue;
  const baseQuantity = isOrderAsset(plan.symbol) && plan.inputUnit === plan.symbol && positive(raw);
  const reverse = isReverse && !recorded;
  const target = !reverse && baseQuantity ? decimal(raw) : null;
  const price = positive(plan.entryPrice) ? decimal(plan.entryPrice) : null;
  let notional = null;
  if (!reverse) {
    if (target != null && price != null) notional = target * price / UNIT;
    else if (plan.inputUnit === 'USD' && positive(raw)) notional = decimal(raw);
    else if (positive(plan.notional)) notional = decimal(plan.notional);
  }
  const report = {
    quantity: pair(target, quantity),
    value: pair(notional, value),
    price: pair(price, priceActual),
    fees: fees == null ? null : textAmount(fees),
    scenarios: [],
    ...(reversal && {reversal:reversalReceipt(reversal,position,quantity,recorded?.leg)}),
    ...(allocation && {allocation:{receipts:allocation.receipts, pending:allocation.pending, closed:allocation.closed,
      net:allocation.net, cost:allocation.cost, averageExit:allocation.averageExit}}),
  };
  if (reverse) report.reason = tr('反転注文は決済分と新規分の予定数量を分離できません。', 'The planned size of a reversal cannot be split between the closing and opening trades.');
  else if (plan.status === 'no-estimate') report.reason = tr('操作時点の試算がありません。', 'No estimate was available when the order button was pressed.');
  else if (position.closedAt == null) report.reason = tr('保有中のため、決済後に純損益を比較できます。', 'This position is open. Net P&L can be compared after it closes.');
  else if (mixed && (!allocation || allocation.pending.length))
    report.reason = tr('別の計画IDまたは未照合の入口を含むため、建玉全体の費用・損益をこの計画に配分できません。', 'This position includes another plan ID or an unmatched entry. Its full costs and P&L cannot be attributed to this plan.');
  else if (!numeric(netActual) || !numeric(costActual))
    report.reason = tr('確定した費用・純損益がありません。', 'Final costs or net P&L are unavailable.');
  else {
    const costs = recorded ? recorded.costs : plannedCosts(plan);
    const exitValue = allocation?.exitProduct ?? (usdSize ? null : closingValue(position, plan, quantity));
    for (const key of ['takeProfit', 'stopLoss']) {
      if (!numeric(plan.exits?.[key])) continue;
      const row = {
        key,
        price: plan[key + 'Price'],
        cost: pair(costs[key], decimal(costActual)),
        net: pair(decimal(plan.exits[key]), decimal(netActual)),
      };
      row.attribution = attribution(plan, row, quantity, target, entryProduct, exitValue);
      report.scenarios.push(row);
    }
    if (!report.scenarios.length) report.reason = tr('保存時の出口試算がありません。', 'No exit estimate was saved.');
  }
  return report;
}
