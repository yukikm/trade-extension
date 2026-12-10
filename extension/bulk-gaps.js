import { tr } from './i18n.js';
import { decimal, numeric, textAmount } from './decimal.js';

// Unresolved source evidence is kept outside the ledger. Later confirmation
// removes matching rows only in their original owner, market and account lane.
const lane = r => JSON.stringify([r.account, r.symbol, r.subaccount ?? null]);
const id = r => JSON.stringify([r.type, r.id]);
// Match an unscoped fragment only if its source coordinates and all recorded
// economics agree with one verified lane. Another lane can reuse an event ID.
const exactAmount = value => {
  if (!numeric(value)) return value ?? null;
  const amount = decimal(value,{exact:true});
  return amount === null ? String(value) : textAmount(amount);
};
const economics = r => JSON.stringify([r.account,r.symbol,r.type,r.id,r.time,r.subMs ?? '',r.side ?? null,
  exactAmount(r.quantity),exactAmount(r.price),r.orderId ?? null,r.receiptField,exactAmount(r.receiptRaw)]);

export function updateBulkGaps(saved = [], owner, observed, verified) {
  if (!Array.isArray(observed)) return saved;
  const next = new Map(observed.map(g => [lane(g), { ...g, fragments: [...g.fragments] }]));
  const confirmed = new Map(), bySource = new Map();
  for (const row of verified) {
    if (row.account !== owner || row.venue !== 'bulk' || row.allocation === 'account') continue;
    const key = lane(row);
    if (!confirmed.has(key)) confirmed.set(key, new Set());
    confirmed.get(key).add(id(row));
    const source = economics(row);
    bySource.set(source,bySource.has(source) ? null : key);
  }
  for (const prior of saved) {
    if (prior.account !== owner) { next.set(lane(prior), prior); continue; }
    const key = lane(prior), current = next.get(key);
    const found = new Set(current?.fragments.map(id));
    const retained = prior.fragments.filter(row => !found.has(id(row)) && !confirmed.get(key)?.has(id(row)) &&
      !(prior.subaccount === '?' && row.receiptField && row.receiptRaw != null && bySource.get(economics(row))));
    if (current) current.fragments.push(...retained);
    else if (retained.length || (!prior.fragments.length && !confirmed.has(key))) next.set(key, { ...prior, fragments: retained });
  }
  return [...next.values()];
}

const node = (tag, text) => {
  const element = document.createElement(tag);
  element.textContent = text;
  return element;
};
const reasons = {
  start: ['取得範囲の開始より前の残高・最初の建玉が不明', 'Balance before the window and initial opening are unknown'],
  range: ['約定・資金調達・決済を同じ範囲で確認できません', 'Fill, funding and settlement coverage is incomplete or inconsistent'],
  scope: ['対象のサブ口座・残高を特定できません', 'The subaccount or its balance could not be verified'],
  snapshot: ['取得前後の保有建玉または決済履歴が一致しません', 'The bracketing positions or settlement records could not be reconciled'],
  balance: ['残数量または残りの原価が一致しません', 'Remaining quantity or cost basis does not match'],
  funding: ['資金調達の対象数量・受払または開始残高が不明です', 'Funding size, receipts or opening balance could not be reconciled'],
  receipts: ['手数料または実現損益が一致しません', 'Fees or realized P&L do not match'],
  precision: ['数量が最小単位に合いません', 'Quantity is off the market increment'],
};
export function bulkGapPanel(gaps) {
  const panel = document.createElement('details');
  panel.append(node('summary', tr('BULK 照合保留の明細・不足範囲', 'Unresolved BULK records and coverage') + ' (' + gaps.length + ')'));
  for (const gap of gaps) {
    const section = document.createElement('details');
    const account = gap.subaccount === '?' ? tr('口座区分不明', 'Unknown subaccount') : gap.subaccount ?? tr('通常口座', 'Master account');
    section.append(node('summary', gap.symbol + ' · ' + account + ' · ' + tr(...reasons[gap.reason])));
    const labels = [tr('約定', 'Fills'), tr('資金調達', 'Funding'), tr('決済', 'Settlements')];
    section.append(node('p', gap.ranges.map((range, i) => {
      const label = labels[i];
      if (!range) return label + ' ' + tr('範囲不明', 'unknown range');
      const [from, to] = range.split('/');
      return label + ' ' + tr('スロット ', 'slots ') + from + '–' + to +
        (gap.complete[i] ? '' : tr('（不完全）', ' (incomplete)'));
    }).join(' · ')));
    if (gap.reason === 'start') section.append(node('p', tr('最初に確認できた約定より前の記録が必要です。', 'Earlier records are needed before the first observed fill.')));
    gap.balances.forEach((balance, i) => {
      if (balance) section.append(node('p', (i ? tr('取得後', 'After') : tr('取得前', 'Before')) +
        ' · ' + tr('残数量 ', 'Remaining ') + balance.size + ' · ' + tr('建値 ', 'Basis ') + balance.price + ' USD'));
    });
    const rows = [...gap.fragments].sort((a,b) => a.time - b.time);
    const list = document.createElement('ul'), more = node('button', tr('次の100件', 'Next 100'));
    more.type = 'button';
    let offset = 0;
    function appendRows() {
      for (const row of rows.slice(offset, offset + 100)) {
        const amount = row.type === 'fill' ? (row.side === 'buy' ? tr('買い ', 'Buy ') : tr('売り ', 'Sell ')) +
          row.quantity + ' @ ' + row.price + ' USD · ' + tr('手数料受払 ', 'Fee receipt ') + row.receiptRaw + ' USD' :
          tr('資金調達受払 ', 'Funding receipt ') + row.receiptRaw + ' USD';
        list.append(node('li', new Date(row.time).toISOString() + ' · ' + row.id + ' · ' + amount +
          (row.orderId ? ' · ' + row.orderId : '')));
      }
      offset += 100;
      more.hidden = offset >= rows.length;
    }
    more.addEventListener('click', appendRows);
    section.addEventListener('toggle', () => { if (section.open && !offset) appendRows(); });
    section.append(list, more);
    panel.append(section);
  }
  return panel;
}
