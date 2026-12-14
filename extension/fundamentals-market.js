import { decimal, textAmount } from './decimal.js';
import { evidenceWindow } from './fundamentals.js';
import { quoteCurrency } from './historical-costs.js';
import { chartBar, chartEvidence, matchChartSelection } from './live-chart.js';
import { loadChartMinute, loadExitDay, loadMarket, loadSpotWindow } from './market.js';
import { publicMarketFetch, recordedMarketReads, scopedMarketFetch } from './public-market-reads.js';
import { knownSpotSeries } from './spot-series.js';
import { isMarketSymbol } from './markets.js';

const STEP = 300_000;
const oracle = venue => venue === 'jupiter' || venue === 'gmtrade';
const panels = new Map();

// Round once, at the wire precision, including negative half-way cases.
// Both the verdict and the preview use this same decimal representation.
function ratio(numerator, denominator) {
  if (denominator <= 0n) return null;
  const magnitude = (numerator < 0n ? -numerator : numerator) * 100_000_000n;
  const rounded = (2n * magnitude + denominator) / (2n * denominator);
  if (rounded >= 10n ** 20n) return null;
  return textAmount(numerator < 0n ? -rounded : rounded, 8);
}

function change(close, open) {
  const first = decimal(open);
  return ratio((decimal(close) - first) * 100n, first);
}

function volumeRatio(spot, history) {
  if (spot.volume == null || history.some(b => b.volume == null)) return null;
  const sorted = history.map(b => decimal(b.volume)).sort((a, b) => a < b ? -1 : a > b ? 1 : 0);
  return ratio(2n * decimal(spot.volume), sorted[5] + sorted[6]);
}

function observation(selection, data, retrievedAt, direct = null) {
  const { asset, venue } = selection;
  const evidence = chartEvidence(selection, data);
  const spec = data.spotSpec ?? data.spot?.spotSpec ?? knownSpotSeries[asset];
  if (!evidence?.spot || !spec?.market || spec.symbol !== asset || !Number.isSafeInteger(retrievedAt)) return { market:null };
  const { spot, history } = evidence;
  const { start, end, basis, availableAt } = spot;
  const price = change(spot.close, spot.open);
  if (price === null || retrievedAt < end || availableAt > end) return { market:null };
  const perp = evidence.perp ?? (direct && {
    ...direct, open:direct.openExact ?? direct.open, close:direct.closeExact ?? direct.close,
  });
  const unit = quoteCurrency(venue);
  const venueChange = perp && (oracle(venue) || perp.volume !== 0) ? change(perp.close, perp.open) : null;
  const market = {
    pool: spec.market, basis, start, end, price, volume:volumeRatio(spot, history),
    venue: venueChange !== null ? {
      basis:oracle(venue) ? 'oracle' : 'trade', unit, change:venueChange,
      // An unverified USDC-to-USD conversion must never become parity.
      spread:unit === 'USD' ? change(perp.close, spot.close) : null,
    } : null,
  };
  return { market, spot, history, perp:market.venue ? perp : null, retrievedAt, availableAt,
    label:spec.label, wrapped:!!spec.coin && spec.coin !== spec.aggregateCoin, venue };
}

// Register the selection before starting a read. A slow older operation
// cannot replace a more recent receipt, even when the start time matches.
export function capturePanelMarket(selection, tabId, documentId) {
  if (!Number.isInteger(tabId) || !documentId || !isMarketSymbol(selection.asset)) return () => ({});
  const key = selection.kind + '/' + tabId;
  const { kind, asset, venue, start, minutes } = selection;
  const receipt = { kind, asset, venue, start, minutes, documentId };
  panels.delete(key);
  panels.set(key, receipt);
  if (panels.size > 64) panels.delete(panels.keys().next().value);
  return (data, retrievedAt, direct) => {
    if (panels.get(key) !== receipt) return {};
    receipt.record = observation(receipt, data, retrievedAt, direct);
    receipt.token = crypto.randomUUID();
    return { fundamentalsToken:receipt.token };
  };
}

