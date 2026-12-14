import { publicMarketFetch, scopedMarketFetch } from './public-market-reads.js';
import { capturePanelMarket } from './fundamentals-market.js';
import { candleCoverage } from './market-coverage.js';
import { candleContext, priceIndex } from './analysis.js';
import { formatVolumeRatio } from './spot-regime.js';
import { summarizeMarket } from './click-market.js';
import { loadRecentPerp, loadSpotWindow } from './market.js';
import { commentaryInput, requestCommentary } from './market-details.js';
import { poolLabels } from './review-markets.js';
import { loadVenueMetrics } from './venue-metrics.js';
import { fetchTicker } from './live-worker.js';
import { tr } from './i18n.js';

const BAR = 300_000;
const failure = result => result.status === 'rejected' && result.reason?.status === 429 ? 'limited' : 'unavailable';

// The content script receives only public display values. A short-lived worker
// receipt binds the explicit commentary request to the numbers the user saw.
export function createMarketOverview({ permitted, clock = Date.now, fetcher = publicMarketFetch }) {
  const previews = new Map(), quotes = new Map();
  async function read(tabId, documentId, venue, symbol, signal, brief = false) {
    const selectedFetch = scopedMarketFetch(fetcher, signal);
    const receipt = { documentId, venue, symbol };
    previews.set(tabId, receipt);
    const now = clock(), end = now - now % BAR, start = end - BAR;
    const capture = capturePanelMarket({ kind:'overview', venue, asset:symbol, start, minutes:5 }, tabId, documentId);
    const oracle = ['jupiter', 'gmtrade'].includes(venue);
    // BULK and GMTrade publish the quote and other metrics at the same URL.
    // Both readers validate independent fields of the same public observation.
    const requests = new Map();
    async function snapshotGet(url, options) {
      if (!requests.has(url)) requests.set(url, selectedFetch(url, options));
      return (await requests.get(url)).clone();
    }
    const [perpRead, spotRead, tick, metrics, permission] = await Promise.allSettled([
      loadRecentPerp(venue, symbol, { now, fetcher: selectedFetch }),
      loadSpotWindow(end, { now, fetcher: selectedFetch, asset: symbol, count: 13 }),
      ...(brief ? [] : [fetchTicker(venue, symbol, snapshotGet, clock),
        loadVenueMetrics(venue, { symbol, fetcher: snapshotGet }), permitted()]),
    ]);
    signal?.throwIfAborted();
    const market = summarizeMarket(perpRead.value, end, oracle);
    const perp = market ? priceIndex(perpRead.value, end).get(start, end) : null;
    const spotBars = spotRead.value || [];
    const spot = priceIndex(spotBars, end).get(start, end);
    const context = candleContext({ spot: spotBars, perp: perp ? [perp] : [], venue, time: start, asOf: end });
    if (brief) return { ok:true, overview:{
      ...capture({ spot:spotBars, spotSpec:spotBars.spotSpec, perp:perp ? [perp] : [] }, clock()),
      end, asOf:now, spot:spot && {open:spot.open, high:spot.high, low:spot.low, close:spot.close, volume:spot.volume},
      relativeVolume:context.volumeRatio,
      spotSource:tr(...poolLabels(symbol, spotBars.spotSpec)), spotStatus:failure(spotRead),
    } };
    const input = commentaryInput(start, oracle ? { ...context, perpChangePct:null } : context, null, BAR, symbol);
    if (input && permission.value && previews.get(tabId) === receipt) {
      Object.assign(receipt, { input, token: crypto.randomUUID(), expires: end + BAR });
    }
    const quote = tick.value?.validUntil > clock() ? tick.value : null;
    const key = venue + '/' + symbol;
    const previous = quotes.get(key);
    if (quote && (!previous || quote.observedAt >= previous.observedAt)) quotes.set(key, quote);
    return { ok: true, market, overview: {
      ...capture({ spot:spotBars, spotSpec:spotBars.spotSpec, perp:perp ? [perp] : [] }, clock()),
      previousQuote: !quote ? previous : null,
      retrievedAt: spot || perp ? clock() : null,
      gaps: candleCoverage(spotBars, perpRead.value || [], end - 13 * BAR, end, BAR),
      end, spot: spot && { close: spot.close, high: spot.high, low: spot.low, volume: spot.volume },
      spotSpreadPct: context.spotSpreadPct,
      relativeVolume: Number.isFinite(context.volumeRatio) ? formatVolumeRatio(context.volumeRatio) : null,
      spotSource: tr(...poolLabels(symbol, spotBars.spotSpec)), spotStatus: failure(spotRead),
      perpVolume: perp?.volume ?? null, perpStatus: failure(perpRead),
      quote, quoteStatus: failure(tick),
      // Book levels are fixed-point BigInts. Only formatted public lines cross the messaging boundary.
      rows: (metrics.value || []).map(({ title, source, lines, error, slot, fetchedAt, observedAt }) =>
        ({ title, source, lines, error, slot, fetchedAt, observedAt })),
      configured: permission.value === true, input, token: receipt.token,
    } };
  }
  async function comment(tabId, documentId, venue, symbol, token) {
    const receipt = previews.get(tabId);
    if (!receipt?.token || receipt.token !== token || receipt.documentId !== documentId ||
        receipt.venue !== venue || receipt.symbol !== symbol || clock() >= receipt.expires)
      return { ok: false, status: 'expired' };
    if (!await permitted()) return { ok: false, status: 'disabled' };
    if (previews.get(tabId) !== receipt || receipt.token !== token || clock() >= receipt.expires)
      return { ok: false, status: 'expired' };
    delete receipt.token;
    try {
      return { ok: true, ...await requestCommentary(receipt.input, { fetcher }) };
    } catch (error) {
      return { ok: false, status: error.code === 'commentary_disabled' ? 'disabled' :
        error.status === 429 ? 'limited' : 'unavailable' };
    }
  }
  return { read, comment, forget: tabId => previews.delete(tabId) };
}
