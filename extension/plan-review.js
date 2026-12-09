import { decimal, displayValue, numeric, positive, textAmount, UNIT } from './decimal.js';
import { entryNotional, scenarioSettlement } from './analysis.js';

// Keep the saved net estimates authoritative. Only reconstruct their cost
// breakdown if all inputs survive and reproduce that version's result.
function plannedCosts(plan) {
  if (![plan.feeBps, plan.slippageBps, plan.carryBpsPerHour].every(numeric) ||
      !Number.isSafeInteger(plan.holdMinutes) || !positive(plan.notional)) return {};
  try {
    const amounts = scenarioSettlement({
      ...plan,
      notional: entryNotional(plan.notional, plan.inputUnit, plan.side, plan.slippageBps),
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

// "fills" contains only the entry legs of this one verified association.
// An order's filled size never shrinks when the trader later takes profit.
export function compareExecution(position, plan, fills) {
  let quantity = 0n, value = 0n, fees = 0n;
  for (const e of fills) {
    const size = decimal(e.quantity);
    quantity += size;
    value += size * decimal(e.price);
    fees += decimal(e.fee);
  }
  const raw = plan.capture?.rawQuantity ?? plan.inputValue;
  const sol = plan.inputUnit === 'SOL' && positive(raw);
  const reverse = plan.capture?.purpose === 'reverse';
  const target = !reverse && sol ? decimal(raw) : null;
  const price = positive(plan.entryPrice) ? decimal(plan.entryPrice) : null;
  let notional = null;
  if (!reverse) {
    if (target != null && price != null) notional = target * price / UNIT;
    else if (plan.inputUnit === 'USD' && positive(raw)) notional = decimal(raw);
    else if (positive(plan.notional)) notional = decimal(plan.notional);
  }
  const report = {
    quantity: pair(target, quantity),
    value: pair(notional, value / UNIT),
    price: pair(price, value / quantity),
    fees: textAmount(fees),
    scenarios: [],
  };
  if (reverse) report.reason = '反転注文は決済分と新規分の予定数量を分離できません。';
  else if (plan.status === 'no-estimate') report.reason = '操作時点の試算がありません。';
  else if (position.closedAt == null) report.reason = '保有中のため、決済後に純損益を比較できます。';
  else if (position.events.some((e) =>
    e.planId !== plan.id && (e.planId != null || ['新規', '増玉'].includes(e.action))))
    report.reason = '別の計画IDまたは未照合の入口を含むため、建玉全体の費用・損益をこの計画に配分できません。';
  else if (!numeric(position.netExact) || !numeric(position.costExact))
    report.reason = '確定した費用・純損益がありません。';
  else {
    const costs = plannedCosts(plan);
    for (const key of ['takeProfit', 'stopLoss']) {
      if (!numeric(plan.exits?.[key])) continue;
      report.scenarios.push({
        key,
        price: plan[key + 'Price'],
        cost: pair(costs[key], decimal(position.costExact)),
        net: pair(decimal(plan.exits[key]), decimal(position.netExact)),
      });
    }
    if (!report.scenarios.length) report.reason = '保存時の出口試算がありません。';
  }
  return report;
}
