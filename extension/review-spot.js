import { reviewMarkets, spotReferenceAsset } from './review-markets.js';
import { tr } from './i18n.js';
import { loadReviewWindows,storeReviewWindow } from './review-spot-history.js';
import { spotContext } from './review.js';
import { loadSpotWindow } from './market.js';

const BAR = 300000;
const WINDOW = 864 * BAR;

// All users with trades within the same UTC window request the same public data.
// Neither the entry timestamp, the venue nor any account identifier is sent.
export function reviewSpotWindows(
  positions,
  context,
  now = Date.now(),
  asset = 'SOL',
  detailId = null,
  checked
) {
  const windows = new Map();
  for (const p of positions) {
    if (spotReferenceAsset(p) !== asset) continue;
    const times = new Set([p.openedAt]);
    if (detailId && p.id === detailId) for (const event of p.events ?? []) times.add(event.time);
    for (const time of times) {
      if (
        !Number.isSafeInteger(time) ||
        time > now ||
        context(time === p.openedAt ? p : { ...p, openedAt: time })?.volumeRatio != null
      )
        continue;
      const end = Math.floor(time / BAR) * BAR;
      if (checked?.has(end - BAR)) continue;
      const bucketEnd = (Math.floor((end - 1) / WINDOW) + 1) * WINDOW;
      const until = Math.min(bucketEnd, Math.floor(now / BAR) * BAR);
      if (!windows.has(until)) windows.set(until, new Set());
      windows.get(until).add(end - BAR);
    }
  }
  return [...windows].sort(([a], [b]) => b - a);
}

// Keep completed windows when a later request fails. A subsequent run requests
// only the windows still missing context (including a missing volume baseline).
function waitForRead(ms, signal) {
  if (ms <= 0 || signal?.aborted) return;
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    signal?.addEventListener('abort', finish, {once:true});
  });
}

export async function backfillReviewSpot(windows, { signal, onWindow, onRateLimit, load = loadSpotWindow, spacingMs = 2200, shareWindow=false }) {
  let completed = 0,
    failed = 0,
    lastError = '';
  let nextRequest = 0;
  for (const [until, times, asset = 'SOL'] of windows) {
    if (signal?.aborted) break;
    try {
      await waitForRead(nextRequest - Date.now(),signal);
      if (signal?.aborted) break;
      nextRequest = Date.now() + spacingMs;
      let bars;
      try {
        bars = await load(until, { signal, asset });
      } catch (error) {
        const wait = error.retryAfterMs ?? 35000;
        if (error.rateHandled || error.status !== 429 || !completed || !onRateLimit || wait > 120000) throw error;
        onRateLimit(wait, completed);
        await waitForRead(wait,signal);
        if (signal?.aborted) break;
        nextRequest = Date.now() + spacingMs;
        bars = await load(until, { signal, asset });
      }
      if (signal?.aborted) break;
      // A symbol-only persistent key is safe only for fixed pools. A newly
      // discovered pool can change between sessions or between reads.
      if (shareWindow && reviewMarkets[asset]) await storeReviewWindow(asset,until,bars);
      const wanted = new Set();
      for (const time of times) for (let offset = 0; offset <= 12; offset++) wanted.add(time - offset * BAR);
      const selected = bars.filter((b) => wanted.has(b.time));
      if (bars.spotSpec) Object.defineProperty(selected, 'spotSpec', { value: bars.spotSpec });
      onWindow(selected, asset, times, bars);
      completed++;
    } catch (error) {
      if (signal?.aborted) break;
      failed++;
      lastError = error.message;
      if ([401, 403, 429].includes(error.status)) break;
    }
  }
  return { completed, failed, remaining: windows.length - completed - failed, lastError };
}

// A single market load owns this cache. Share backfilled public bars between
// the analysis and review pages, without changing the chart or replay input.
export function reviewSpotCache(sourceAsset = 'SOL') {
  const additional = new Map(), checked = new Map(), pools = new Map();
  const pool = asset => reviewMarkets[asset] ?? pools.get(asset);
  const label = asset => pool(asset)?.label ?? asset + tr('（未照合）', ' (unverified)');
  let originalTimes = new Set(), indexed, context;
  return {
    sourceAsset, checked, label,
    async restore(asset=sourceAsset,times) {
      if (!reviewMarkets[asset]) return;
      for (const window of await loadReviewWindows(asset,times)) this.add(window.bars,asset,[]);
    },
    evidence(spot,asset,times,source) {
      const wanted=new Map();
      for (const at of times) {
        const end=Math.floor(at/BAR)*BAR-BAR;
        for (let i=0;i<=12;i++) {
          const t=end-i*BAR;
          wanted.set(t,Math.max(at,wanted.get(t)??0));
        }
      }
      const relevant=b=>wanted.has(b.time) && (b.availableAt??b.time+BAR)<=wanted.get(b.time);
      return {version:1,asset,source,windowSource:'CoinGecko (GeckoTerminal)',windowSeries:pool(asset)?.market,
        chart:asset===sourceAsset?spot.filter(relevant):[],
        backfill:[...(additional.get(asset)?.values()??[])].filter(relevant)};
    },
    setSource(bars) {
      context = null;
      if (bars.spotSpec && bars.spotSpec.market !== pool(sourceAsset)?.market) {
        additional.delete(sourceAsset);
        checked.delete(sourceAsset);
        pools.set(sourceAsset, bars.spotSpec);
      }
      originalTimes = new Set(bars.map((bar) => bar.time));
      for (const time of originalTimes) additional.get(sourceAsset)?.delete(time);
    },
    add(bars, asset, times) {
      if (bars.spotSpec && pool(asset) && bars.spotSpec.market !== pool(asset).market)
        throw Error(tr('現物プールが変わったため足の結合を保留しました。', 'Spot pool changed. Candles were kept separate.'));
      if (bars.spotSpec) pools.set(asset, bars.spotSpec);
      context = null;
      if (!additional.has(asset)) additional.set(asset, new Map());
      // Don't replace an observed revision (including one published too late
      // for an entry) with a historical bar assumed available at its close.
      for (const bar of bars) {
        if (asset !== sourceAsset || !originalTimes.has(bar.time)) additional.get(asset).set(bar.time, bar);
      }
      if (!checked.has(asset)) checked.set(asset, new Set());
      for (const time of times) checked.get(asset).add(time);
    },
    context(spot) {
      // Reuse the same immutable market series between draft keystrokes.
      if (context && indexed === spot) return context;
      const lookups = new Map([[sourceAsset, spotContext([...(additional.get(sourceAsset)?.values() ?? []), ...spot], sourceAsset)]]);
      for (const [asset, bars] of additional) {
        if (asset !== sourceAsset) lookups.set(asset, spotContext([...bars.values()], asset));
      }
      indexed = spot;
      context = (p, field) => lookups.get(spotReferenceAsset(p))?.(p, field) ?? null;
      const empty = spotContext([]);
      context.poolLabel = label;
      context.missingTimes = p => (lookups.get(spotReferenceAsset(p)) ?? empty).missingTimes(p);
      return context;
    },
  };
}
