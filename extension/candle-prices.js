import { decimal, numeric, positive, textAmount } from './decimal.js';

// Keep source digits for OHLC tuples, named fields and Jupiter's parallel
// arrays. The local CoinGecko feed requires upstream prices to be JSON numbers.
export function parseCandles(text, { parallel = false, numbersOnly = false } = {}) {
  return JSON.parse(text, function (key, value, context) {
    const price = Array.isArray(this) ? parallel || key === '1' || key === '4'
      : ['open', 'o', 'close', 'c'].includes(key);
    if (!price) return value;
    if (typeof value !== 'number') return numbersOnly && typeof value === 'string' ? null : value;
    if (!context?.source || String(value) === context.source) return value;
    // Jupiter's timestamp array may contain integer seconds written with .0.
    if (parallel && Number.isSafeInteger(value) && numeric(context.source) &&
        decimal(context.source, { exact: true }) === decimal(value)) return value;
    return context.source;
  });
}

// Keep chart values numeric. Evidence and exit replay use the original
// decimal whenever conversion to Number would change a price.
export function candlePrices(open, close) {
  if (!positive(open) || !positive(close)) return null;
  const prices = { open: Number(open), close: Number(close) };
  for (const [name, raw] of [['open', open], ['close', close]]) {
    if (typeof raw !== 'string' || String(prices[name]) === raw) continue;
    const exact = decimal(raw, { exact: true });
    if (exact == null) return null;
    if (exact !== decimal(prices[name])) prices[name + 'Exact'] = textAmount(exact);
  }
  return prices;
}
