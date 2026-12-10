import { decimal, displayValue, numeric, UNIT } from './decimal.js';

const BAR = 300_000;

export function relativeVolume(volume, previous) {
  const valid = v => numeric(v) && v >= 0;
  if (!valid(volume) || previous.length !== 12 || !previous.every(valid)) return null;
  // Distinct decimal strings can round to the same Number. Break only
  // those ties in fixed point so the median is independent of input order.
  const sorted = [...previous].sort((a, b) => a === b ? 0 : a - b || Number(decimal(a) - decimal(b)));
  const twiceMedian = decimal(sorted[5]) + decimal(sorted[6]);
  if (twiceMedian <= 0n) return null;
  const twiceVolume = 2n * decimal(volume);
  const ratio = displayValue(twiceVolume * UNIT / twiceMedian);
  if (!Number.isFinite(ratio)) return null;
  // A rounded ratio must not turn a move across the median into equality.
  if (ratio === 1 && twiceVolume < twiceMedian) return 1 - Number.EPSILON / 2;
  if (ratio === 1 && twiceVolume > twiceMedian) return 1 + Number.EPSILON;
  return ratio;
}

const ratioFormat = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
export function formatVolumeRatio(ratio) {
  if (!Number.isFinite(ratio)) return '—';
  const fixed = ratioFormat.format(ratio || 0);
  if (ratio < 1 && fixed === '1.00') return '<1.00';
  if (ratio > 1 && fixed === '1.00') return '>1.00';
  if (ratio > 0 && fixed === '0.00') return '<0.01';
  return fixed;
}

// Use the immediately preceding twelve bars, with the revision known at the
// decision. A gap must not silently move the window back to an older volume.
export function spotFeatures(index, time, knownBy) {
  if (time + BAR > knownBy) return null;
  const bar = index.get(time, knownBy);
  if (!bar) return null;
  const previous = Array.from({ length: 12 }, (_, i) => index.get(time - (i + 1) * BAR, knownBy)?.volume);
  const change = decimal(bar.close) - decimal(bar.open);
  return {
    time,
    move: change > 0n ? 1 : change < 0n ? -1 : 0,
    rangePct: ((bar.high - bar.low) / bar.open) * 100,
    volumeRatio: relativeVolume(bar.volume, previous),
  };
}

export function hasSpotRegime(features) {
  return Number.isFinite(features?.volumeRatio) && features.volumeRatio >= 0 &&
    [-1, 0, 1].includes(features.move);
}

export function matchesSpotRegime(reference, entry) {
  return hasSpotRegime(reference) && hasSpotRegime(entry) && reference.move === entry.move &&
    (reference.volumeRatio >= 1) === (entry.volumeRatio >= 1);
}
