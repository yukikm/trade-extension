import { tr } from './i18n.js';
// Compare only information visible when a new position began. A later scale-in
// changes total entry value, but has no effect on this opening-fill comparison.
import { previousClosedPositions, withinSettlementWait } from './review.js';
import { decimal, displayValue, numeric, positive, UNIT } from './decimal.js';

const AMOUNT = new Intl.NumberFormat(tr('ja-JP', 'en-US'), { style: 'currency', currency: 'USD' });

function firstExecutionValue(position) {
  const fill = position.events?.[0];
  if (position.native && position.venue === 'jupiter' && fill?.type === 'usdFill' &&
      fill.time === position.openedAt && positive(fill.sizeUsd)) return decimal(fill.sizeUsd) * UNIT;
  if (
    fill?.type !== 'fill' ||
    fill.time !== position.openedAt ||
    !positive(fill.quantity) ||
    !positive(fill.price)
  )
    return null;
  const qty = decimal(fill.quantity),
    price = decimal(fill.price);
  return qty > 0n && price > 0n ? qty * price : null;
}

function statistics(positions) {
  const nets = positions
    .map((p) => decimal(p.netExact ?? p.net))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const count = nets.length;
  let gained = 0n,
    lost = 0n;
  for (const net of nets) {
    if (net > 0n) gained += net;
    if (net < 0n) lost -= net;
  }
  const total = gained - lost;
  const tailCount = Math.ceil(count / 10);
  const tail = nets.slice(0, tailCount).reduce((sum, net) => sum + net, 0n);
  return {
    count,
    total: displayValue(total),
    gain: displayValue(gained),
    loss: displayValue(lost),
    mean: count ? displayValue(total / BigInt(count)) : null,
    tailMean: tailCount ? displayValue(tail / BigInt(tailCount)) : null,
  };
}

export function analyzeBehavior({ positions, sample = positions, waitMinutes = 30 }) {
  if (!Number.isInteger(waitMinutes) || waitMinutes < 1 || waitMinutes > 1440)
    throw new Error(tr('待機時間は1〜1440分の整数で指定してください。', 'Enter a whole number of minutes from 1 to 1,440.'));
  const previous = previousClosedPositions(positions);
  const groups = { raised: [], unchangedOrLower: [], quick: [], waited: [], flat: [], unknown: [] };
  for (const current of sample) {
    if (!numeric(current.netExact ?? current.net)) continue;
    const prior = previous.get(current.id);
    if (!prior || !numeric(prior.netExact ?? prior.net)) {
      groups.unknown.push(current);
      continue;
    }
    const before = decimal(prior.netExact ?? prior.net);
    if (before < 0n) {
      (withinSettlementWait(current, prior, waitMinutes) ? groups.quick : groups.waited).push(current);
    } else if (before > 0n) {
      const prevSize = firstExecutionValue(prior),
        size = firstExecutionValue(current);
      if (prevSize == null || size == null) groups.unknown.push(current);
      else (size > prevSize ? groups.raised : groups.unchangedOrLower).push(current);
    } else groups.flat.push(current);
  }
  return Object.fromEntries(Object.entries(groups).map(([k, rows]) => [k, statistics(rows)]));
}

const node = (tag, text) => {
  const element = document.createElement(tag);
  if (text != null) element.textContent = text;
  return element;
};
const money = (usd) => (usd == null ? '—' : AMOUNT.format(usd));

export function renderBehavior(container, { positions, sample = positions }) {
  const details = node('details');
  details.className = 'review-help';
  const input = node('input'),
    label = node('label', tr('損失後の待機時間（分） ', 'Wait after a loss (min) '));
  input.type = 'number';
  input.min = '1';
  input.max = '1440';
  input.step = '1';
  input.value = '30';
  label.append(input);
  const form = node('div');
  form.className = 'review-tools';
  form.append(label);
  const output = node('div');
  function draw() {
    try {
      const { raised, unchangedOrLower, quick, waited, flat, unknown } = analyzeBehavior({
        positions,
        sample,
        waitMinutes: input.valueAsNumber,
      });
      const table = node('table');
      table.className = 'review-table';
      const header = table.createTHead().insertRow();
      for (const name of [tr('エントリー条件', 'Entry condition'), tr('件数', 'Count'), tr('純損益合計', 'Total net P&L'), tr('1回平均', 'Avg. per trade'), tr('下位10%平均', 'Worst 10% avg.')]) {
        const th = node('th', name);
        th.scope = 'col';
        header.append(th);
      }
      const body = table.createTBody();
      for (const [name, stats] of [
        [tr('利益後・元本増', 'After a win · larger size'), raised],
        [tr('利益後・据え置き／減額', 'After a win · same or smaller size'), unchangedOrLower],
        [tr('損失後・待機時間内', 'After a loss · during wait'), quick],
        [tr('損失後・待機時間経過', 'After a loss · after wait'), waited],
      ]) {
        const row = body.insertRow();
        for (const text of [name, stats.count, money(stats.total), money(stats.mean), money(stats.tailMean)])
          row.insertCell().textContent = text;
      }
      const wrap = node('div');
      wrap.className = 'review-scroll';
      wrap.append(table);
      const comparison = node(
        'p',
        tr('待機時間内の ' +
          quick.count +
          '件を個別に見送った場合、回避する損失 ' +
          money(quick.loss) +
          '、見送る利益 ' +
          money(quick.gain) +
          '。記録済みの純損益との差額 ' +
          money(quick.total === 0 ? 0 : -quick.total) +
          '。', `Skipping all ${quick.count} entries during the wait would avoid ${money(quick.loss)} in losses and forgo ${money(quick.gain)} in gains. Change from actual net P&L ${money(quick.total === 0 ? 0 : -quick.total)}.`)
      );
      const missing = sample.filter(p => !numeric(p.netExact ?? p.net)).length;
      output.replaceChildren(
        wrap,
        comparison,
        node(
          'small',
          tr('直前の決済が損益ゼロ ' +
            flat.count +
            '件、初回・順序・サイズ・直前の損益が不明 ' +
            unknown.count +
            '件、今回の純損益が未確認のため集計対象外 ' + missing + '件。下位10%の件数は端数切り上げ。後続取引の時刻・数量・結果を固定して過去の実績を比較しています。', `Break-even previous trades ${flat.count} · first entry or unknown timing, size or previous P&L ${unknown.count}. Excluded trades with unavailable net P&L: ${missing}. The worst 10% count rounds up. Later trades keep their original times, sizes and results.`)
        )
      );
    } catch (error) {
      output.textContent = error.message;
    }
  }
  input.addEventListener('input', draw);
  details.append(
    node('summary', tr('勝った後のサイズと損失後の再エントリーを比較', 'Compare sizing after wins and re-entry after losses')),
    node(
      'p',
      sample[0]?.native && sample[0].venue === 'jupiter'
        ? tr('同じ口座で開始直前に決済した取込済み建玉を基準に、最初の約定のUSDサイズで比較します。',
          'Uses the first fill’s USD size and the last imported position closed on this account before entry.')
        : tr('同じ取引所・口座・サブ口座で、エントリー直前に完了した建玉を基準にします。元本は最初の約定の数量×価格（USD）で比較します。', 'Uses the most recent position closed before entry on the same exchange, account and subaccount. Size is the quantity of the first fill times its USD price.')
    ),
    form,
    output
  );
  draw();
  container.replaceChildren(details);
}
