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

// Wrapped tokens must be identified by both the on-chain pair and coin IDs.
// Older SOL responses may lack metadata, but must not contradict the pool.
export function matchesSpotPair(spec, meta) {
  const { base, quote } = meta ?? {};
  if (spec.symbol === 'SOL') return (base?.address == null || base.address === spec.token) &&
    (quote?.address == null || quote.address === spec.counter) &&
    (base?.symbol == null || ['SOL', 'WSOL'].includes(base.symbol)) &&
    (quote?.symbol == null || quote.symbol === 'USDC');
  return base?.address === spec.token && base.coingecko_coin_id === spec.coin &&
    quote?.address === spec.counter && quote.coingecko_coin_id === spec.counterCoin;
}
