import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';
import { BPS, decimal, displayValue, numeric, positive, textAmount, UNIT } from './decimal.js';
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

// "fills" contains only the entry legs of this one verified association.
// An order's filled size never shrinks when the trader later takes profit.
export function compareExecution(position, plan, fills) {
  const tradeOnly = position.native && position.venue === 'gmtrade';
  const usdSize = position.native && (position.venue === 'jupiter' || tradeOnly);
  let quantity = 0n, value = 0n, entryProduct = 0n, priceActual = null, fees = 0n;
  if (usdSize) {
    // Jupiter reports a USD change, not a base fill. GMTrade SOL has a
    // verified token scale. Never infer BTC/ETH units from index prices.
    const [e] = fills;
    if (!e.nativeEntryId || (fills.length !== 1 && (tradeOnly || !fills.every(f=>f.jupiterSubmit && f.jupiterSubmit===plan.jupiterReceipt?.submit)))) throw new RangeError('Unverified native entry');
    if (tradeOnly) {
      value = decimal(e.afterUsd) - decimal(e.beforeUsd);
      quantity = positive(e.quantitySol) ? decimal(e.quantitySol) : null;
      priceActual = positive(e.executionUsd) ? decimal(e.executionUsd) : null;
      fees = position.tradeCostExact != null && numeric(e.fees?.order?.valueUsd)
        ? decimal(e.fees.order.valueUsd) : null;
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
  const netActual = tradeOnly ? position.tradeNetExact : position.netExact;
  const costActual = tradeOnly ? position.tradeCostExact : position.costExact;
  const raw = plan.capture?.rawQuantity ?? plan.inputValue;
  const baseQuantity = isOrderAsset(plan.symbol) && plan.inputUnit === plan.symbol && positive(raw);
  const reverse = plan.capture?.purpose === 'reverse';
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
  };
  if (reverse) report.reason = tr('反転注文は決済分と新規分の予定数量を分離できません。', 'The planned size of a reversal cannot be split between the closing and opening trades.');
  else if (plan.status === 'no-estimate') report.reason = tr('操作時点の試算がありません。', 'No estimate was available when the order button was pressed.');
  else if (position.closedAt == null) report.reason = tr('保有中のため、決済後に純損益を比較できます。', 'This position is open. Net P&L can be compared after it closes.');
  else if (position.events.some((e) =>
    e.planId !== plan.id && (e.planId != null || ['新規', '増玉'].includes(e.action))))
    report.reason = tr('別の計画IDまたは未照合の入口を含むため、建玉全体の費用・損益をこの計画に配分できません。', 'This position includes another plan ID or an unmatched entry. Its full costs and P&L cannot be attributed to this plan.');
  else if (!numeric(netActual) || !numeric(costActual))
    report.reason = tr('確定した費用・純損益がありません。', 'Final costs or net P&L are unavailable.');
  else {
    const costs = plannedCosts(plan);
    const exitValue = usdSize ? null : closingValue(position, plan, quantity);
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