async function dashboardMarket(selection, owner) {
  const { mode, reads, bar, venue, asset, start, minutes, until, spotProvider } = selection;
  const recorded = recordedMarketReads(reads, owner);
  if (mode !== 'live' || !recorded || !Number.isSafeInteger(reads.now) || reads.now > recorded.retrievedAt)
    return null;
  const linked = bar && chartBar(venue, bar, reads.now, asset);
  if (bar ? !linked || linked.start !== start || linked.minutes !== minutes : minutes !== 5) return null;
  const options = { symbol:asset, now:reads.now, fetcher:recorded.fetcher };
  const data = minutes === 1 ? await loadChartMinute(venue, start, options) :
    await loadMarket(venue, { ...options, endTime:until, spotProvider, allowPerpOnly:true,
      chartMinutes:reads.chartMinutes ?? minutes });
  if (minutes !== 1 && (data.until !== until || start < data.from || start + minutes * 60_000 > until)) return null;
  if (!linked && !data.perp.some(row => row.time === start)) return null;
  const match = linked && await matchChartSelection(linked, data, recorded.fetcher);
  return observation(selection, data, recorded.retrievedAt, match?.perp);
}

// Only the selected point is backfilled. The pool sees the same UTC hour
// bucket as search (25 bars cover the 13 required bars even when the fill
// is just past the hour). The venue sees a UTC day or rolling oracle request.
async function positionMarket(selection, { signal, fetcher = publicMarketFetch, spotOnly }, now) {
  const { asset, venue, start } = selection;
  const window = evidenceWindow({ ...selection, end:start + STEP });
  if (!window || window.to >= start + 2 * STEP || window.to > now) return null;
  const until = Math.min(window.query.bucketEnd, now - now % STEP);
  const options = { now, fetcher:scopedMarketFetch(fetcher, signal), signal };
  const [spot, perp] = await Promise.all([
    loadSpotWindow(until, { ...options, asset, count:25 }).catch(() => []),
    spotOnly ? [] : loadExitDay(venue, asset, start, { ...options, priceBasis: oracle(venue) ? 'oracle' : 'trade' }).catch(() => []),
  ]);
  signal?.throwIfAborted();
  return observation(selection, { spot, perp }, Date.now());
}

// Only this worker entry point supplies values to the network path. An
// untrusted sender may describe a selection but cannot submit any prices.
export async function verifiedMarket(selection, owner) {
  const { kind, asset, venue, start, minutes, token, mode } = selection;
  const now = owner.now ?? Date.now();
  const end = start + minutes * 60_000;
  if (!isMarketSymbol(asset) ||
      !['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade'].includes(venue) ||
      !Number.isSafeInteger(start) || start < Date.UTC(2020, 0, 1) ||
      !Number.isSafeInteger(minutes) || minutes <= 0 || minutes > 1440 || (minutes !== 1 && minutes % 5) ||
      start % (minutes * 60_000) || end > now || (selection.end != null && selection.end !== end) ||
      (mode != null && mode !== 'live')) return null;
  owner.signal?.throwIfAborted();
  if (kind === 'overview' || kind === 'candle') {
    const item = panels.get(kind + '/' + owner.tabId);
    if (!item?.token || item.token !== token || item.documentId !== owner.documentId ||
        item.asset !== asset || item.venue !== venue || item.start !== start || item.minutes !== minutes ||
        (kind === 'overview' && !owner.selected && now >= end + STEP)) return null;
    return item.record;
  }
  try {
    if (kind === 'dashboard') return await dashboardMarket(selection, owner);
    if (kind === 'spot' && minutes === 5 && end === now - now % STEP) {
      const { signal, fetcher = publicMarketFetch } = owner;
      const spot = await loadSpotWindow(end, { asset, count:13, now, signal,
        fetcher:scopedMarketFetch(fetcher, signal) }).catch(() => []);
      signal?.throwIfAborted();
      return observation(selection, { spot, perp:[] }, now);
    }
    if ((kind === 'position' || kind === 'trade') && minutes === 5)
      return await positionMarket(selection, owner, now);
  } catch {
    owner.signal?.throwIfAborted();
    // A failed public read cannot be substituted with a supplied or earlier bar.
  }
  return null;
}
