import { tr } from './i18n.js';
import { compareStreaks, streakDepths } from './streaks.js';
import { button, choice, el, pnl, pnlPlot, table } from './review-elements.js';
import { reviewUsd } from './review-money.js';

const labels = { win: tr('連勝後', 'After wins'), loss: tr('連敗後', 'After losses'), other: tr('その他', 'Other'), held: tr('判定保留', 'Unclassified') };
const reasons = { short: tr('履歴不足', 'Insufficient history'), tie: tr('同時刻で順序不明', 'Tied timestamps'), missing: tr('直前の純損益不明', 'Prior net P&L missing') };
const pageSize = 10;
const usd = value => reviewUsd(value, false);
const utc = (time, tail = '') => (new Date(time).toISOString().slice(0, -1).replace('T', ' ') + tail)
  .replace(/\.000$/, '').replace(/:00$/, '');

function evidence({ prior, reason }) {
  const list = el('div', null, 'streak-evidence');
  if (reason) list.append(el('span', reasons[reason]));
  for (const p of prior) {
    const line = el('span');
    line.append(utc(p.closedAt, p.events.at(-1).subMs) + tr('　', ' · ') + p.symbol + ' ', pnl(p.netExact));
    list.append(line);
  }
  return list;
}

function skipTable(report) {
  const section = el('section', null, 'streak-skip');
  const heading = el('h4', tr('該当する建玉を見送った場合', 'If these positions had been skipped'));
  heading.append(el('span', tr('対象全体の実績 ', 'Actual total ')), pnl(report.total));
  section.append(
    heading,
    table(
      [tr('見送る条件', 'Skip'), tr('回避する損失', 'Losses avoided'), tr('見送る利益', 'Gains forgone'), tr('見送り後の純損益', 'Net P&L after skipping'), tr('実績との差', 'Vs. actual')],
      ['win', 'loss'].map(key => {
        const { skip } = report.groups[key];
        return [labels[key], usd(skip?.avoided), usd(skip?.forgone), pnl(skip?.remaining), pnl(skip?.difference)];
      })
    ),
    el('small', tr('各行を別々に試算。該当する建玉の純損益だけを除き、判定保留分と後続取引は実績のまま残します。注文や休止設定は変わりません。', 'Each row excludes only the net P&L of matching positions. Unclassified positions stay in the total. Later trades keep their original results and classifications. Orders and pause settings are unchanged.'))
  );
  return section;
}

