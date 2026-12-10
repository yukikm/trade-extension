import { tr } from './i18n.js';
import { decimal, numeric, textAmount } from './decimal.js';
import { exitSettlement } from './exit-reference.js';
import { actualExitUsd, bulkReversalFees, heldExit, indexExitBars, replayExit, validExitSettings } from './exit-replay.js';

// Use only the intersection of evaluable positions. A longer hold must not
// silently drop recent trades from its own totals while keeping them in others.
function summarize(cohort, scenario) {
  const count = cohort.length;
  let total = 0n, difference = 0n, wins = 0, losses = 0, improved = 0, worsened = 0;
  const amounts = [];
  for (const { results } of cohort) {
    const actual = decimal(results[0].actualNetExact);
    const net = scenario == null ? actual : decimal(results[scenario].netExact);
    amounts.push(net);
    total += net;
    difference += net - actual;
    if (net > 0n) wins++;
    if (net < 0n) losses++;
    if (net > actual) improved++;
    if (net < actual) worsened++;
  }
  amounts.sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  const tailCount = Math.ceil(count / 10);
  const tail = amounts.slice(0, tailCount).reduce((sum, v) => sum + v, 0n);
  return {
    count, wins, losses, improved, worsened,
    total: count ? textAmount(total) : null,
    mean: count ? textAmount(total / BigInt(count)) : null,
    tailMean: count ? textAmount(tail / BigInt(tailCount)) : null,
    difference: count && scenario != null ? textAmount(difference) : null,
  };
}

export function compareExits({
  positions, venue, asOf = Date.now(), minutes, feeBps, slippageBps, carryBpsPerHour, marketFor, costSchedule, reversalFees,
}) {
  const settings = { feeBps, slippageBps, carryBpsPerHour };
  if (!Array.isArray(minutes) || !minutes.length || new Set(minutes).size !== minutes.length ||
      !minutes.every((holdMinutes) => validExitSettings({ ...settings, holdMinutes })))
    throw new RangeError(tr('保有時間は重複のない正の5分単位で指定し、費用の設定を確認してください。', 'Use distinct holding times in positive 5-minute increments and check the costs.'));
  const indexes = new Map();
  if (costSchedule && !reversalFees) reversalFees = bulkReversalFees(positions);
  const rows = positions.map((position) => {
    const market = marketFor(position);
    const settlement = exitSettlement(position);
    const missingSettlement = !numeric(settlement.netExact) || !numeric(settlement.costExact);
    const actualNetExact = costSchedule && !market ? null : actualExitUsd(position, costSchedule, market?.symbol) ?? null;
    if (!market || (missingSettlement && !costSchedule)) {
      const reason = missingSettlement ? tr('実際の純損益・費用を確認できません。', 'Actual net P&L or costs are unavailable.') : tr('建玉に対応する取引所・銘柄の先物足がありません。', 'No perp trade candles are available for this exchange and market.');
      return { position, actualNetExact, eligible: false, results: minutes.map(() => heldExit(reason)) };
    }
    if (!indexes.has(market)) indexes.set(market, indexExitBars(market.perp, asOf));
    const bars = indexes.get(market);
    const results = minutes.map((holdMinutes) => replayExit({
      position, venue, asOf, holdMinutes, symbol: market.symbol, priceBasis: market.priceBasis, bars, costSchedule, reversalFees, actualNetExact, ...settings,
    }));
    return { position, results, actualNetExact, eligible: numeric(actualNetExact) && results.every(result => result.status === 'reference') };
  });
  const cohort = rows.filter((row) => row.eligible);
  return {
    rows,
    common: cohort.length,
    actual: summarize(cohort),
    scenarios: minutes.map((_, index) => summarize(cohort, index)),
  };
}
