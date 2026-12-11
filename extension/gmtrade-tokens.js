// Pool mints and SPL token precision from gmx-io/gmx-interface at
// aec4960c1ddb802cd5895054eed394d5c2953c2a, src/config/gmsol/{markets,tokens}.ts.
export const collateralTokens = {
  USDC: { mint:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', decimals:6 },
  WSOL: { mint:'So11111111111111111111111111111111111111112', decimals:9 },
  WBTC: { mint:'3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh', decimals:8 },
  WETH: { mint:'7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs', decimals:8 },
};

export { GMTRADE_POOLS, SOL_POOLS } from './gmtrade-pools.js';
