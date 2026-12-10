// Only these full-size contracts have a spot reference and USD replay.
// Keep the broader set of history-only symbols out of order analysis.
export const orderAssets = Object.freeze(['SOL', 'BTC', 'ETH']);
export const isOrderAsset = symbol => orderAssets.includes(symbol);

export const jupiterMints = Object.freeze({
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
});
