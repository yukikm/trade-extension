import { matchesSpotPair, spotSeries } from './spot-series.js';
import { tr } from './i18n.js';
// These mappings name the token whose USD OHLC is used as a public spot
// reference. A wrapped spot token can differ from the perpetual's index.
const nearUsdc = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
export const reviewMarkets = {
  ...spotSeries,
  NEAR: {
    label: 'Rhea Finance wNEAR/USDC',
    network: 'near',
    pool: 'refv2-' + nearUsdc + ':wrap.near:100',
    token: 'wrap.near',
    coin: 'wrapped-near',
    counter: nearUsdc,
    counterCoin: 'usd-coin',
  },
  HYPE: {
    label: 'Project X WHYPE/USDC',
    network: 'hyperevm',
    pool: '0x6c9a33e3b592c0d65b3ba59355d5be0d38259285',
    token: '0x5555555555555555555555555555555555555555',
    coin: 'wrapped-hype',
    counter: '0xb88339cb7199b77e23db6e890353e22632ba630f',
    counterCoin: 'usd-coin',
  },
  ZEC: {
    get label() {
      return tr('Aerodrome Slipstream・BaseのCoinbase Wrapped ZEC（cbZEC）/USDC',
        'Aerodrome Slipstream · Coinbase Wrapped ZEC (cbZEC)/USDC on Base');
    },
    network: 'base',
    pool: '0xe7030be388b8e247abe0c9fa876673e83fbcbd3c',
    token: '0xb2000000000000000000008501b13360000cb2ec',
    coin: 'coinbase-wrapped-zec',
    counter: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    counterCoin: 'usd-coin',
  },
};

export function spotReferenceAsset(position) {
  const common = /^(SOL|BTC|ETH)(?:[-/](?:USD|USDC|USDT|PERP))*$/i.exec(position.symbol);
  if (common) return common[1].toUpperCase();
  if (position.venue !== 'bulk') return null;
  const symbol = /^([A-Z0-9]{1,16})-USD$/.exec(position.symbol)?.[1];
  return Object.hasOwn(reviewMarkets, symbol) ? symbol : null;
}

export function poolLabels(asset) {
  const { label } = reviewMarkets[asset];
  return ['CoinGecko（GeckoTerminal） · ' + label, 'CoinGecko (GeckoTerminal) · ' + label];
}

export function reviewPoolRequest(asset, until, count, minutes = 5) {
  const spec = reviewMarkets[asset];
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
    source: tr(...poolLabels(asset)),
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
