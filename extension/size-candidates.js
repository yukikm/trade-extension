// Local linear USD scenario. All prices, confirmed *additional* depth, the
// post-fill liquidation bound and the remaining daily allowance are assumptions
// supplied by the user. No account lookup, order mutations or external I/O.
import { BPS, UNIT, decimal, textAmount } from './decimal.js';

const read = s => typeof s === 'string' && /^-?\d{1,30}(?:\.\d{1,30})?$/.test(s)
  ? decimal(s, {exact:true}) : null;
const min = (x,y) => x < y ? x : y;
const issued = new WeakSet();
// Keep the minutes-to-hours division exact until the lot count is known.
const denominator = UNIT * BPS * BPS * 60n;
// Loss and fees round up only at the display boundary (30 decimal places).
const usd = scaled => textAmount((scaled + denominator - 1n) / denominator);

// Preserve decimal digits that the chart's binary price cannot represent.
// A conflicting or malformed source must not silently fall back to the chart.
export function sizeEntry(candle, displayed) {
  if (!candle || !Number.isFinite(displayed) || displayed <= 0 || Number(candle.close) !== displayed) return null;
  const exact = candle.closeExact === undefined ? String(candle.close) : candle.closeExact;
  return read(exact) > 0n && Number(exact) === displayed ? exact : null;
}

export function sizeCandidates(input) {
  const result = (status, reason, budget = null, limit = null, rows = []) => {
    const report = Object.freeze({status, reason, budget, limit, candidates:Object.freeze(rows)});
    issued.add(report);
    return report;
  };
  const pending = reason => result('pending', reason);
  if (!input || !['long','short'].includes(input.side)) return pending('input');
  const [entry, stop, liquidation, position, loss, daily, fee, slip, depth, step, carry] = [
    input.entry, input.stop, input.liquidation, input.position, input.lossBudget,
    input.dailyRemaining, input.feeBps, input.slippageBps, input.liquidity, input.step, input.carryBpsPerHour,
  ].map(read);
  if (!(entry > 0n) || position === null || loss === null || loss < 0n || daily === null ||
      fee === null || fee < 0n || fee >= BPS || slip === null || slip < 0n || slip >= BPS ||
      depth === null || depth < 0n || !(step > 0n) || carry === null || carry < 0n ||
      !Number.isSafeInteger(input.holdMinutes) || input.holdMinutes <= 0) return pending('input');
  const sign = input.side === 'long' ? 1n : -1n;
  const held = sign * position;
  if (held < 0n) return pending('reversal');
  if (held % step !== 0n) return pending('positionStep');
  if (!(stop > 0n) || sign * (entry - stop) <= 0n) return pending('stop');
  const openPrice = entry * (BPS + sign * slip);
  const closePrice = stop * (BPS - sign * slip);
  if (!(liquidation > 0n) || sign * (closePrice - liquidation * BPS) <= 0n)
    return pending('liquidation');
  const budget = min(loss, daily);
  const wait = reason => result('wait', reason, textAmount(budget > 0n ? budget : 0n), '0');
  if (budget <= 0n) return wait('noBudget');
  if (depth < step) return wait('noLiquidity');

  // Existing exposure is marked at the current reference. Its entry costs
  // are sunk. Reserve the adverse move, exit slippage and exit fee once.
  // Carry is charged for the full chosen horizon on both current and new
  // reference notional, matching the linear USD scenario's carry basis.
  const carryPerUnit = entry * carry * BigInt(input.holdMinutes) * BPS;
  const heldFees = held * closePrice * fee * 60n;
  const reserved = held * (sign * (entry * BPS - closePrice) * BPS * 60n + carryPerUnit) + heldFees;
  const remaining = budget * denominator - reserved;
  if (remaining <= 0n) return wait('heldRisk');
  const feesPerUnit = (openPrice + closePrice) * fee * 60n;
  const lossPerUnit = sign * (openPrice - closePrice) * BPS * 60n + feesPerUnit + carryPerUnit;
  const byBudget = remaining / lossPerUnit / step;
  const byDepth = depth / step;
  const lots = min(byBudget, byDepth);
  if (!lots) return wait('belowStep');

  function candidate(id, count) {
    const quantity = step * count;
    const loss = usd(reserved + quantity * lossPerUnit);
    return Object.freeze({id, quantity:textAmount(quantity), notional:textAmount(entry * quantity, 60),
      loss, remaining:textAmount(budget - decimal(loss)), carry:usd((held + quantity) * carryPerUnit),
      fees:usd(heldFees + quantity * feesPerUnit)});
  }
  const rows = lots === 1n ? [candidate('small', 1n)] :
    [candidate('small', lots / 2n), candidate('large', lots)];
  return result('ready', byDepth < byBudget ? 'liquidity' : 'budget',
    textAmount(budget), textAmount(lots * step), rows);
}

// No amounts leave the device. The public fee and private budget/loss
// signs are encoded separately by the assistance contract.
export function sizeEvidence(report, feeInput) {
  if (!issued.has(report) || !report.candidates.length) return null;
  const remaining = decimal(report.candidates.at(-1).remaining);
  return {budget_remaining:report.budget, fee_input:feeInput, small_loss:report.candidates[0].loss,
    candidateCount:report.candidates.length, limitReason:report.reason,
    upperBuffer:remaining === 0n ? 'none' : 10n * remaining < decimal(report.budget) ? 'below_10pct' : 'at_least_10pct'};
}

// Resolve only an ID, never amounts or limits supplied in a response.
// The caller must also match its current input revision before resolving.
export function resolveSizeCandidate(report, id) {
  if (!issued.has(report)) return null;
  if (id === 'pending' || id === 'wait') return Object.freeze({id});
  return report.candidates.find(row => row.id === id) ?? null;
}
