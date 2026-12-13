import { publicMarketFetch } from './public-market-reads.js';
import { capturePanelMarket } from './fundamentals-market.js';
import { tr } from './i18n.js';
import { chartBar, matchChartBar, matchChartSelection } from './live-chart.js';
import { loadChartMinute, loadMarket } from './market.js';
import { priceIndex } from './analysis.js';

const step = 300_000;
const isOracle = venue => venue === 'jupiter' || venue === 'gmtrade';
const validBasis = basis => basis == null || ['published', 'observed', 'assumed'].includes(basis);

export function currentCandleWindow(data, venue, now, symbol = 'SOL') {
  return typeof venue === 'string' && data?.exchange === venue && data.symbol === symbol && data.mode === 'live' &&
    data.priceBasis === (isOracle(venue) ? 'oracle' : 'trade') && !data.historyError && validBasis(data.availabilityBasis) &&
    (data.intervalMs ?? step) === step && data.until === now - now % step &&
    Array.isArray(data.spot) && Array.isArray(data.perp);
}

function cachedMatch(data, venue, bar, now, symbol) {
  if (!currentCandleWindow(data, venue, now, symbol)) return null;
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
  const input = { exchange: venue, spot, perp, spotSpec:data.spotSpec };
  const match = matchChartBar(bar, input);
  return match.spot && Number.isFinite(match.volumeRatio) ? { match, input } : null;
}

// Revalidate the isolated panel's selection before any network request. The
// native chart identifies the interval, never the source of the market data.
export async function clickCandle(venue, raw, { now = Date.now(), fetcher = publicMarketFetch, readCache, symbol = 'SOL', tabId, documentId } = {}) {
  const bar = typeof venue === 'string' && Number.isSafeInteger(now) && chartBar(venue, raw, now, symbol);
  if (!bar) throw Error(tr('選択した市場の確定足を確認できません。', 'Cannot verify the selected closed candle.'));
  const oracle = isOracle(venue);
  const capture = capturePanelMarket({ kind:'candle', venue, asset:symbol, start:bar.start, minutes:bar.minutes }, tabId, documentId);
  if (bar.minutes !== 1 && readCache) {
    try {
      const cached = await readCache(venue, symbol);
      const verified = cachedMatch(cached, venue, bar, now, symbol);
      if (verified) return { ...verified.match, oracle, spotSource:cached.spotSpec?.label, retrievedAt: cached.retrievedAt,
        ...capture(verified.input, cached.retrievedAt) };
    } catch { /* A missing or conflicting cache entry needs an independent read. */ }
  }

  // Use the selected close as the cutoff even when the exchange includes
  // newer rows. A missing spot feed must not hide a verified venue candle.
  const end = bar.start + bar.minutes * 60_000;
  const data = bar.minutes === 1
    ? await loadChartMinute(venue, bar.start, { now: end, symbol, fetcher })
    : await loadMarket(venue, { now: end, symbol, fetcher, chartMinutes: bar.minutes, chartOnly: true, allowPerpOnly: true });
  const match = await matchChartSelection(bar, data, fetcher);
  return { ...match, oracle, spotSource:data.spotSpec?.label, gaps: data.gaps, retrievedAt: data.retrievedAt,
    ...capture(data, data.retrievedAt, match.perp), ...(data.spotError && { spotError: data.spotError }) };
}
