import { isMarketSymbol } from './markets.js';
// Shared by the extension and the optional local server. The asset-wide
// snapshot and news use the underlying coin, while bars use a specific pool.
const markets = {
  SOL: {
    market: 'orca-sol-usdc', aggregateCoin: 'solana',
    label: 'Orca SOL/USDC',
    network: 'solana',
    pool: 'Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE',
    token: 'So11111111111111111111111111111111111111112',
    counter: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
  },
  BTC: {
    market: 'orca-cbbtc-usdc', aggregateCoin: 'bitcoin',
    label: 'Orca cbBTC/USDC · Solana',
    network: 'solana',
    pool: 'HxA6SKW5qA4o12fjVgTpXdq2YnZ5Zv1s7SB4FFomsyLM',
    token: 'cbbtcf3aa214zXHbiAZQwf4122FBYbraNdFqgw4iMij',
    coin: 'coinbase-wrapped-btc',
    counter: 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
    counterCoin: 'usd-coin',
  },
  ETH: {
    market: 'uniswap-weth-usdc', aggregateCoin: 'ethereum',
    label: 'Uniswap v3 WETH/USDC · Ethereum',
    network: 'eth',
    pool: '0x88e6a0c2ddd26feeb64f039a2c41296fcb3f5640',
    token: '0xc02aaa39b223fe8d0a0e5c4f27ead9083c756cc2',
    coin: 'weth',
    counter: '0xa0b86991c6218b36c1d19d4a2e9eb0ce3606eb48',
    counterCoin: 'usd-coin',
  },
};
export const spotSeries = Object.freeze(Object.fromEntries(
  Object.entries(markets).map(([symbol, market]) => [symbol, Object.freeze({ ...market, symbol })])
));

const nearUsdc = '17208628f84f5d6ad33f0da3bbbeb27ffcb398eac501a31bd6ad2011e36133a1';
const additional = {
  BONK: {
    market: 'orca-bonk-usdc', aggregateCoin: 'bonk', label: 'Orca BONK/USDC',
    network: 'solana', token: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    pool: '8QaXeHBrShJTdtN1rWCccBxpSVvKksQ2PCu5nufb2zbk',
    counter: spotSeries.SOL.counter, coin: 'bonk', counterCoin: 'usd-coin',
  },
  NEAR: {
    market: 'rhea-wnear-usdc', aggregateCoin: 'near',
    label: 'Rhea Finance wNEAR/USDC',
    network: 'near',
    pool: 'refv2-' + nearUsdc + ':wrap.near:100',
    token: 'wrap.near',
    coin: 'wrapped-near',
    counter: nearUsdc,
    counterCoin: 'usd-coin',
  },
  HYPE: {
    market: 'project-x-whype-usdc', aggregateCoin: 'hyperliquid',
    label: 'Project X WHYPE/USDC',
    network: 'hyperevm',
    pool: '0x6c9a33e3b592c0d65b3ba59355d5be0d38259285',
    token: '0x5555555555555555555555555555555555555555',
    coin: 'wrapped-hype',
    counter: '0xb88339cb7199b77e23db6e890353e22632ba630f',
    counterCoin: 'usd-coin',
  },
  ZEC: {
    market: 'aerodrome-cbzec-usdc', aggregateCoin: 'zcash',
    label: 'Aerodrome Slipstream · Coinbase Wrapped ZEC (cbZEC)/USDC on Base',
    network: 'base',
    pool: '0xe7030be388b8e247abe0c9fa876673e83fbcbd3c',
    token: '0xb2000000000000000000008501b13360000cb2ec',
    coin: 'coinbase-wrapped-zec',
    counter: '0x833589fcd6edb6e08f4c7c32d4f71b54bda02913',
    counterCoin: 'usd-coin',
  },
};

// Stable references for supported pools, independent of venue contract sizes.
export const knownSpotSeries = Object.freeze({ ...spotSeries, ...Object.fromEntries(
  Object.entries(additional).map(([symbol, spec]) => [symbol, Object.freeze({ ...spec, symbol })])
) });

// Coin-level news can be requested before the pool discovery has completed.
export function publicMarketId(symbol) {
  return isMarketSymbol(symbol) ? knownSpotSeries[symbol]?.market ?? 'asset:' + symbol : null;
}

const networkId = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const address = /^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/;
const coinId = /^[a-z0-9][a-z0-9._-]{0,127}$/;

// Dynamic identifiers bind the exact symbol, chain and pool. This checks
// the wire shape only. The public receipts still have to prove the pair.
export function validSpotMarket(symbol, market) {
  if (!isMarketSymbol(symbol) || typeof market !== 'string' || market.length > 160) return false;
  if (knownSpotSeries[symbol]) return market === knownSpotSeries[symbol].market;
  const [type, asset, network, ...pool] = market.split(':');
  return type === 'gt' && asset === symbol && networkId.test(network) && address.test(pool.join(':'));
}

