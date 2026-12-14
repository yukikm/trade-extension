import { tr } from './i18n.js';
import { priceIndex } from './analysis.js';

const STEP = 5 * 60_000;
const SVG = 'http://www.w3.org/2000/svg';
const charts = new WeakMap();
const clock = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', hour: '2-digit', minute: '2-digit' });
const date = new Intl.DateTimeFormat('en-GB', { timeZone: 'UTC', month: '2-digit', day: '2-digit' });
const price = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 3 });

function html(tag, className, content) {
  const element = document.createElement(tag);
  element.className = className;
  if (content !== undefined) element.textContent = content;
  return element;
}

function svg(tag, attrs, content) {
  const element = document.createElementNS(SVG, tag);
  for (const [key, value] of Object.entries(attrs)) element.setAttribute(key, value);
  if (content !== undefined) element.textContent = content;
  return element;
}

function button(className, label, title, action) {
  const element = html('button', className, label);
  element.type = 'button';
  element.title = title;
  element.setAttribute('aria-label', title);
  element.addEventListener('click', action);
  return element;
}

function chartDate(time) {
  const parts = date.formatToParts(time);
  return (
    parts.find((part) => part.type === 'month').value + '/' + parts.find((part) => part.type === 'day').value
  );
}

function bars(data) {
  const byTime = new Map();
  for (const bar of data ?? []) {
    if (!Number.isSafeInteger(bar.time) || bar.time % STEP !== 0) continue;
    if (![bar.open, bar.high, bar.low, bar.close].every((n) => Number.isFinite(n) && n > 0)) continue;
    if (bar.high < Math.max(bar.open, bar.close) || bar.low > Math.min(bar.open, bar.close)) continue;
    byTime.set(bar.time, bar);
  }
  return [...byTime.values()].sort((a, b) => a.time - b.time);
}

