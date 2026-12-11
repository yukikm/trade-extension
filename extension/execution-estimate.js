// Reprice the same historical signals at their recorded times. Work in
// quote USD at entry and close exactly that much base, not the original USD.
import { BPS, UNIT, decimal, textAmount, positive, numeric } from './decimal.js';
import { receiptOutcome } from './execution-receipts.js';
import { historicalCosts, quoteCurrency } from './historical-costs.js';
import { orderWindowOutcome } from './execution-orders.js';
import { isOrderAsset } from './markets.js';

const BAR = 300_000;
const PERCENT = 100n * UNIT;
const abs = n => n < 0n ? -n : n;
const avg = (total, n) => n ? textAmount(total / BigInt(n)) : null;

// Preserve the fractional last level through both book walks. The numerator
// represents base units scaled by UNIT and multiplied by the denominator.
function enter(levels, size) {
  let remaining = size * UNIT, base = 0n;
  for (const [price, qty] of levels) {
    if (remaining <= price * qty) return { num:base * price + remaining, den:price };
    base += qty;
    remaining -= price * qty;
  }
}
function close(levels, {num, den}) {
  let amount = 0n, left = num;
  for (const [price, qty] of levels) {
    const sold = left < qty * den ? left : qty * den;
    amount += sold * price;
    left -= sold;
    if (!left) return amount / (den * UNIT);
  }
}

function outcome(rows, signal, model, size) {
  const {entryTime, exitTime} = signal;
  const entry = rows.get(entryTime);
  if (!entry?.bids || !entry.asks) return {error:'missing'};
  const base = enter(model.buy ? entry.asks : entry.bids, size);
  if (!base) return {error:'depth'};
  let liquidation = false, settledAt = exitTime;
  // The stress model spends the specified isolated margin on the first
  // breached mark bar. It does not predict the venue's liquidation engine.
  const threshold = size * UNIT * base.den * (PERCENT - model.sign * model.loss);
  for (let at = entryTime; at < exitTime; at += BAR) {
    const tick = rows.get(at);
    if (!tick || tick.markLow == null || tick.markHigh == null) return {error:'missing'};
    const mark = decimal(model.buy ? tick.markLow : tick.markHigh);
    if (model.sign * (mark * base.num * PERCENT - threshold) <= 0n) {
      liquidation = true;
      settledAt = at + BAR;
      break;
    }
  }
  let proceeds;
  if (liquidation) proceeds = size * (PERCENT - model.sign * model.loss) / PERCENT;
  else {
    const exit = rows.get(exitTime);
    if (!exit?.bids || !exit.asks) return {error:'missing'};
    proceeds = close(model.buy ? exit.bids : exit.asks, base);
    if (proceeds == null) return {error:'depth'};
  }
  const gross = model.sign * (proceeds - size);
  if (model.costSchedule) {
    const quantity = base.num / base.den;
    const { venue, symbol, side } = model;
    const { lines, ...cost } = historicalCosts(model.costSchedule, { venue, symbol, side,
      entries: [{ time: entryTime, usd: size, quantity }], exitTime: settledAt, exitValue: proceeds, gross });
    // Keep the exact valuation inputs for both the current view and the saved
    // plan. Sizes can close at different times under the liquidation model.
    cost.inputs = { venue, symbol, side, usd: textAmount(size), quantity: textAmount(quantity),
      exitValue: textAmount(proceeds) };
    cost.exitTime = settledAt;
    return cost.net == null ? { error:'cost', cost } : { net:decimal(cost.net), liquidation, settledAt, cost };
  }
  const fees = (size * model.fee / BPS) + (proceeds * model.fee / BPS);
  const carry = size * model.carry * BigInt(settledAt - entryTime) / (3_600_000n * BPS);
  return {net:gross - fees - carry, liquidation, settledAt};
}

export const defaultScreen = Object.freeze({minCount:30, maxMissingPct:10, maxGapBps:100, lossPct:10});