export function spotSearchUrl(symbol) {
  if (!isMarketSymbol(symbol)) throw new RangeError('Invalid spot asset');
  const url = new URL('https://api.geckoterminal.com/api/v2/search/pools');
  url.search = new URLSearchParams({ query: symbol, include: 'base_token,quote_token' });
  return url;
}

// Resolve an exact, CoinGecko-identified token across the returned pools.
// Liquidity ranks pools for ONE identity. It cannot break a ticker collision.
export function discoveredSpotSeries(symbol, payload) {
  if (!isMarketSymbol(symbol) || knownSpotSeries[symbol] ||
      !Array.isArray(payload?.data) || !Array.isArray(payload.included)) return null;
  const tokens = new Map(), coins = new Set(), candidates = [];
  for (const item of payload.included) {
    const { id, type, attributes } = item ?? {};
    if (type !== 'token' || !attributes) continue;
    if (tokens.has(id)) return null;
    tokens.set(id, attributes);
    if (typeof attributes.symbol === 'string' && attributes.symbol.toUpperCase() === symbol && typeof attributes.coingecko_coin_id === 'string' &&
        coinId.test(attributes.coingecko_coin_id)) coins.add(attributes.coingecko_coin_id);
  }
  if (coins.size !== 1) return null;
  for (const row of payload.data) {
    const { id, type, attributes, relationships } = row ?? {};
    const pool = attributes?.address, liquidity = attributes?.reserve_in_usd;
    if (typeof liquidity !== 'number' && (typeof liquidity !== 'string' || !/^\d+(?:\.\d+)?$/.test(liquidity))) continue;
    const reserve = Number(liquidity);
    if (type !== 'pool' || typeof pool !== 'string' || !address.test(pool) ||
        typeof id !== 'string' || !id.endsWith('_' + pool) || !Number.isFinite(reserve) || reserve <= 0) continue;
    const network = id.slice(0, -pool.length - 1), market = 'gt:' + symbol + ':' + network + ':' + pool;
    if (!validSpotMarket(symbol, market)) continue;
    const pair = ['base_token', 'quote_token'].map(key => {
      const ref = relationships?.[key]?.data;
      const token = tokens.get(ref?.id);
      if (ref?.type !== 'token' || typeof token?.address !== 'string' || !address.test(token.address) ||
          ref.id !== network + '_' + token.address || typeof token.symbol !== 'string' ||
          typeof token.coingecko_coin_id !== 'string' || !coinId.test(token.coingecko_coin_id)) return null;
      return token;
    });
    if (!pair[0] || !pair[1]) continue;
    if (pair[1].symbol.toUpperCase() === symbol) pair.reverse();
    const [base, quote] = pair;
    if (base.symbol.toUpperCase() !== symbol || quote.symbol.toUpperCase() === symbol ||
        !isMarketSymbol(quote.symbol.toUpperCase()) || base.coingecko_coin_id === quote.coingecko_coin_id) continue;
    // A wrapped or bridged token is a pool reference, not an established
    // mapping to the underlying asset for news or aggregate pricing.
    const coin = base.coingecko_coin_id;
    const aggregateCoin = /wrapped|bridged|peg(?:ged)?-/.test(coin) ? null : coin;
    candidates.push({ reserve, spec: { symbol, network, market, pool, token: base.address, coin, aggregateCoin,
      counter: quote.address, counterCoin: quote.coingecko_coin_id, counterSymbol: quote.symbol.toUpperCase(),
      label: symbol + '/' + quote.symbol + ' · ' + coin + ' · ' + network + ' · ' + pool } });
  }
  candidates.sort((a, b) => b.reserve - a.reserve ||
    (a.spec.market === b.spec.market ? 0 : a.spec.market < b.spec.market ? -1 : 1));
  return candidates[0]?.spec ?? null;
}

// Wrapped tokens must be identified by both the on-chain pair and coin IDs.
// Older SOL responses may lack metadata, but must not contradict the pool.
export function matchesSpotPair(spec, meta) {
  const { base, quote } = meta ?? {};
  if (spec.symbol === 'SOL') return (base?.address == null || base.address === spec.token) &&
    (quote?.address == null || quote.address === spec.counter) &&
    (base?.symbol == null || ['SOL', 'WSOL'].includes(base.symbol)) &&
    (quote?.symbol == null || quote.symbol === 'USDC');
  if (spec.market.startsWith('gt:') && (base?.symbol != null && String(base.symbol).toUpperCase() !== spec.symbol ||
      quote?.symbol != null && String(quote.symbol).toUpperCase() !== spec.counterSymbol)) return false;
  return base?.address === spec.token && base.coingecko_coin_id === spec.coin &&
    quote?.address === spec.counter && quote.coingecko_coin_id === spec.counterCoin;
}
