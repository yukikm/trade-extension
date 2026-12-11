// GMTrade marketInfos keyed by market token (2026-12-10). Only SOL has a
// verified index quantity scale. Cost valuation uses the event's per-atom
// collateral price, independent of the size convention of the index token.
export const SOL_POOLS = new Map([
  ['xiLDzynfr7JEoYinAEunZtdz9ubjVAqa5Ap7gJ9y43L', 'SOL/USD [WSOL-WSOL]'],
  ['BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW', 'SOL/USD [WSOL-USDC]'],
  ['6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc', 'SOL/USD [USDC-USDC]'],
]);

export const GMTRADE_POOLS = new Map([
  ...SOL_POOLS,
  ['9JMZj2F9EEMLoJTpftpxSHeixoPZXXkbJ9qLH5vhPXWT', 'BTC/USD [WBTC-WBTC]'],
  ['7RNev94wKusSmFEqo3gvv1d1zMweP6sa2LtjJjroAvym', 'BTC/USD [WBTC-USDC]'],
  ['EE889Nsvqkk3A82GXhxbCbpNkM6Fkqdgp8UNv5sZ2qU', 'BTC/USD [WSOL-USDC]'],
  ['Dqq58gS1TgRMDouUbdvhhzc51XXTNHG921WLxH9X2eB8', 'BTC/USD [USDC-USDC]'],
  ['AC7iz89CBopxsuzoPU5drW59PB9rZJYpvqaedGxAjFeK', 'ETH/USD [WETH-WETH]'],
  ['5KSsaGZebQSAxZcYuzRz5JWCxoYztWYcfTcRBWLCwoMX', 'ETH/USD [WETH-USDC]'],
  ['73mxoziw5uKnrXSAKA693b225r5aru1Sdkn9msXznh4R', 'ETH/USD [WSOL-USDC]'],
  ['DAY6Qr1FKgJQFvjJAhFUZUWHzx8UbbbkRmt6G6AYswWG', 'ETH/USD [USDC-USDC]'],
]);
export const gmtradeSymbol = market => GMTRADE_POOLS.get(market)?.split('/')[0];

// Pool mints and SPL token precision from gmx-io/gmx-interface at
// aec4960c1ddb802cd5895054eed394d5c2953c2a, src/config/gmsol/{markets,tokens}.ts.
export const collateralTokens = {
  USDC: { mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals:6 },
  WSOL: { mint:'So11111111111111111111111111111111111111112', decimals:9 },
  WBTC: { mint:'3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', decimals:8 },
  WETH: { mint:'7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', decimals:8 },
};