export function createStreakComparison({ onInspect, demo }) {
  const panel = el('details', null, 'review-help review-streaks');
  const controls = el('div', null, 'review-tools');
  const coverage = el('span'), summary = el('div'), breakdown = el('section', null, 'streak-positions');
  coverage.setAttribute('role', 'status');
  let positions = [], sample = [], report, depth = 2, selected = '', page = 0;
  const selector = choice(tr('連続回数', 'Streak length'), streakDepths.map(n => [String(n), n + tr('回以上', '+')]), String(depth), value => {
    depth = Number(value);
    page = 0;
    render();
  });
  controls.append(selector, coverage);
  const list = el('div'), pager = el('div', null, 'review-tools');
  const prev = button(tr('前の10件', 'Previous 10'), () => { page--; drawPositions(); });
  const next = button(tr('次の10件', 'Next 10'), () => { page++; drawPositions(); });
  const range = el('span');
  range.setAttribute('role', 'status');
  pager.append(prev, range, next);
  breakdown.append(list, pager);
  panel.append(
    el('summary', tr('連勝・連敗後の損益を比較', 'Compare P&L after winning and losing streaks')),
    el('p', tr('建玉を開く直前の決済を指定回数分だけ調べます。すべて利益なら「連勝後」、すべて損失なら「連敗後」、勝敗が混じる場合や損益ゼロを含む場合は「その他」です。', 'For each entry, we check the selected number of previous closes. All wins count as a winning streak, all losses as a losing streak. Mixed results or a break-even trade count as Other.')),
    controls, summary, breakdown
  );

  function drawPositions() {
    const rows = report.groups[selected]?.rows;
    breakdown.hidden = !rows?.length;
    if (breakdown.hidden) {
      list.replaceChildren();
      return;
    }
    const start = page * pageSize, visible = rows.slice(start, start + pageSize);
    pager.hidden = rows.length <= pageSize;
    prev.disabled = page === 0;
    next.disabled = start + pageSize >= rows.length;
    range.textContent = tr((start + 1) + '〜' + (start + visible.length) + '件 ／ ' + rows.length + '件', `${start + 1}–${start + visible.length} of ${rows.length}`);
    list.replaceChildren(
      el('h4', tr(labels[selected] + 'の建玉　' + rows.length + '件', `${labels[selected]} · ${rows.length}`)),
      el('small', tr('開始日時を選ぶと、該当する建玉の約定明細が開きます。', 'Select an entry time to view the fills for that position.')),
      table(
        [tr('開始 UTC', 'Opened (UTC)'), tr('銘柄・方向', 'Market and side'), tr('純損益', 'Net P&L'), tr('直前の決済 UTC（新しい順）', 'Previous closes (UTC, latest first)')],
        visible.map(row => {
          const p = row.position;
          const inspect = button(utc(p.openedAt, p.events[0].subMs), () => onInspect(p));
          const market = p.symbol + (p.side === 'long' ? tr(' ロング', ' Long') : tr(' ショート', ' Short'));
          inspect.setAttribute('aria-label', tr(inspect.textContent + ' UTC 開始の' + market + 'の約定明細', `View fills for ${market} opened at ${inspect.textContent} UTC`));
          return [inspect, market, pnl(p.netExact), evidence(row)];
        })
      )
    );
  }

  function render() {
    if (!panel.open || !sample.length) return;
    report = compareStreaks({ positions, sample, depth });
    const { groups, assessed, count, excluded } = report;
    if (!groups[selected]?.rows.length) selected = '';
    const held = Object.entries(report.reasons).filter(([, n]) => n).map(([key, n]) => tr(reasons[key] + ' ' + n + '件', `${reasons[key]} ${n}`));
    coverage.textContent = (demo ? tr('合成データ　', 'Simulated data · ') : '') + tr('判定 ' + assessed + '件 ／ 対象 ' + count + '件', `${assessed} of ${count} classified`) +
      (held.length ? tr('　' + held.join('、'), ` · ${held.join(', ')}`) : '') + (excluded ? tr('　集計外 ' + excluded + '件', ` · Excluded ${excluded}`) : '');
    const mean = pnlPlot(Object.values(groups).map(group => group.stats.exact.mean));
    const buttons = new Map();
    const stats = table(
      [tr('開始直前', 'Before entry'), tr('件数', 'Count'), tr('純損益合計', 'Total net P&L'), tr('1回平均', 'Avg. per trade'), tr('下位10%平均', 'Worst 10% avg.'), tr('費用合計', 'Total costs')],
      Object.entries(groups).map(([key, group]) => {
        const { count, exact } = group.stats;
        const label = labels[key];
        if (!count) return [label, 0, '—', '—', '—', '—'];
        const inspect = button(label, () => {
          selected = selected === key ? '' : key;
          page = 0;
          for (const [k, b] of buttons) b.setAttribute('aria-expanded', String(selected === k));
          drawPositions();
          if (selected) {
            const heading = list.querySelector('h4');
            heading.tabIndex = -1;
            heading.focus({ preventScroll: true });
            if (heading.getBoundingClientRect().top > innerHeight - 180)
              heading.scrollIntoView({ block: 'start' });
          }
        });
        inspect.setAttribute('aria-expanded', String(selected === key));
        buttons.set(key, inspect);
        return [inspect, count, pnl(exact.total), mean(exact.mean), pnl(exact.tailMean), usd(exact.cost)];
      })
    );
    stats.querySelector('table').dataset.streakStats = '';
    summary.replaceChildren(
      stats,
      el('small', tr('条件名を選ぶと、該当する建玉と直前の決済を下に表示します。下位10%の件数は端数切り上げ。', 'Select a group to see the positions and their preceding closes below. The worst 10% count rounds up.')),
      el('small', tr('判定には絞り込み前の同じ取引所・口座・サブ口座の全銘柄を使います。取込範囲外の取引や当時の配信遅延は反映されません。', 'Streaks use all markets on the same exchange, account and subaccount before filtering. Trades outside the imported history and reporting delays are excluded.')),
      skipTable(report)
    );
    drawPositions();
  }

  panel.addEventListener('toggle', render);
  return {
    panel,
    update(history, rows) {
      if (sample.length !== rows.length || rows.some((p, i) => sample[i] !== p)) {
        selected = '';
        page = 0;
      }
      positions = history;
      sample = rows;
      if (panel.open && rows.length) render();
      else {
        report = null;
        summary.replaceChildren();
        list.replaceChildren();
        breakdown.hidden = true;
        coverage.textContent = '';
      }
    },
  };
}
