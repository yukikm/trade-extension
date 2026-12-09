import { tr } from './i18n.js';
import { decimal, numeric, positive, UNIT } from './decimal.js';

const BAR = 300_000;
const PERCENT = 100n * UNIT;

// Both percentages refer to the local entry bar's reference price before slippage.
export function historicalExitRule({ exitMode = 'time', targetPct, stopPct }) {
  if (exitMode === 'time') return { exitMode };
  if (
    exitMode !== 'bracket' ||
    ![targetPct, stopPct].every((v) => numeric(v) && Number(v) > 0 && Number(v) < 100 && decimal(v) > 0n)
  ) {
    throw new RangeError(tr('過去の利確幅・損切幅は0より大きく100%未満にしてください。', 'Take-profit and stop-loss distances must be greater than 0% and less than 100%.'));
  }
  return { exitMode, targetPct: Number(targetPct), stopPct: Number(stopPct) };
}

// Oracle OHLC carries no executed volume. Only the explicitly labelled
// reference-price scenario may use those candles for a hypothetical fill.
export function usableReplayBar(bar, referencePrice) {
  return Boolean(bar && (positive(bar.volume) || (referencePrice && bar.volume == null)));
}

function atOpen(index, time, asOf, reason, referencePrice) {
  if (time + BAR > asOf) return { error: 'pending' };
  const bar = index.get(time);
  return usableReplayBar(bar, referencePrice) ? { time, price: bar.open, reason } : { error: 'missingBar' };
}

export function findExit(index, entryTime, deadline, entryPrice, rule, direction, asOf, referencePrice = false) {
  if (rule.exitMode === 'bracket') {
    const entry = decimal(entryPrice);
    const sign = BigInt(direction);
    const target = entry * (PERCENT + sign * decimal(rule.targetPct));
    const stop = entry * (PERCENT - sign * decimal(rule.stopPct));
    // A close-confirmed trigger is executed at the next observed open, including a gap at that execution.
    // Test barrier crossings by integer cross-products, without rounding trigger levels.
    for (let time = entryTime; time < deadline; time += BAR) {
      if (time + BAR > asOf) return { error: 'pending' };
      const bar = index.get(time, time + BAR);
      if (!usableReplayBar(bar, referencePrice)) return { error: 'missingBar' };
      const open = decimal(bar.open) * PERCENT;
      if (sign * (open - target) > 0n || sign * (stop - open) > 0n) return { error: 'gap' };
      const best = decimal(direction > 0 ? bar.high : bar.low) * PERCENT;
      const worst = decimal(direction > 0 ? bar.low : bar.high) * PERCENT;
      const tookProfit = sign * (best - target) >= 0n;
      const stopped = sign * (stop - worst) >= 0n;
      if (tookProfit && stopped) return { error: 'ambiguous' };
      if (tookProfit || stopped) return atOpen(index, time + BAR, asOf, tookProfit ? 'target' : 'stop', referencePrice);
    }
  }
  return atOpen(index, deadline, asOf, 'time', referencePrice);
}
