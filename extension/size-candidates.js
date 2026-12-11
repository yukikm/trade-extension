// Local linear USD scenario. All prices, confirmed *additional* depth, the
// post-fill liquidation bound and the remaining daily allowance are assumptions
// supplied by the user. No account lookup, order mutations or external I/O.
import { BPS, UNIT, decimal, textAmount } from './decimal.js';

const read = s => typeof s === 'string' && /^-?\d{1,30}(?:\.\d{1,30})?$/.test(s)
  ? decimal(s, {exact:true}) : null;
const min = (x,y) => x < y ? x : y;
const issued = new WeakSet();
const denominator = UNIT * BPS * BPS;
// Loss and fees round up only at the display boundary (30 decimal places).
const usd = scaled => textAmount((scaled + denominator - 1n) / denominator);

export function sizeCandidates(input) {
  const result = (status, reason, budget = null, limit = null, rows = []) => {
    const report = Object.freeze({status, reason, budget, limit, candidates:Object.freeze(rows)});
    issued.add(report);
    return report;
  };
  const pending = reason => result('pending', reason);
  if (!input || !['long','short'].includes(input.side)) return pending('input');
  const [entry, stop, liquidation, position, loss, daily, fee, slip, depth, step] = [
    input.entry, input.stop, input.liquidation, input.position, input.lossBudget,
    input.dailyRemaining, input.feeBps, input.slippageBps, input.liquidity, input.step,
  ].map(read);
  if (!(entry > 0n) || position === null || loss === null || loss < 0n || daily === null ||
      fee === null || fee < 0n || fee >= BPS || slip === null || slip < 0n || slip >= BPS ||
      depth === null || depth < 0n || !(step > 0n)) return pending('input');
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
  const heldFees = held * closePrice * fee;
  const reserved = held * sign * (entry * BPS - closePrice) * BPS + heldFees;
  const remaining = budget * denominator - reserved;
  if (remaining <= 0n) return wait('heldRisk');
  const feesPerUnit = (openPrice + closePrice) * fee;
  const lossPerUnit = sign * (openPrice - closePrice) * BPS + feesPerUnit;
  const byBudget = remaining / lossPerUnit / step;
  const byDepth = depth / step;
  const lots = min(byBudget, byDepth);
  if (!lots) return wait('belowStep');

  function candidate(id, count) {
    const quantity = step * count;
    return Object.freeze({id, quantity:textAmount(quantity), notional:textAmount(entry * quantity, 60),
      loss:usd(reserved + quantity * lossPerUnit), fees:usd(heldFees + quantity * feesPerUnit)});
  }
  const rows = lots === 1n ? [candidate('small', 1n)] :
    [candidate('small', lots / 2n), candidate('large', lots)];
  return result('ready', byDepth < byBudget ? 'liquidity' : 'budget',
    textAmount(budget), textAmount(lots * step), rows);
}

// Resolve only an ID, never amounts or limits supplied in a response.
// The caller must also match its current input revision before resolving.
export function resolveSizeCandidate(report, id) {
  if (!issued.has(report)) return null;
  if (id === 'pending' || id === 'wait') return Object.freeze({id});
  return report.candidates.find(row => row.id === id) ?? null;
}
