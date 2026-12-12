const assert = require('node:assert/strict');

// The browser maps an outer pointer to the frame's CSS pixels, accounting for
// borders, scaling and zoom. Retain the actual elements until the action so
// another frame, a replacement canvas or a covering control cannot qualify.
module.exports = async function chartPointer(page, frame, x, y) {
  const probe = await frame.evaluateHandle(({ x, y }) => {
    let hit;
    const bounds = element => {
      const { left, top, width, height } = element.getBoundingClientRect();
      return [left, top, width, height].join(',');
    };
    const host = window.frameElement;
    const observe = event => {
      if (!event.isTrusted || !host || event.target.tagName !== 'CANVAS') return;
      const pane = event.target.closest('[data-name="pane-widget-chart-gui-wrapper"]');
      if (!pane?.querySelector('[data-name="legend-series-item"]')) return;
      const canvas = event.target;
      hit = { canvas, pane, clientX:event.clientX, clientY:event.clientY,
        outer:bounds(host), plot:bounds(pane), inner:bounds(canvas) };
    };
    document.addEventListener('mousemove', observe, { capture:true, once:true });
    return readTime => {
      document.removeEventListener('mousemove', observe, true);
      if (!hit || host !== window.frameElement || host.contentDocument !== document ||
          !host.matches('iframe[id^="tradingview_"]') || parent.document.elementFromPoint(x, y) !== host ||
          document.elementFromPoint(hit.clientX, hit.clientY) !== hit.canvas || !hit.canvas.matches(':hover') ||
          !hit.pane.contains(hit.canvas) || bounds(host) !== hit.outer || bounds(hit.pane) !== hit.plot ||
          bounds(hit.canvas) !== hit.inner) return null;
      if (!readTime) return {};
      const rect = hit.pane.getBoundingClientRect();
      const scale = window.tradingViewApi.activeChart().getTimeScale();
      return { utc:scale.coordinateToTime((hit.clientX - rect.left) / rect.width * scale.width()) };
    };
  }, { x, y });
  await page.mouse.move(x, y);
  return {
    async check(readTime = false) {
      const hit = await probe.evaluate((inspect, requested) => inspect(requested), readTime);
      assert.ok(hit, 'Exchange chart moved or is covered. Refusing the pointer action.');
      return hit.utc;
    },
    dispose: () => probe.dispose(),
  };
};
