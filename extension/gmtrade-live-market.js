import { tr } from './i18n.js';
import { quoteLabels, candleLabels } from './plan-labels.js';
// GMTrade's desktop chart uses its token price feed. Its candle array
// contains OHLC only; the current oracle range and the chart do not identify fills.
const origin = 'https://gmtrade-web-backend.gmtrade.xyz';
// A raw oracle amount is meaningful only with a verified index address and scale.
const indexes = new Map([
  ['SOL', { address:'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH', decimals:9 }],
]);

export function gmtradeCandleRequest(minutes = 5, symbol = 'SOL', limit = 1000) {
  const url = new URL('/v2/cache/prices/candles', origin);
  // The endpoint returns the latest bars including the in-progress interval.
  // loadMarket bounds and filters them against the requested closed window.
  url.search = new URLSearchParams({ tokenSymbol: symbol, period: minutes + 'm', limit: String(limit) });
  return {
    url,
    source: tr(...candleLabels.gmtrade).replace('SOL/USD', symbol + '/USD'),
    extract: (data) => data?.tokenSymbol === symbol && data.period === minutes + 'm' && data.candles,
    unpack: (row) => Array.isArray(row) && row.length === 5 && Number.isSafeInteger(row[0])
      ? [row[0] * 1000, ...row.slice(1), null] : null,
  };
}

export const gmtradeTicker = {
  url: origin + '/cache/prices/tickers',
  priceKind: 'oracle-mid',
  supports: symbol => indexes.has(symbol),
  read(rows, symbol = 'SOL') {
    const index = indexes.get(symbol);
    const matches = Array.isArray(rows) ? rows.filter((row) => row?.tokenSymbol === symbol) : [];
    const row = matches[0];
    if (!index || matches.length !== 1 || row.tokenAddress !== index.address || !Number.isSafeInteger(row.updatedAt) ||
        !Number.isSafeInteger(row.timestamp) || Math.floor(row.updatedAt / 1000) !== row.timestamp)
      throw new Error(tr('GMTradeの' + symbol + '指数・価格時刻を確認できません。', 'Could not verify the GMTrade ' + symbol + ' index or quote timestamp.'));
    if (![row.minPrice, row.maxPrice].every((value) => typeof value === 'string' && /^\d{1,39}$/.test(value)))
      throw new Error(tr('GMTradeの価格範囲を読み取れません。', 'Could not read the GMTrade price range.'));
    const min = BigInt(row.minPrice), max = BigInt(row.maxPrice);
    if (min <= 0n || min > max) throw new Error(tr('GMTradeの価格範囲が不正です。', 'Invalid GMTrade price range.'));
    const price = Number(min + max) / (2 * 10 ** (30 - index.decimals));
    return { price, observedAt: row.updatedAt, source: tr(...quoteLabels.gmtrade).replace('SOL', symbol) };
  },
};

export async function gmtradeMetrics(fetcher = fetch, signal, symbol = 'SOL') {
  const schedule = {
    title: tr('GMTrade 暗号資産の基本手数料（公式資料）', 'GMTrade base trading fees (official documentation)'),
    lines: [
      tr('新規・増玉・縮小・決済は建玉元本の片道0.040%または0.060%。ロングとショートの偏りを縮める注文には低い方を適用。VIPや紹介による割引は別途適用されます。', 'Opening, adding, reducing or closing costs 0.040% or 0.060% of notional per side. Orders that reduce the long–short imbalance pay the lower rate. VIP and referral discounts apply separately.'),
      tr('借入料率はプール利用率に応じて変動し、資金調達率はロングとショートの偏りに応じて変動します。現在の適用率は取引所の注文欄で確認できます。', 'Borrow rates vary with pool utilization. Funding rates vary with the long–short imbalance. Check the exchange order form for current rates.'),
    ],
    source: 'https://docs.gmtrade.xyz/about/trading_fees_and_rebates/',
  };
  if (!gmtradeTicker.supports(symbol)) return [schedule];
  let snapshot;
  try {
    const response = await fetcher(gmtradeTicker.url, {
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error(tr('GMTrade価格API HTTP ', 'GMTrade price API HTTP ') + response.status);
    const quote = gmtradeTicker.read(await response.json(), symbol);
    const now = Date.now();
    if (quote.observedAt > now || quote.observedAt <= now - 60000) throw new Error(tr('60秒以内の価格を取得できません。', 'No quote from the past 60 seconds was available.'));
    snapshot = { title: tr('GMTrade ' + symbol + '/USD オラクル参照価格', 'GMTrade ' + symbol + '/USD oracle reference price'),
      lines: [tr('価格範囲の中間値　', 'Price range midpoint ') + quote.price.toLocaleString(tr('ja-JP', 'en-US'), {maximumFractionDigits: 8}) + ' USD / ' + symbol],
      source: gmtradeTicker.url, observedAt: quote.observedAt };
  } catch (error) {
    if (signal?.aborted) throw error;
    snapshot = { title: tr('GMTrade ' + symbol + '/USD オラクル参照価格', 'GMTrade ' + symbol + '/USD oracle reference price'),
      error: error.message, lines: [tr('取得保留　', 'Unavailable · ') + error.message], source: gmtradeTicker.url };
  }
  return [snapshot, schedule];
}
