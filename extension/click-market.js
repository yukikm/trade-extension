import { publicMarketFetch } from './public-market-reads.js';
import { priceIndex } from './analysis.js';
import { loadRecentPerp } from './market.js';

const BAR = 300_000;

export async function clickMarket(venue, symbol, { now = Date.now(), fetcher = publicMarketFetch, readSol } = {}) {
  if (!Number.isSafeInteger(now) || now < 13 * BAR ||
      !['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade'].includes(venue)) return null;
  const time = now - now % BAR;
  const oracle = venue === 'jupiter' || venue === 'gmtrade';
  let perp;
  try {
    if (symbol === 'SOL' && readSol) {
      const data = await readSol(venue);
      if (data?.until !== time || data.priceBasis !== (oracle ? 'oracle' : 'trade') ||
          (data.exchange != null && data.exchange !== venue) || (data.symbol != null && data.symbol !== symbol) ||
          data.mode === 'demo') return null;
      perp = data.perp;
    } else {
      perp = await loadRecentPerp(venue, symbol, { now, fetcher });
    }
  } catch {
    return null;
  }
  return summarizeMarket(perp, time, oracle);
}

export function summarizeMarket(perp, time, oracle) {
  if (!Array.isArray(perp)) return null;
  const index = priceIndex(perp.filter(bar => bar?.time >= time - 13 * BAR), time);
  const bars = Array.from({ length: 13 }, (_, i) => {
    const end = time - i * BAR;
    const bar = index.get(end - BAR, end);
    // A zero-volume trade candle may simply repeat the last observed price.
    if (!bar || bar.isFinal === false || (bar.availableAt != null && bar.availableAt !== end) ||
        (!oracle && bar.volume != null && !(bar.volume > 0))) return null;
    return bar;
  });
  if (!bars[0]) return null;
  const close = Number(bars[0].close);
  const change = prior => {
    if (!prior) return null;
    const value = (close - prior.close) / prior.close * 100;
    return Number.isFinite(value) ? value : null;
  };
  // The 13th candle is a comparison point outside the high/low window.
  const hour = bars.slice(0, 12);
  const complete = hour.every(Boolean);
  return {
    time, close, change15: change(bars[3]), change60: change(bars[12]),
    high: complete ? Math.max(...hour.map(bar => bar.high)) : null,
    low: complete ? Math.min(...hour.map(bar => bar.low)) : null,
    oracle,
  };
}