export function executionEstimate(sim, draft, evidence, {venue,symbol,asOf,mode,costSchedule}, screen = defaultScreen) {
  // A single rounded digit can incorrectly make the final level fillable.
  const sizes = [draft.notional, draft.compareNotional].map(
    value => positive(value) ? decimal(value, {exact:true}) : null
  );
  if (!evidence || evidence.venue !== venue || evidence.symbol !== symbol || !isOrderAsset(symbol) ||
      (mode === 'demo') !== (evidence.synthetic === true) || !Number.isSafeInteger(asOf) ||
      !['long','short'].includes(draft.side) || sizes.some(n => !n) ||
      ![draft.feeBps,draft.carryBpsPerHour].every(n => Number.isFinite(n) && n >= 0 && n <= 100) ||
      !Number.isSafeInteger(screen.minCount) || screen.minCount < 2 || screen.minCount > 100000 ||
      !Number.isFinite(screen.maxMissingPct) || screen.maxMissingPct < 0 || screen.maxMissingPct > 100 ||
      !Number.isFinite(screen.maxGapBps) || screen.maxGapBps < 0 || screen.maxGapBps > 10000 ||
      !Number.isFinite(screen.lossPct) || screen.lossPct < 0.01 || screen.lossPct >= 100) return null;
  const schedule = !evidence.windows && !evidence.orders && mode !== 'demo' ? costSchedule : null;
  // Historical costs accept USD notionals and gross cash flows.
  if (schedule && evidence.automatic && evidence.quote !== 'USD') return null;
  const model = {venue, symbol, side:draft.side, costSchedule:schedule, buy:draft.side === 'long', sign:draft.side === 'long' ? 1n : -1n,
    fee:decimal(draft.feeBps), carry:decimal(draft.carryBpsPerHour), loss:decimal(screen.lossPct)};
  const stats = [0,1].map(() => ({total:0n, early:0n, late:0n, liquidations:0}));
  let count=0, earlier=0, later=0, depth=0, missing=0;
  let excluded=0, unknownCost=0, unverifiedFx=0, volumeConflict=0;
  const states=[0,1].map(()=>({filled:0,partial:0,unfilled:0}));
  const orderCases = [], costCases = [];
  let missingCosts = 0;
  let heldUntil = -Infinity, overlaps = false;
  // A reference candle's unavailable fee or FX does not by itself exclude the
  // book calculation: its traded quantity and settlement time can differ.
  const bookCandidates = schedule ? sim.costEvidence ?? sim.cases : sim.cases;
  const candidates = evidence.windows ? sim.orderSignals ?? sim.cases :
    evidence.orders ? sim.receiptCases ?? sim.cases : bookCandidates;
  for (const c of candidates) {
    if (!Number.isSafeInteger(c.entryTime) || !Number.isSafeInteger(c.exitTime) ||
        c.entryTime % BAR || c.exitTime % BAR || c.entryTime <= c.time || c.exitTime <= c.entryTime ||
        (evidence.windows ? c.entryTime > asOf : c.exitTime + BAR > asOf) || c.exitTime - c.entryTime > 86_400_000) {
      missing++;
      excluded++;
      if (evidence.windows) orderCases.push({time:c.time, entryTime:c.entryTime, exitTime:c.exitTime,
        matched:false,orders:sizes.map(() => ({state:'unknown',reason:'order_pending'}))});
      continue;
    }
    const pair = sizes.map(size => evidence.windows ? orderWindowOutcome(evidence,c,size,model.buy,asOf) :
      evidence.orders ? receiptOutcome(evidence.orders,c,model,size,asOf,sim.zeroTradeBars) :
      outcome(evidence.rows,c,model,size));
    for (const [i,x] of pair.entries()) if (x.state) states[i][x.state]++;
    if (evidence.windows) orderCases.push({time:c.time,entryTime:c.entryTime,exitTime:c.exitTime,
      matched:pair.every(value => !value.error),orders:pair.map(value => value.detail)});
    if (schedule && pair.some(x => x.cost)) costCases.push({time:c.time, entryTime:c.entryTime, exitTime:c.exitTime,
      current:pair[0].cost ?? null, comparison:pair[1].cost ?? null});
    if (pair.some(x => x.error)) {
      excluded++;
      if (evidence.orders) {
        if (pair.some(x => x.error === 'volumeConflict')) volumeConflict++;
        if (pair.some(x => x.error === 'fx')) unverifiedFx++;
        if (pair.some(x => x.error === 'unknownCost')) unknownCost++;
        if (pair.some(x => x.error === 'missing')) missing++;
      } else if (pair.some(x => x.error === 'depth')) depth++;
      else if (pair.some(x => x.error === 'cost')) missingCosts++;
      else missing++;
      continue;
    }
    // Replay emits entries in chronological order. Only matched positions
    // count, and liquidation can shorten the holding period for either size.
    if (c.entryTime < heldUntil) overlaps = true;
    heldUntil = Math.max(heldUntil, pair[0].settledAt, pair[1].settledAt);
    const early = c.exitTime + BAR <= sim.period.holdoutStart;
    const late = c.time >= sim.period.holdoutStart;
    count++;
    if (early) earlier++;
    if (late) later++;
    pair.forEach((x,i) => {
      stats[i].total += x.net;
      if (x.liquidation) stats[i].liquidations++;
      if (early) stats[i].early += x.net;
      if (late) stats[i].late += x.net;
    });
  }
  const universe = sim.signals + sim.missingSpot;
  const reasons = [];
  if (count < screen.minCount) reasons.push('sample');
  if (!earlier || !later) reasons.push('split');
  if (!universe || BigInt(universe-count)*PERCENT > BigInt(universe)*decimal(screen.maxMissingPct))
    reasons.push('coverage');
  const estimates = stats.map(({total,early,late,liquidations}, i) => {
    let gapBps = null;
    if (earlier && later) {
      const distance = abs(early * BigInt(later) - late * BigInt(earlier));
      const denominator = sizes[i] * BigInt(earlier) * BigInt(later);
      gapBps = textAmount(distance * BPS / denominator);
      if (distance * BPS > decimal(screen.maxGapBps)*denominator && !reasons.includes('gap')) reasons.push('gap');
    }
    return {mean:avg(total,count), early:avg(early,earlier), late:avg(late,later), gapBps, liquidations};
  });
  // Imported price ratios can exceed the display range even when every
  // individual price is finite. Don't call an unreadable result an estimate.
  if (estimates.some(s => [s.mean,s.early,s.late,s.gapBps].some(v => v != null && !numeric(v))))
    reasons.push('range');
  return { version:evidence.windows ? 2 : 1,
    ...(evidence.orders && {basis:'order-receipts',unknownCost,volumeConflict,states,excluded,
      ...(quoteCurrency(venue) !== 'USD' && {quote:quoteCurrency(venue)}), ...(unverifiedFx && {unverifiedFx})}),
    costBasis:evidence.windows || evidence.orders ? 'order' : schedule ? 'schedule' : 'manual',
    ...(schedule && {costSource:schedule.source, costScope:schedule.scope, costCases, missingCosts}),
    ...(evidence.windows && {orderCases,quote:evidence.quote,symbol,signals:sim.signals}),
    ...(evidence.automatic && {automatic:true,quote:evidence.quote}),
    source:evidence.source, synthetic:mode === 'demo', screen:{...screen},
    notional:String(draft.notional), compareNotional:String(draft.compareNotional),
    count, earlier, later, universe, depth, missing, overlaps, reasons, status:reasons.length ? 'held' : 'conditional', estimates };
}