function lowerBound(data, time) {
  let lo = 0;
  let hi = data.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (data[mid].time < time) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

function chosen(chart) {
  return chart.perp[chart.index];
}

function clampView(chart, start) {
  const earliest = chart.perp[0].time;
  const latestStart = chart.perp.at(-1).time - (chart.slots - 1) * STEP;
  return Math.max(earliest, Math.min(latestStart, start));
}

function ensureVisible(chart) {
  const time = chosen(chart).time;
  if (chart.start == null || time < chart.start || time >= chart.start + chart.slots * STEP) {
    chart.start = time - Math.floor(chart.slots / 2) * STEP;
  }
  chart.start = clampView(chart, chart.start);
}

function select(chart, index) {
  if (index < 0 || index >= chart.perp.length) return;
  const time = chart.perp[index].time;
  chart.index = index;
  ensureVisible(chart);
  draw(chart);
  chart.onSelect?.(time);
}

function page(chart, direction) {
  const count = chart.slots;
  const dest = chart.start + direction * count * STEP;
  const first = lowerBound(chart.perp, chart.start);
  const end = lowerBound(chart.perp, chart.start + count * STEP);
  const bound = direction < 0 ? first - 1 : end;
  if (bound < 0 || bound >= chart.perp.length) return;
  const index = Math.max(
    0,
    Math.min(chart.perp.length - 1, lowerBound(chart.perp, chosen(chart).time + direction * count * STEP))
  );
  chart.start = clampView(chart, dest);
  // Jump over intervals without candles, even if there are several empty pages.
  select(chart, direction < 0 ? Math.min(index, bound) : Math.max(index, bound));
}

function makeChart(container) {
  const root = html('div', 'mc-chart');
  const toolbar = html('div', 'mc-tools');
  const legend = html('div', 'mc-legend');
  legend.append(html('span', 'mc-perp-legend', tr('先物', 'Perp')), html('span', 'mc-spot-legend', tr('現物終値', 'Spot close')));
  const intervals = html('div', 'mc-intervals');
  intervals.setAttribute('role', 'group');
  intervals.setAttribute('aria-label', tr('チャートの表示期間', 'Chart range'));
  toolbar.append(legend, intervals);

  const surface = svg('svg', {
    class: 'mc-surface',
    role: 'slider',
    tabindex: '0',
    'aria-orientation': 'horizontal',
    'aria-valuemin': '1',
  });
  const footer = html('div', 'mc-footer');
  const range = html('span', 'mc-date');
  const nav = html('div', 'mc-nav');
  footer.append(range, nav);
  const empty = html('p', 'mc-empty', tr('この期間の先物ローソク足を取得できませんでした。', 'No perp candles available for this period.'));
  root.append(toolbar, surface, footer, empty);
  container.replaceChildren(root);

  const chart = {
    root,
    surface,
    range,
    toolbar,
    footer,
    empty,
    slots: 36,
    index: 0,
    start: null,
    perp: [],
    width: Math.max(240, container.clientWidth || 640),
    intervalButtons: [],
  };
  for (const hours of [1, 3, 6]) {
    const control = button('mc-interval', hours + 'H', hours + tr('時間を表示', ' hours'), () => {
      chart.slots = hours * 12;
      chart.start = null;
      ensureVisible(chart);
      draw(chart);
    });
    intervals.append(control);
    chart.intervalButtons.push(control);
  }
  chart.prev = button('mc-arrow', '‹', tr('前の期間へ', 'Previous period'), () => page(chart, -1));
  chart.next = button('mc-arrow', '›', tr('次の期間へ', 'Next period'), () => page(chart, 1));
  nav.append(chart.prev, chart.next);
  surface.addEventListener('keydown', (event) => {
    if (event.ctrlKey || event.metaKey || event.altKey || !chart.perp.length) return;
    const steps = { ArrowLeft: -1, ArrowDown: -1, ArrowRight: 1, ArrowUp: 1 };
    if (Object.hasOwn(steps, event.key)) select(chart, chart.index + steps[event.key]);
    else if (event.key === 'Home') select(chart, 0);
    else if (event.key === 'End') select(chart, chart.perp.length - 1);
    else if (event.key === 'PageUp' || event.key === 'PageDown') page(chart, event.key === 'PageUp' ? -1 : 1);
    else return;
    event.preventDefault();
  });
  surface.addEventListener('click', (event) => {
    const rect = surface.getBoundingClientRect();
    if (!rect.width || !chart.plot) return;
    const x = ((event.clientX - rect.left) * chart.width) / rect.width;
    const { left, stepX } = chart.plot;
    const slot = Math.floor((x - left) / stepX);
    if (slot < 0 || slot >= chart.slots) return;
    const time = chart.start + slot * STEP;
    const index = lowerBound(chart.perp, time);
    if (chart.perp[index]?.time === time) select(chart, index);
  });
  if (typeof ResizeObserver === 'function') {
    const observer = new ResizeObserver(([entry]) => {
      const width = Math.max(240, Math.round(entry.contentRect.width));
      if (width !== chart.width) {
        chart.width = width;
        draw(chart);
      }
    });
    observer.observe(container);
  }
  return chart;
}

function draw(chart) {
  const { surface, perp, slots, width } = chart;
  const isEmpty = !perp.length;
  chart.empty.hidden = !isEmpty;
  surface.style.display = isEmpty ? 'none' : '';
  chart.footer.hidden = chart.toolbar.hidden = isEmpty;
  if (isEmpty) return;
  chart.intervalButtons.forEach((item, i) => item.setAttribute('aria-pressed', [12, 36, 72][i] === slots));
  const start = chart.start;
  const end = start + slots * STEP;
  const series = perp.slice(lowerBound(perp, start), lowerBound(perp, end));
  const selected = chosen(chart);
  // Earlier candles use the versions known by the selected close. For candles
  // to its right, show what would have been visible at their own close.
  const spotSeries = [];
  for (let time = start; time < end; time += STEP) {
    const bar = chart.spotIndex.get(time, Math.max(time, selected.time) + STEP);
    if (bar) spotSeries.push(bar);
  }
  const left = 4,
    right = width - 58,
    top = 12,
    bottom = chart.oracle ? 217 : 165,
    volumeTop = 183,
    volumeBottom = 217;
  const height = 244;
  const stepX = (right - left) / slots;
  const x = (time) => left + ((time - start) / STEP + 0.5) * stepX;
  const high = Math.max(...series.map((b) => b.high), ...spotSeries.map((b) => b.close));
  const low = Math.min(...series.map((b) => b.low), ...spotSeries.map((b) => b.close));
  const pad = Math.max((high - low) * 0.09, high * 0.00015, 0.00001);
  const y = (val) => bottom - ((val - low + pad) / (high - low + 2 * pad)) * (bottom - top);
  const wickWidth = Math.max(1, Math.min(9, stepX * 0.62));
  const positiveVolumes = series.map((bar) => bar.volume).filter((n) => Number.isFinite(n) && n > 0);
  const maxVolume = chart.oracle ? 0 : Math.max(0, ...positiveVolumes);
  chart.plot = { left, stepX };
  surface.setAttribute('viewBox', '0 0 ' + width + ' ' + height);
  surface.setAttribute('aria-valuemax', perp.length);
  surface.setAttribute('aria-valuenow', chart.index + 1);
  surface.setAttribute(
    'aria-valuetext',
    chartDate(selected.time) +
      ' ' +
      clock.format(selected.time) +
      tr(' UTC 始値 ', ' UTC · Open ') +
      price.format(selected.open) +
      tr(' 高値 ', ' High ') +
      price.format(selected.high) +
      tr(' 安値 ', ' Low ') +
      price.format(selected.low) +
      tr(' 終値 ', ' Close ') +
      price.format(selected.close) +
      ' ' + chart.unit
  );
  const layer = document.createDocumentFragment();
  const line = (x1, y1, x2, y2, cls) => layer.append(svg('line', { x1, y1, x2, y2, class: cls }));
  const label = (tx, ty, value, anchor = 'start') =>
    layer.append(svg('text', { x: tx, y: ty, 'text-anchor': anchor, class: 'mc-tick' }, value));
  const cursorX = x(selected.time);
  layer.append(
    svg('rect', {
      x: cursorX - stepX / 2,
      y: top,
      width: stepX,
      height: volumeBottom - top,
      class: 'mc-band',
    })
  );
  for (let i = 0; i < 4; i++) {
    const value = high + pad - (i * (high - low + 2 * pad)) / 3;
    line(left, y(value), right, y(value), 'mc-grid');
    if (Math.abs(y(value) - y(selected.close)) > 15) label(right + 5, y(value) + 3, price.format(value));
  }
  line(left, volumeBottom, right, volumeBottom, 'mc-baseline');
  line(cursorX, top, cursorX, volumeBottom, 'mc-cursor');
  for (const bar of series) {
    const cx = x(bar.time);
    const up = bar.close >= bar.open ? 'mc-up' : 'mc-down';
    line(cx, y(bar.high), cx, y(bar.low), up + ' mc-wick');
    layer.append(
      svg('rect', {
        x: cx - wickWidth / 2,
        y: Math.min(y(bar.open), y(bar.close)),
        width: wickWidth,
        height: Math.max(1.4, Math.abs(y(bar.close) - y(bar.open))),
        class: up,
      })
    );
    if (maxVolume > 0 && Number.isFinite(bar.volume) && bar.volume > 0) {
      const h = (bar.volume / maxVolume) * (volumeBottom - volumeTop);
      layer.append(
        svg('rect', {
          x: cx - wickWidth / 2,
          y: volumeBottom - h,
          width: wickWidth,
          height: h,
          class: up + ' mc-volume',
        })
      );
    }
  }
  if (spotSeries.length) {
    const path = spotSeries
      .map(
        (bar, i) =>
          (i && spotSeries[i - 1].time === bar.time - STEP ? 'L' : 'M') + x(bar.time) + ',' + y(bar.close)
      )
      .join(' ');
    layer.append(svg('path', { d: path, class: 'mc-spot' }));
  }
  const closeY = y(selected.close);
  line(cursorX, closeY, right, closeY, 'mc-guide');
  layer.append(svg('circle', { cx: cursorX, cy: closeY, r: 3.1, class: 'mc-point' }));
  layer.append(
    svg('rect', { x: right + 1, y: closeY - 9, width: 55, height: 18, rx: 3, class: 'mc-price-tag' })
  );
  layer.append(
    svg(
      'text',
      { x: right + 28, y: closeY + 3.5, 'text-anchor': 'middle', class: 'mc-tag-text' },
      price.format(selected.close)
    )
  );
  if (!chart.oracle) label(left + 1, volumeTop - 4, tr('先物出来高', 'Perp volume'));
  const divisions = width >= 550 ? 5 : width >= 375 ? 4 : 2;
  for (let i = 0; i <= divisions; i++) {
    const time = start + Math.round((i * (slots - 1)) / divisions) * STEP;
    label(x(time), height - 6, clock.format(time), i === 0 ? 'start' : i === divisions ? 'end' : 'middle');
  }
  surface.replaceChildren(layer);
  const firstTime = series[0].time;
  const lastTime = series.at(-1).time;
  const sameDay = Math.floor(firstTime / 86_400_000) === Math.floor(lastTime / 86_400_000);
  chart.range.textContent =
    chartDate(firstTime) +
    ' ' +
    clock.format(firstTime) +
    ' – ' +
    (sameDay ? '' : chartDate(lastTime) + ' ') +
    clock.format(lastTime) +
    ' UTC';
  chart.prev.disabled = start <= perp[0].time;
  chart.next.disabled = end > perp.at(-1).time;
}

/** Update an existing chart in place so keyboard selection retains focus. */
export function renderChart(container, { perp = [], spot = [], selectedTime, onSelect, oracle = false, unit = 'USD' }) {
  let chart = charts.get(container);
  if (!chart || chart.root.parentNode !== container) {
    chart = makeChart(container);
    charts.set(container, chart);
  }
  if (chart.oracle !== oracle || chart.unit !== unit) {
    chart.oracle = oracle;
    chart.unit = unit;
    chart.root.querySelector('.mc-perp-legend').textContent = oracle ? tr('オラクル', 'Oracle') :
      tr('先物', 'Perp') + (unit === 'USD' ? '' : ' · ' + unit);
    chart.root.querySelector('.mc-spot-legend').textContent = tr('現物終値', 'Spot close') + (unit === 'USD' ? '' : ' · USD');
    chart.surface.setAttribute('aria-label', (oracle
      ? tr('オラクル5分足を選択。', 'Select a 5-minute oracle candle. ')
      : tr('先物5分足を選択。', 'Select a 5-minute perp candle. ')) +
      tr('左右キーで1本移動、HomeとEndで先頭または最新の足に移動', 'Use arrow keys to move one candle, Home for the first and End for the latest.'));
  }
  if (perp !== chart.perpInput) {
    chart.perpInput = perp;
    chart.perp = bars(perp);
  }
  if (spot !== chart.spotInput) {
    chart.spotInput = spot;
    chart.spotIndex = priceIndex(spot, Infinity);
  }
  chart.onSelect = onSelect;
  if (chart.perp.length) {
    const index = Number.isFinite(selectedTime) ? lowerBound(chart.perp, selectedTime) : -1;
    chart.index = chart.perp[index]?.time === selectedTime && index >= 0 ? index : chart.perp.length - 1;
    ensureVisible(chart);
  }
  draw(chart);
}
