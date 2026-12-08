// Compare only information visible when a new position began. A later scale-in
// changes total entry value, but has no effect on this opening-fill comparison.
import { previousClosedPositions } from './review.js';
import { decimal, displayValue, positive } from './decimal.js';

const AMOUNT = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'USD' });

function firstExecutionValue(position) {
  const fill = position.events?.[0];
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
    throw new Error('待機時間は1〜1440分の整数で指定してください。');
  const previous = previousClosedPositions(positions);
  const groups = { raised: [], unchangedOrLower: [], quick: [], waited: [], flat: [], unknown: [] };
  for (const current of sample) {
    const prior = previous.get(current.id);
    if (!prior) {
      groups.unknown.push(current);
      continue;
    }
    const before = decimal(prior.netExact ?? prior.net);
    if (before < 0n) {
      (current.openedAt - prior.closedAt < waitMinutes * 60_000 ? groups.quick : groups.waited).push(current);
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
    label = node('label', '損失後の待機時間（分） ');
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
      for (const name of ['エントリー条件', '件数', '純損益合計', '1回平均', '下位10%平均']) {
        const th = node('th', name);
        th.scope = 'col';
        header.append(th);
      }
      const body = table.createTBody();
      for (const [name, stats] of [
        ['利益後・元本増', raised],
        ['利益後・据え置き／減額', unchangedOrLower],
        ['損失後・待機時間内', quick],
        ['損失後・待機時間経過', waited],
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
        '待機時間内の ' +
          quick.count +
          '件を個別に見送った場合、回避する損失 ' +
          money(quick.loss) +
          '、見送る利益 ' +
          money(quick.gain) +
          '。記録済みの純損益との差額 ' +
          money(quick.total === 0 ? 0 : -quick.total) +
          '。'
      );
      output.replaceChildren(
        wrap,
        comparison,
        node(
          'small',
          '直前の決済が損益ゼロ ' +
            flat.count +
            '件、初回・順序・サイズ不明 ' +
            unknown.count +
            '件。下位10%の件数は端数切り上げ。後続取引の時刻・数量・結果を固定して過去の実績を比較しています。'
        )
      );
    } catch (error) {
      output.textContent = error.message;
    }
  }
  input.addEventListener('input', draw);
  details.append(
    node('summary', '勝った後のサイズと損失後の再エントリーを比較'),
    node(
      'p',
      '同じ取引所・口座・サブ口座で、エントリー直前に完了した建玉を基準にします。元本は最初の約定の数量×価格（USD）で比較します。'
    ),
    form,
    output
  );
  draw();
  container.replaceChildren(details);
}
