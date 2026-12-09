import { tr } from './i18n.js';
import { chartBar, matchChartBar, matchChartSelection } from './live-chart.js';
import { loadChartMinute, loadMarket } from './market.js';
import { priceIndex } from './analysis.js';

const step = 300_000;
const isOracle = venue => venue === 'jupiter' || venue === 'gmtrade';
const validBasis = basis => basis == null || ['published', 'observed', 'assumed'].includes(basis);

export function currentCandleWindow(data, venue, now) {
  return typeof venue === 'string' && data?.exchange === venue && data.symbol === 'SOL' && data.mode === 'live' &&
    data.priceBasis === (isOracle(venue) ? 'oracle' : 'trade') && !data.historyError && validBasis(data.availabilityBasis) &&
    (data.intervalMs ?? step) === step && data.until === now - now % step &&
    Array.isArray(data.spot) && Array.isArray(data.perp);
}

function cachedMatch(data, venue, bar, now) {
  if (!currentCandleWindow(data, venue, now)) return null;
  const width = bar.minutes * 60_000;
  const end = bar.start + width;
  // The worker's three-day series may contain revisions and later candles.
  // Restrict both series to the exact inputs available at the selected close.
  function interval(rows, from, oracle = false) {
    const index = priceIndex(rows.filter(b => b.time >= from && b.time < end), end);
    const result = [];
    for (let t = from; t < end; t += step) {
      const b = index.get(t);
      if (!b || b.availableAt !== t + step || (b.isFinal != null && b.isFinal !== true) || !validBasis(b.availabilityBasis) ||
          (!oracle && !(Number.isFinite(b.volume) && b.volume > 0))) continue;
      result.push(b);
    }
    return result;
  }
  const spot = interval(data.spot, bar.start - 12 * width);
  const perp = interval(data.perp, bar.start - (venue === 'phoenix' ? step : 0), isOracle(venue));
  // Never let Pacifica's direct interval fallback turn a cache probe into a request.
  const match = matchChartBar(bar, { exchange: venue, spot, perp });
  return match.spot && Number.isFinite(match.volumeRatio) ? match : null;
}

// Revalidate the isolated panel's selection before any network request. The
// native chart identifies the interval, never the source of the market data.
export async function clickCandle(venue, raw, { now = Date.now(), fetcher = globalThis.fetch, readCache } = {}) {
  const bar = typeof venue === 'string' && Number.isSafeInteger(now) && chartBar(venue, raw, now);
  if (!bar) throw Error(tr('選択したSOLの確定足を確認できません。', 'Cannot verify the selected closed SOL candle.'));
  const oracle = isOracle(venue);
  if (bar.minutes !== 1 && readCache) {
    try {
      const match = cachedMatch(await readCache(venue), venue, bar, now);
      if (match) return { ...match, oracle };
    } catch { /* A missing or conflicting cache entry needs an independent read. */ }
  }

  // Use the selected close as the cutoff even when the exchange includes
  // newer rows. A missing spot feed must not hide a verified venue candle.
  const end = bar.start + bar.minutes * 60_000;
  const data = bar.minutes === 1
    ? await loadChartMinute(venue, bar.start, { now: end, fetcher })
    : await loadMarket(venue, { now: end, fetcher, chartMinutes: bar.minutes, chartOnly: true, allowPerpOnly: true });
  const match = await matchChartSelection(bar, data, fetcher);
  if (!oracle && match.perp.volume === 0)
    throw Error(tr('選択した足に約定がありません。', 'The selected candle has no trades.'));
  return { ...match, oracle, ...(data.spotError && { spotError: data.spotError }) };
}
