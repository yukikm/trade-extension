import { tr } from './i18n.js';
// These mappings name the token whose USD OHLC is used as a public spot
// reference. A wrapped spot token can differ from the perpetual's index.
const nearUsdc = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
export const reviewMarkets = {
  SOL: { label: 'Orca SOL/USDC' },
  BTC: {
    label: 'Orca cbBTC/USDC · Solana',
    network: 'solana',
    pool: 'HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM',
    token: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
    coin: 'coinbase-wrapped-btc',
    counter: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    counterCoin: 'usd-coin',
  },
  ETH: {
    label: 'Uniswap v3 WETH/USDC · Ethereum',
    network: 'eth',
    pool: '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640',
    token: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    coin: 'weth',
    counter: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    counterCoin: 'usd-coin',
  },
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

export function reviewPoolRequest(asset, until, count) {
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
    aggregate: '5',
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
      const { base, quote } = payload?.meta ?? {};
      if (
        base?.address !== spec.token ||
        base.coingecko_coin_id !== spec.coin ||
        quote?.address !== spec.counter ||
        quote.coingecko_coin_id !== spec.counterCoin
      )
        return null;
      return payload?.data?.attributes?.ohlcv_list;
    },
    unpack: (row) =>
      Array.isArray(row) && Number.isSafeInteger(row[0]) ? [row[0] * 1000, ...row.slice(1, 6)] : null,
  };
}
