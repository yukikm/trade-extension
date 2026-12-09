import { reviewUsd } from './review-money.js';

export function el(tag, value, cls) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (cls) node.className = cls;
  return node;
}

export function pnl(value) {
  return el('span', reviewUsd(value), value > 0 ? 'review-positive' : value < 0 ? 'review-negative' : '');
}

// Reserve the same number of monospace digits for every label so all bars
// share one zero axis even if the amounts have different numbers of digits.
export function pnlPlot(values) {
  const scale = Math.max(...values.map(value => Math.abs(Number(value))));
  const width = Math.max(...values.map(value => reviewUsd(value).length));
  return value => {
    const amount = pnl(value);
    if (!scale || value == null) return amount;
    const plot = el('span', null, 'review-scale');
    plot.setAttribute('aria-hidden', 'true');
    const bar = el('span');
    bar.style.width = Math.abs(Number(value)) / scale * 50 + '%';
    bar.style[value < 0 ? 'right' : 'left'] = '50%';
    plot.append(bar);
    amount.classList.add('review-plotted');
    amount.style.setProperty('--amount-width', width + 'ch');
    amount.prepend(plot);
    return amount;
  };
}
export function choice(caption, choices, value, update) {
  const label = el('label', caption);
  const select = el('select');
  for (const [v, name] of choices) {
    const opt = el('option', name);
    opt.value = v;
    select.append(opt);
  }
  select.value = value;
  select.addEventListener('change', () => update(select.value));
  label.append(select);
  return label;
}
export function table(headers, rows) {
  const region = el('div', null, 'review-scroll');
  const grid = el('table', null, 'review-table');
  const head = el('thead'),
    tr = el('tr');
  for (const h of headers) tr.append(el('th', h));
  head.append(tr);
  const body = el('tbody');
  for (const row of rows) {
    const r = el('tr');
    for (const cell of row) {
      const td = el('td');
      if (cell instanceof Node) td.append(cell);
      else td.textContent = cell;
      r.append(td);
    }
    body.append(r);
  }
  grid.append(head, body);
  region.append(grid);
  return region;
}
export function button(caption, action) {
  const b = el('button', caption);
  b.type = 'button';
  b.addEventListener('click', action);
  return b;
}
