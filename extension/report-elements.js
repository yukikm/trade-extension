import { tr } from './i18n.js';
import { reviewUsd as usd } from './review-money.js';

function el(tag, text = '', cls = '') {
  const node = document.createElement(tag);
  if (cls) node.className = cls;
  if (text) node.textContent = text;
  return node;
}
function group(tag, cls, ...children) {
  const node = el(tag, '', cls);
  node.append(...children);
  return node;
}
const pct = new Intl.NumberFormat('en-US', {maximumFractionDigits:12, useGrouping:false});
const percent = value => pct.format(value) + '%';
const rate = stats => stats.count ? percent(Math.round(stats.winRate * 1000) / 10) : '—';
const number = text => el('span', text, 'num');
const smallAmount = new Intl.NumberFormat('en-US', {maximumSignificantDigits:10});
function amount(value) {
  const node = el('span', usd(value), 'num ' + (value > 0 ? 'gain' : value < 0 ? 'loss' : ''));
  if (Math.abs(value) > 0 && Math.abs(value) < 0.01)
    node.title = (value < 0 ? '-$' : '+$') + smallAmount.format(Math.abs(value));
  return node;
}
const pair = row => row.exitMode === 'time' ? tr('時間のみ','Time only')
  : percent(row.targetPct) + ' / ' + percent(row.stopPct);
const rule = row => row.exitMode === 'time' ? tr('時間で決済','Timed exit')
  : tr('利確 ' + percent(row.targetPct) + '・損切 ' + percent(row.stopPct),
    'Target ' + percent(row.targetPct) + ' · Stop ' + percent(row.stopPct));
const note = text => el('p', text, 'note');
const count = n => tr(n + '件', n + (n === 1 ? ' trade' : ' trades'));
function table(labels, rows, title) {
  const header = group('tr', '', ...labels.map(label => {
    const th = el('th',label);
    th.scope = 'col';
    return th;
  }));
  const body = el('tbody');
  for (const [label, ...values] of rows) {
    const th = group('th', '', label);
    th.scope = 'row';
    body.append(group('tr', '', th, ...values.map(value => group('td','',value))));
  }
  const result = group('table','',group('thead','',header),body);
  result.setAttribute('aria-label',title);
  return result;
}

export { el, group, number, amount, rule, pair, rate, percent, note, count, table };
