import './history-market.js';

// Quick picks for the dashboard, not an allowlist. A syntactically valid
// ticker still needs independent market, contract and order evidence.
export const orderAssets = Object.freeze(['SOL', 'BTC', 'ETH']);
export const { isMarketSymbol } = globalThis.PerpAtlasHistoryMarket;
export const isOrderAsset = isMarketSymbol;

// Synthetic USD price scale only. Inverse sizing keeps sample notionals
// comparable across replays. These constants never value live orders.
export function replayScale(symbol) {
  if (!isOrderAsset(symbol)) throw new RangeError('Unsupported replay asset');
  return { BTC: 500, ETH: 20 }[symbol] ?? 1;
}

export const jupiterMints = Object.freeze({
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
});
