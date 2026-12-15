import { replay } from './analysis.js';
import { tr } from './i18n.js';
import { chartBar, matchChartBar, matchChartSelection, simulationBar } from './live-chart.js';
import { loadChartMinute, loadMarket } from './market.js';
import { replaySummary } from './replay-summary.js';
import { isScheduledSignal } from './replay-signal.js';

// The unlinked candle and its dashboard use the same reference: the latest
// closed five-minute spot candle as of the selection. A linked order keeps
// its own signal and sizing. Never expose the underlying account or draft.
const defaults = {
  side: 'long', notional: 1000, compareNotional: 500, signalMode: 'similar',
  thresholdPct: 0.5, holdMinutes: 15, feeBps: 3.5, slippageBps: 2,
  carryBpsPerHour: 0, targetPct: 2, stopPct: 1, exitMode: 'time',
};

export function replayTerms(draft) {
  return Object.fromEntries(Object.keys(defaults).map(key => [key, draft[key]]));
}

function averages({ wins, mean, winMean, lossMean, worstDecileMean }) {
  return { wins, mean, winMean, lossMean, worstDecileMean };
}

export async function candleReplay({ venue, symbol, side }, raw, { now = Date.now(), fetcher, readDraft, signal } = {}) {
  const bar = chartBar(venue, raw, now, symbol);
  if (!bar) throw Error(tr('選択した市場の確定足を確認できません。', 'Cannot verify the selected closed candle.'));
  const asOf = bar.start + bar.minutes * 60_000;
  // Reject stale orders before public requests and check the same receipt
  // after the network wait. Never fall back to defaults for a linked order.
  if (readDraft) await readDraft();
  signal?.throwIfAborted();
  if (bar.minutes === 1) {
    const minute = await loadChartMinute(venue, bar.start, { now, symbol, fetcher });
    matchChartBar(bar, minute);
  }
  // The preview already queried relative volume for the native timeframe.
  // The backtest only needs the three-day 5m window, even for a daily bar.
  const data = await loadMarket(venue, { now, symbol, fetcher, endTime: asOf, allowPerpOnly: true });
  if (bar.minutes !== 1) await matchChartSelection(bar, data, fetcher);
  signal?.throwIfAborted();
  if (simulationBar(bar, data.perp) == null)
    throw Error(tr('選択時点で試算に使える確定5分足がありません。', 'No closed 5-minute candle is available at the selected time.'));
  const terms = readDraft ? replayTerms(await readDraft()) : { ...defaults, side: side ?? defaults.side };
  if (data.historyError && !(data.spotUnavailable && isScheduledSignal(terms.signalMode))) throw Error(data.historyError);
  signal?.throwIfAborted();
  const sim = replay({ ...terms, venue, symbol, asOf, priceBasis: data.priceBasis, spot: data.spot, perp: data.perp });
  return {
    ok: true, asOf, terms, results: replaySummary(sim), current: averages(sim.current),
    comparison: averages(sim.comparison), historyReason: sim.reason, assumptions: sim.assumptions,
    usdAssumption: data.usdAssumption, priceBasis: data.priceBasis,
  };
}
