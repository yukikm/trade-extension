// Only these full-size contracts have a spot reference and USD replay.
// Keep the broader set of history-only symbols out of order analysis.
export const orderAssets = Object.freeze(['SOL', 'BTC', 'ETH']);
export const isOrderAsset = symbol => orderAssets.includes(symbol);

// Synthetic USD price scale only. Inverse sizing keeps sample notionals
// comparable across replays. These constants never value live orders.
export function replayScale(symbol) {
  if (!isOrderAsset(symbol)) throw new RangeError('Unsupported replay asset');
  return { SOL: 1, BTC: 500, ETH: 20 }[symbol];
}

export const jupiterMints = Object.freeze({
  SOL: 'So11111111111111111111111111111111111111112',
  BTC: '3NZ9JMVBmGAqocybic2c7LQCJScmgsAZ6vQqTDzcqmJh',
  ETH: '7vfCXTUXx5WJV5JADk17DUJ4ksgau7utNKj4b963voxs',
});
