import { tr } from './i18n.js';
import { candleLabels } from './plan-labels.js';
// The Jupiter Perps chart requests a Pyth USD series. Its OHLC
// measures oracle prices. The volume array has no documented execution unit.
export function jupiterPerpRequest(from, until, minutes = 5, symbol = 'SOL') {
  const url = new URL('https://perps-api.jup.ag/v1/pyth/fixed_rate%40200ms/history');
  url.search = new URLSearchParams({
    symbol: symbol + 'USD',
    resolution: String(minutes),
    from: String(from / 1000),
    to: String(until / 1000 - 1),
  });
  return {
    url,
    source: tr(...candleLabels.jupiter).replace('SOL/USD', symbol + '/USD'),
    extract(data) {
      if (data?.s === 'no_data') return [];
      if (
        data?.s !== 'ok' || (data.symbol != null && data.symbol !== symbol + 'USD') ||
        (data.resolution != null && String(data.resolution) !== String(minutes)) ||
        !Array.isArray(data.t) ||
        !['o', 'h', 'l', 'c'].every((key) => Array.isArray(data[key]) && data[key].length === data.t.length)
      )
        return null;
      return data.t.map((seconds, i) => [
        Number.isSafeInteger(seconds) ? seconds * 1000 : NaN,
        data.o[i],
        data.h[i],
        data.l[i],
        data.c[i],
        null,
      ]);
    },
    unpack: (row) => row,
  };
}
