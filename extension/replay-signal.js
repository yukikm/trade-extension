const MINUTE = 60_000;
const BAR = 5 * MINUTE;
const HOUR = 60 * MINUTE;

export const isReplaySignal = mode => ['threshold', 'similar', 'hourly'].includes(mode);

// Select decision times before examining any execution bars. Missing fills
// cannot change the sample window or move the training/holdout boundary.
export function replaySchedule(mode, asOf, spotIndex, reference, frozen) {
  if (mode === 'hourly') {
    // Entry times in [asOf - 72h, asOf). Decisions precede entries by one
    // bar. Never let a sparse archive create more than 72 scheduled entries.
    const endHour = Math.ceil(asOf / HOUR);
    const firstHour = Math.max(1, endHour - 72);
    const slots = Math.max(0, endHour - firstHour);
    const start = firstHour * HOUR - BAR;
    const times = Array.from({ length: slots }, (_, i) => start + i * HOUR);
    return { start, end: times.at(-1), slots, interval: HOUR, times };
  }

  let first = Infinity, last = -Infinity;
  for (const time of spotIndex.keys()) {
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  const similar = mode === 'similar';
  const firstDecision = first + (similar ? 13 : 4) * BAR;
  // The latest closed spot candle is the reference, never a historical
  // candidate. Do not substitute another rule when that candle is missing.
  const lastDecision = similar
    ? (frozen ? Math.floor(asOf / BAR) * BAR - BAR : reference?.time ?? -Infinity)
    : Math.min(last + BAR, asOf);
  const offset = similar ? 0 : 20 * MINUTE;
  const interval = similar ? BAR : HOUR;
  const start = Math.ceil((firstDecision - offset) / interval) * interval + offset;
  const end = Math.floor((lastDecision - offset) / interval) * interval + offset;
  const slots = Math.max(0, (end - start) / interval + 1);
  // Only visit observed decision bars, even across years-long gaps.
  const times = [];
  for (const t of spotIndex.keys()) {
    const time = t + BAR;
    if (time % interval === offset && time >= start && time <= end) times.push(time);
  }
  return { start, end, slots, interval, times };
}
