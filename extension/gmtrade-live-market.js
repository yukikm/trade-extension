// GMTrade's desktop SOL/USD chart uses its token price feed. Its candle array
// contains OHLC only; the current oracle range and the chart do not identify fills.
const origin = 'https://gmtrade-web-backend.gmtrade.xyz';
const indexToken = 'So1Zu7vPQQxrguzUehKAyVLpjcc769zxgBuDAsxTUMH';

export function gmtradeCandleRequest(minutes = 5) {
  const url = new URL('/v2/cache/prices/candles', origin);
  // The endpoint returns the latest bars including the in-progress interval.
  // loadMarket bounds and filters them against the requested closed window.
  url.search = new URLSearchParams({ tokenSymbol: 'SOL', period: minutes + 'm', limit: '1000' });
  return {
    url,
    source: 'GMTrade · SOL/USD チャート参照価格足（出来高なし）',
    extract: (data) => data?.tokenSymbol === 'SOL' && data.period === minutes + 'm' && data.candles,
    unpack: (row) => Array.isArray(row) && row.length === 5 && Number.isSafeInteger(row[0])
      ? [row[0] * 1000, ...row.slice(1), null] : null,
  };
}

export const gmtradeTicker = {
  url: origin + '/cache/prices/tickers',
  priceKind: 'oracle-mid',
  read(rows) {
    const matches = Array.isArray(rows) ? rows.filter((row) => row?.tokenSymbol === 'SOL') : [];
    const row = matches[0];
    if (matches.length !== 1 || row.tokenAddress !== indexToken || !Number.isSafeInteger(row.updatedAt) ||
        !Number.isSafeInteger(row.timestamp) || Math.floor(row.updatedAt / 1000) !== row.timestamp)
      throw new Error('GMTradeのSOL指数・価格時刻を確認できません。');
    if (![row.minPrice, row.maxPrice].every((value) => typeof value === 'string' && /^\d{1,39}$/.test(value)))
      throw new Error('GMTradeの価格範囲を読み取れません。');
    const min = BigInt(row.minPrice), max = BigInt(row.maxPrice);
    if (min <= 0n || min > max) throw new Error('GMTradeの価格範囲が不正です。');
    // Raw prices have 30 minus the index token's 9 decimal places.
    const price = Number(min + max) / 2e21;
    return { price, observedAt: row.updatedAt, source: 'GMTrade SOL/USD オラクル参照価格（上下限の中間値）' };
  },
};

export async function gmtradeMetrics(fetcher = fetch, signal) {
  const schedule = {
    title: 'GMTrade 暗号資産の基本手数料（公式資料）',
    lines: [
      '新規・増玉・縮小・決済は建玉元本の片道0.040%または0.060%。ロングとショートの偏りを縮める注文には低い方を適用。VIPや紹介による割引は別途適用されます。',
      '借入料率はプール利用率に応じて変動し、資金調達率はロングとショートの偏りに応じて変動します。現在の適用率は取引所の注文欄で確認できます。',
    ],
    source: 'https://docs.gmtrade.xyz/about/trading_fees_and_rebates/',
  };
  let snapshot;
  try {
    const response = await fetcher(gmtradeTicker.url, {
      credentials: 'omit', referrerPolicy: 'no-referrer', redirect: 'error', cache: 'no-store',
      signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(6000)]) : AbortSignal.timeout(6000),
    });
    if (!response.ok) throw new Error('GMTrade価格API HTTP ' + response.status);
    const quote = gmtradeTicker.read(await response.json());
    const now = Date.now();
    if (quote.observedAt > now || quote.observedAt <= now - 60000) throw new Error('60秒以内の価格を取得できません。');
    snapshot = { title: 'GMTrade SOL/USD オラクル参照価格',
      lines: ['価格範囲の中間値　' + quote.price.toLocaleString('ja-JP', {maximumFractionDigits: 8}) + ' USD / SOL'],
      source: gmtradeTicker.url, observedAt: quote.observedAt };
  } catch (error) {
    if (signal?.aborted) throw error;
    snapshot = { title: 'GMTrade SOL/USD オラクル参照価格', lines: ['取得保留　' + error.message], source: gmtradeTicker.url };
  }
  return [snapshot, schedule];
}
