import { decimal, numeric, UNIT } from './decimal.js';
import { isMarketSymbol } from './markets.js';
import { publicMarketFetch } from './public-market-reads.js';
import { partialResponse } from './read-response.js';

const minute = 60_000, hour = 60 * minute;
const fields = new Set(['symbol','side','action','price','quantity','priceDigits','quantityDigits','times']);
const amounts = new Set(['o','h','l','c','v']);

function display(value, digits) {
  if (!Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER ||
      (digits !== undefined && (!Number.isInteger(digits) || digits < 0 || digits > 18))) return null;
  const step = digits === undefined ? 1n : UNIT / 10n ** BigInt(digits);
  const exact = decimal(value, {exact:true});
  if (!exact || exact % step) return null;
  return {value:exact, round:amount => (amount + step / 2n) / step * step};
}

function candle(row, contract, start, until) {
  const {t,T} = row;
  if (!Number.isSafeInteger(t) || t % minute || t < start || t >= until || T !== t + minute ||
      [row.s,row.symbol].some(s => s != null && s !== contract) ||
      [row.i,row.interval].some(i => i != null && i !== '1m')) return null;
  const [o,h,l,c,v] = [row.o,row.h,row.l,row.c,row.v].map(raw => numeric(raw) ? decimal(raw,{exact:true}) : null);
  // BULK can report n > 0 on an empty minute. Only v measures volume.
  if ([o,h,l,c,v].includes(null) || l <= 0n || o < l || o > h || c < l || c > h || v < 0n) return null;
  return {l,h,v};
}

// Public prices can rule out a wall-clock interpretation, never prove a
// fill. Keep both the row and its precise candidate seconds on this device.
export async function estimateBulkTime(evidence, {now = Date.now(), fetcher = publicMarketFetch, signal} = {}) {
  try {
    const {symbol,side,action,times} = evidence;
    const price = display(evidence.price,evidence.priceDigits);
    const size = display(evidence.quantity,evidence.quantityDigits);
    if (Object.keys(evidence).some(key => !fields.has(key)) || !isMarketSymbol(symbol) ||
        !['long','short'].includes(side) || !['open','close'].includes(action) || !price || !size ||
        !Number.isSafeInteger(now) || !Array.isArray(times) || ![2,3].includes(times.length) ||
        new Set(times).size !== times.length || !times.every(t => Number.isSafeInteger(t) &&
          t >= Date.UTC(2020,0,1) && t % 1000 === 0 && t % minute === times[0] % minute &&
          t - t % minute + minute <= now)) return null;

    const start = Math.floor(Math.min(...times) / hour) * hour;
    const until = (Math.floor(Math.max(...times) / hour) + 1) * hour;
    const limit = (until - start) / minute;
    if (limit > 1000) return null;
    const contract = symbol + '-USD';
    const url = new URL('https://mainnet-api1.bulk.trade/api/v1/klines');
    url.search = new URLSearchParams({symbol:contract, interval:'1m', startTime:start, endTime:until - 1, limit});
    const active = AbortSignal.any([AbortSignal.timeout(5000), ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const response = await fetcher(url.href, {method:'GET', credentials:'omit', redirect:'error',
      referrerPolicy:'no-referrer', cache:'no-store', signal:active});
    if (response.status !== 200 || partialResponse(response)) return null;
    const raw = await response.text();
    active.throwIfAborted();
    if (raw.length > 1_048_576) return null;
    // Preserve decimal literals at half-tick boundaries.
    const rows = JSON.parse(raw, (key, value, context) =>
      typeof value === 'number' && amounts.has(key) ? context?.source ?? value : value);
    if (!Array.isArray(rows) || rows.length > limit) return null;
    const bars = new Map();
    for (const row of rows) {
      const bar = candle(row, contract, start, until);
      if (!bar || bars.has(row.t)) return null;
      bars.set(row.t,bar);
    }
    let match;
    for (const time of times) {
      const bar = bars.get(time - time % minute);
      if (!bar) return null;
      if (price.value < price.round(bar.l) || price.value > price.round(bar.h)) continue;
      // A low-volume candidate still overlaps on price. Volume alone
      // cannot establish which timezone the exchange was displaying.
      if (match || size.round(bar.v) < size.value) return null;
      match = {time,estimated:true};
    }
    return match ?? null;
  } catch {
    return null;
  }
}
