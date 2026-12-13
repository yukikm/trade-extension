import { matchesSpotPair, knownSpotSeries } from './spot-series.js';
import { isMarketSymbol } from './markets.js';
import { tr } from './i18n.js';

export const reviewMarkets = {
  ...knownSpotSeries,
  ZEC: {
    ...knownSpotSeries.ZEC,
    get label() {
      return tr('Aerodrome Slipstream・BaseのCoinbase Wrapped ZEC（cbZEC）/USDC', knownSpotSeries.ZEC.label);
    },
  },
};

export function spotReferenceAsset(position) {
  if (typeof position?.symbol !== 'string') return null;
  if (position.venue && !['bulk','phoenix','pacifica','jupiter','gmtrade'].includes(position.venue)) return null;
  const symbol = position.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/i, '').toUpperCase();
  return isMarketSymbol(symbol) ? symbol : null;
}

export function poolLabels(asset, spec) {
  const label = spec?.label ?? reviewMarkets[asset]?.label ?? asset;
  return ['CoinGecko（GeckoTerminal） · ' + label, 'CoinGecko (GeckoTerminal) · ' + label];
}

export function reviewPoolRequest(asset, until, count, minutes = 5, spec = reviewMarkets[asset]) {
  if (!spec?.pool) throw Error(tr('対応する現物プールを特定できません。', 'No matching spot pool was found.'));
  const url = new URL(
    'https://api.geckoterminal.com/api/v2/networks/' +
      spec.network +
      '/pools/' +
      encodeURIComponent(spec.pool) +
      '/ohlcv/minute'
  );
  url.search = new URLSearchParams({
    aggregate: String(minutes),
    currency: 'usd',
    token: spec.token,
    before_timestamp: String(until / 1000 - 1),
    limit: String(count),
  });
  return {
    url,
    source: tr(...poolLabels(asset, spec)),
    extract(payload) {
      // GeckoTerminal returns the selected token in meta.base even when it
      // occupies the pool's quote side. Check both identities before joining.
      if (!matchesSpotPair(spec, payload?.meta)) return null;
      return payload?.data?.attributes?.ohlcv_list;
    },
    unpack: (row) =>
      Array.isArray(row) && Number.isSafeInteger(row[0]) ? [row[0] * 1000, ...row.slice(1, 6)] : null,
  };
}
