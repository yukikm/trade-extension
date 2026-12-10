import { tr } from './i18n.js';
import { decimal, textAmount } from './decimal.js';
import { el, table, pnl } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { gmtradeReviewDetails } from './gmtrade.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { summarizeTrades } from './similar-trades.js';

const money = value => reviewUsd(value, false);
const time = ms => new Date(ms).toISOString().replace('T', ' ').slice(0, 19);
const actions = { '新規': 'Open', '増玉': 'Add', '部分決済': 'Reduce', '決済': 'Close' };

export function nativeNote(venue) {
  const messages = {
    phoenix: tr('Phoenixの決済集計と個別約定を照合済みです。資金調達は支払いが正、受け取りが負です。1 USDCを1 USDとして集計します。',
      'Phoenix fills reconcile with the settlement. Funding paid is positive and funding received is negative. Assumes 1 USDC = 1 USD.'),
    jupiter: tr('Jupiterの建玉と照合できた決済のみです。サイズはUSD建てで、借入料は合計手数料から分けて表示します。保有時間別の試算には各入口のUSD元本とPyth参照価格を使います。',
      'Only closes verified against Jupiter positions are included. Sizes are in USD. Borrow fees are shown separately. Exit simulations use USD entry sizes and Pyth reference prices.'),
    gmtrade: gmtradeScopeNote() + tr(
      ' 履歴が途切れた建玉、未照合の取引JSON、資金調達の受領が不明な建玉は取引純損益の集計外です。',
      ' Incomplete histories, unverified local files and unresolved funding claims are excluded from trade net P&L.'),
  };
  return el('p', messages[venue], 'review-similar');
}

export function gmtradeSummary(rows) {
  const total = rows.reduce((sum, p) => sum + decimal(p.grossExact), 0n);
  const stats = summarizeTrades(rows.map(p => ({
    closedAt: p.closedAt, netExact: p.tradeNetExact, costExact: p.tradeCostExact,
  })));
  const headers = [tr('該当', 'Matches'), tr('費用控除前の損益合計', 'Total gross P&L'),
    tr('1回平均（費用前）', 'Avg. gross P&L'), tr('費用照合済み', 'Costs verified')];
  const cells = [tr(`${rows.length}件`, String(rows.length)), pnl(rows.length ? textAmount(total) : null),
    pnl(rows.length ? textAmount(total / BigInt(rows.length)) : null), stats.count + ' / ' + rows.length];
  if (stats.count) {
    headers.push(tr('取引純損益合計', 'Total trade net P&L'), tr('1回平均（費用後）', 'Avg. trade net'),
      tr('控除した費用', 'Costs deducted'), tr('勝ち / 負け / 同額', 'Wins / losses / flat'));
    cells.push(pnl(stats.exact.total), pnl(stats.exact.mean), money(stats.exact.cost),
      [stats.wins, stats.losses, stats.flat].join(' / '));
  }
  return table(headers, [cells]);
}

export function nativeEvents(p) {
  if (p.venue === 'gmtrade') return gmtradeReviewDetails(p);
  const box = el('div');
  box.append(el('p', tr('建玉ID ', 'Position ID ') + (p.positionId ?? p.nativeId)));
  if (p.venue !== 'jupiter') return box;
  box.append(el('p', tr(
    `純損益 ${reviewUsd(p.netExact)} ／ 費用前 ${reviewUsd(p.grossExact)} ／ 手数料（借入を除く）${money(p.feesExact)} ／ 借入料 ${money(p.borrowExact)}`,
    `Net P&L ${reviewUsd(p.netExact)} · Gross P&L ${reviewUsd(p.grossExact)} · Fees excluding borrow ${money(p.feesExact)} · Borrow fees ${money(p.borrowExact)}`
  )), table(
    [tr('時刻 UTC', 'Time (UTC)'), tr('明細', 'Event'), tr('サイズ変動額', 'Size change (USD)'),
      tr('取引後のサイズ', 'Size after trade'), tr('約定価格', 'Fill price'), tr('担保移動額', 'Collateral moved'),
      tr('損益（費用前）', 'Gross P&L'), tr('手数料（借入を除く）', 'Fees excl. borrow'), tr('借入料', 'Borrow fee'), tr('取引ID', 'Transaction ID')],
    p.events.map(e => {
      const transfer = e.type === 'collateral';
      const label = transfer ? (Number(e.collateralUsdDelta) < 0 ? tr('担保追加', 'Add collateral') : tr('担保引出', 'Withdraw collateral'))
        : tr(e.action, actions[e.action]);
      return [time(e.time), label, transfer ? '—' : money(e.sizeUsd), money(e.remainingUsd), money(e.price),
        transfer ? money(e.collateralUsdDelta.replace(/^-/, '')) : '—', reviewUsd(e.gross), money(e.fee), money(e.borrow), e.id];
    })
  ), el('small', tr('外部スワップ費用・ネットワーク手数料は含みません。', 'Excludes external swap and network fees.')));
  return box;
}
