const assert = require('node:assert/strict');

// The crosshair may report wall time. The chart time scale and the public
// five-minute bars use UTC, including when the search crosses midnight.
module.exports = function bulkChartWindow(symbol, loadDay) {
  const days = new Map();
  return async (utc, { wall, offset }, minutes) => {
    assert.ok(Number.isSafeInteger(utc) && utc > 0 && utc % (minutes * 60) === 0 &&
      (wall === utc || wall === utc + offset / 1000), 'BULK crosshair and chart UTC disagree');
    const start = utc * 1000, day = Math.floor(start / 86_400_000);
    if (!days.has(day)) days.set(day, await loadDay(symbol + '-USD', start));
    const interval = days.get(day).filter(bar => bar.time >= start && bar.time < start + minutes * 60_000);
    return interval.length === minutes / 5 && interval.some(bar => bar.volume > 0);
  };
};
