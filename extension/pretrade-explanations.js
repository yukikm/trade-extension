// Freeze the same numeric results shown in the dashboard. Only the closed
// vocabulary in "input" may leave this page. All amounts and links stay local.
import { decimal, numeric, textAmount } from './decimal.js';
import { currentLanguage, tr } from './i18n.js';
import { executionAmount, reviewUsd as money } from './review-money.js';
import { formatVolumeRatio, matchesSpotRegime } from './spot-regime.js';

const request = (task, scope, basis, facts, limit) =>
  ({ version: 2, locale: currentLanguage(), task, scope, basis, facts, limits: [limit] });
const sign = n => n > 0 ? 'positive' : n < 0 ? 'negative' : 'flat';
const count = n => n.toLocaleString('en-US') + tr('件', '');
const mean = row => row.count && numeric(row.totalExact) ? textAmount(decimal(row.totalExact) / BigInt(row.count)) : null;
const held = (question, local, replay) => ({
  question, local, input: null, replay, source: tr('集計保留', 'Comparison on hold'), caveat: '',
});

// Compare rates at the precision shown in the explanation, 0.01 bp.
// Rounding follows the unrounded USD average, never the cents on the screen.
function rate(amount, notional) {
  const n = decimal(amount), size = decimal(notional);
  const units = ((n < 0n ? -n : n) * 1_000_000n + size / 2n) / size;
  if (n && !units) return (n < 0n ? '-' : '+') + '<0.01 bp';
  const digits = units.toString().padStart(3, '0');
  return (units && n < 0n ? '-' : '') + digits.slice(0, -2) + '.' + digits.slice(-2) + ' bp';
}

export function sizeExplanation({ sim, execution, book, replay, oracle = false }) {
  const question = tr('サイズで何が変わる？', 'What changes with size?');
  if (book && execution?.basis === 'order-receipts') {
    if (execution.status !== 'conditional')
      return held(question, tr('注文記録の比較は表示基準を満たしていません。再試算欄で共通件数、費用不明、期間差を確認してください。',
        'The order receipt comparison is on hold. Check the matched count, missing costs and period gap in the repricing section.'), replay);
    const [current, comparison] = execution.estimates.map(row => money(row.mean));
    return { question, replay, input: null, source: tr('注文・決済記録', 'Order and settlement receipts'),
      local: tr('共通' + count(execution.count) + 'の費用控除後の平均は、今回 ' + current + '、比較 ' + comparison + ' です。',
        'Across ' + count(execution.count) + ' matched setups, the means after recorded costs are ' + current + ' (current) and ' + comparison + ' (comparison).'),
      caveat: tr('利用者が持ち込んだ記録と選択中の表示基準に基づいています。', 'Based on user-supplied records and the selected sample criteria.') };
  }
  if (book && execution?.status !== 'conditional')
    return held(question, tr('板と清算の試算を保留しています。再試算欄で資料、共通件数、欠損率、期間差を確認してください。',
      'The depth estimate is on hold. Check the data, matched count, missing rate and period gap in the repricing section.'), replay);
  const n = book ? execution.count : sim.evaluated;
  const rows = book ? execution.estimates.map((row, i) => ({
    notional: i ? execution.compareNotional : execution.notional, amount: row.mean,
  })) : [sim.current, sim.comparison].map(row => ({ notional: row.notional, amount: mean(row) }));
  if (!n || (!book && (sim.current.count !== n || sim.comparison.count !== n)) ||
    rows.some(row => !numeric(row.amount) || !numeric(row.notional) || decimal(row.notional) <= 0n))
    return held(question, tr('共通の評価例がありません。評価期間と除外件数を確認してください。',
      'No shared sample. Check the evaluation period and exclusions.'), replay);
  const [a, b] = rows;
  const format = (value, signed) => executionAmount(book ? execution : null, value, signed);
  if (format(a.notional, false) === format(b.notional, false))
    return held(question, tr('表示上の元本が同額です。異なる元本を指定してください。',
      'The displayed notionals match. Enter distinct sizes to compare.'), replay);
  const [larger, smaller] = decimal(a.notional) > decimal(b.notional) ? [a, b] : [b, a];
  const rates = rows.map(row => rate(row.amount, row.notional));
  const same = rates[0] === rates[1];
  const overlaps = book ? execution.overlaps : sim.cases.some((row, i, cases) => i > 0 && row.entryTime < cases[i - 1].exitTime);
  const sample = tr('同じ' + count(n) + 'の局面で、', 'Across ' + count(n) + ' matched setups, ');
  const means = rows.map(row => format(row.notional, false) + tr('で', ' → ') + format(row.amount)).join(tr('、', ' / '));
  const ratesText = same
    ? tr('表示上の平均損益率はどちらも' + rates[0], 'both displayed mean returns are ' + rates[0])
    : tr('平均損益率は順に' + rates.join('、'), 'mean returns are ' + rates.join(' and ') + ', respectively');
  const amounts = tr('1回平均は', 'mean P&L is ') + means;
  const direction = a.amount < 0 && b.amount < 0 ? tr('どちらもマイナス', 'both negative')
    : a.amount > 0 && b.amount > 0 ? tr('どちらもプラス', 'both positive')
      : a.amount * b.amount < 0 ? tr('平均の符号は逆', 'with opposite signs') : '';
  const orderEvidence = book && execution?.version === 2;
  const assumption = orderEvidence
    ? tr('取込資料の注文期限、成立量、決済と費用を照合した局面です。', 'Includes setups with reconciled order deadlines, fills, exits and fees.')
    : book
    ? tr('当時の板と仮の清算条件による試算です。', 'Uses historical depth and a hypothetical liquidation threshold.')
    : tr('滑りを固定し、板や清算を含めていません。', 'Slippage is fixed. Depth and liquidation are excluded.');
  const caveat = (overlaps ? tr('保有期間の重複があります。', 'Holding periods overlap. ') : '') + assumption +
    (oracle ? tr('オラクル価格で全量約定すると仮定しています。', ' Assumes a full fill at the oracle price.') : '');
  const enough = book || (n >= 10 && sim.training.count && sim.holdout.count);
  const local = sample + amounts + tr('。', '.') + (enough ? '' :
    tr(' 比較には前半と後半を含む共通10件以上が必要です。', ' Comparison requires at least 10 shared setups across both periods.'));
  const input = enough && !orderEvidence ? request('size_compare', 'public', 'common_sample', [
    'common_sample', 'larger_mean_' + sign(larger.amount), 'smaller_mean_' + sign(smaller.amount),
    same ? 'rate_equal' : 'rate_differs', 'costs_included',
  ], overlaps ? 'overlapping_periods' : 'hypothetical') : null;
  return {
    question, replay, local, input, caveat,
    source: orderEvidence ? tr('取込資料 · 注文の再生', 'Imported order replay') : book ? tr('仮想試算 · 板と清算', 'Simulation · depth and liquidation')
      : tr('仮想試算 · 固定の滑り', 'Simulation · fixed slippage'),
    render: ({ focus, evidence }) => {
      const parts = focus === 'compare_rates' ? [ratesText, amounts] : [amounts, direction, ratesText].filter(Boolean);
      return sample + parts.join(tr('、', ' · ')) + (evidence.includes('costs_included')
        ? tr('（費用控除後）。', ' (net of assumed costs).') : tr('。', '.'));
    },
  };
}

export function historyExplanation({ sim, snapshot, cutoff, side, symbol, replay, oracle = false }) {
  const question = tr('試算と自分の成績が違うのは？', 'How do my results compare with the simulation?');
  if (!snapshot || snapshot.symbol !== symbol || snapshot.side !== side || snapshot.cutoff !== cutoff ||
      snapshot.demo !== replay || !snapshot.stats.count || !numeric(snapshot.stats.exact?.mean)) return null;
  const { stats, coverage, reference, tradeOnly } = snapshot;
  const net = stats.exact.mean;
  const source = replay ? tr('合成例 · 架空の約定と仮想試算', 'Synthetic fills and simulation')
    : tradeOnly ? tr('取込実績 · 取引純損益と仮想試算', 'Imported trade net P&L and simulation')
      : tr('取込実績と仮想試算', 'Imported results and simulation');
  const actual = tr('当時の数量で集計した建玉' + count(stats.count) + 'の平均は' + money(net),
    'At historical sizes, the mean for ' + count(stats.count) + ' positions is ' + money(net));
  const caution = tr('試算は滑りを固定し、実績とは費用の前提が異なります。別々の集団で、差を手腕や改善効果とは判断できません。',
    'The simulation uses fixed slippage and modeled costs. These groups differ. The gap does not measure skill or improvement.') +
    (oracle ? tr(' 試算ではオラクル価格での全量約定を仮定します。', ' The simulation assumes a full fill at the oracle price.') : '');
  if (sim.signalMode !== 'similar' || !matchesSpotRegime(reference, sim.reference) ||
      reference.time !== sim.reference.time || !sim.evaluated || !numeric(mean(sim.current))) {
    return { question, replay, source, local: actual + tr('。', '.'), input: null,
      caveat: tr('過去の局面の入口条件で「選択足に似た局面」を選び、両方に該当例があるか確認してください。',
        'Select “Match the selected candle” as the entry signal and check both samples.') };
  }
  const simulated = mean(sim.current);
  const fixed = tr('元本を' + money(sim.current.notional, false) + 'に固定した試算' + count(sim.evaluated) + 'の平均は' + money(simulated),
    'At a fixed ' + money(sim.current.notional, false) + ', the simulated mean for ' + count(sim.evaluated) + ' setups is ' + money(simulated));
  const local = actual + tr('、', ' · ') + fixed + tr('。', '.');
  const opposite = sign(net) !== 'flat' && sign(simulated) !== 'flat' && sign(net) !== sign(simulated);
  // The imported feed reports settled costs. The replay uses modeled costs,
  // including assumed slippage; they are never interchangeable.
  const enough = stats.count >= 10 && sim.evaluated >= 10;
  const complete = !coverage.missing && !coverage.incomplete && coverage.referenceReady;
  const gate = !enough ? tr('どちらかが10件未満のため端末内だけで表示します。', 'Groups below 10 stay on this device. ')
    : !complete ? tr('未照合の現物足または費用があるため端末内だけで表示します。', 'Unverified spot data or costs keep this comparison local. ') : '';
  return {
    question, source, replay, local, caveat: gate + caution + (tradeOnly
      ? tr(' GMTradeは取引純損益のみです。', ' GMTrade covers trade net P&L only.') : ''),
    input: enough && complete ? request('history_compare', 'mixed', 'similar_setups', [
      'actual_' + sign(net), 'simulated_' + sign(simulated), stats.count < 30 ? 'actual_10_29' : 'actual_30_plus',
      'variable_size', 'fixed_size', 'different_cost_scope',
    ], 'different_populations') : null,
    render: ({ focus, evidence }) => {
      const parts = focus === 'compare_basis' ? [fixed, actual] : [actual, fixed];
      const difference = focus === 'compare_results' && opposite
        ? tr('平均の符号は逆です。', 'The means have opposite signs. ') : '';
      return difference + parts.join(tr('、', ' · ')) + (evidence.includes('different_cost_scope')
        ? tr('です。費用は実績と試算で扱いが異なります。', ' · reported costs vs. modeled costs.') : tr('。', '.'));
    },
  };
}

export function changePercent(value) {
  if (!Number.isFinite(value)) return '—';
  const magnitude = Math.abs(value).toFixed(2);
  return (value > 0 ? '+' : value < 0 ? '-' : '') + (value && magnitude === '0.00' ? '<0.01' : magnitude) + '%';
}

export function marketExplanation({ selectedTime, context, replay, oracle = false, now = Date.now() }) {
  const question = oracle ? tr('現物とオラクル価格はどう動いた？', 'How did spot and oracle prices move?')
    : tr('現物と先物はどう動いた？', 'How did spot and perp prices move?');
  const { spotChangePct: spot, perpChangePct: perp, volumeRatio: volume } = context;
  if (!Number.isSafeInteger(selectedTime) || selectedTime < 0 || selectedTime % 300_000 ||
      selectedTime + 300_000 > now || context.time !== selectedTime ||
      ![spot, perp, volume].every(Number.isFinite) || volume < 0)
    return held(question, oracle
      ? tr('同時刻の現物・オラクル価格と、直前12本の出来高が必要です。別の確定足を選んでください。',
        'Select a closed candle with spot and oracle prices and 12 prior volume bars.')
      : tr('同時刻の現物・先物と、直前12本の出来高が必要です。別の確定足を選んでください。',
        'Select a closed candle with spot and perp data and 12 prior volume bars.'), replay);
  const move = v => v > 0 ? 'up' : v < 0 ? 'down' : 'flat';
  const prices = tr('現物は' + changePercent(spot) + (oracle ? '、オラクル価格は' : '、先物は') + changePercent(perp),
    'Spot ' + changePercent(spot) + (oracle ? ', oracle price ' : ', perp ') + changePercent(perp));
  const direction = !spot || !perp ? '' : move(spot) === move(perp)
    ? tr('同じ方向に動きました。', 'Both moved in the same direction. ')
    : tr('逆方向に動きました。', 'Prices moved in opposite directions. ');
  const ratio = formatVolumeRatio(volume) + '×';
  const volumes = tr('現物出来高は直前12本の中央値の' + ratio, 'Spot volume ' + ratio + ' the median of the prior 12 candles');
  return {
    question, replay, local: prices + tr('。', '.'), source: tr('選択した確定5分足', 'Selected closed 5-minute candle'),
    caveat: (oracle ? tr('先物の参照値はオラクル価格です。', 'The perp reference uses an oracle price. ') : '') +
      tr('この足だけで値動きの原因は分かりません。', 'One candle cannot establish the cause of a move.'),
    input: request('market_context', 'public', 'closed_candle', [
      'spot_' + move(spot), 'perp_' + move(perp), volume > 1 ? 'volume_above' : volume < 1 ? 'volume_below' : 'volume_equal',
    ], 'one_candle'),
    render: ({ focus }) => (focus === 'compare_volume' ? [volumes, prices] : [direction + prices, volumes]).join(' · ') + tr('。', '.'),
  };
}

// Ordinary order links can be revisited while valid. The comparison link is
// a one-time capability, including when two dashboard tabs race to open it.
export async function takeOrderView(token, venue, symbol, {
  storage = globalThis.chrome?.storage?.session, locks = globalThis.navigator?.locks, now = Date.now,
} = {}) {
  if (!storage || typeof token !== 'string' || !/^[a-f0-9-]{36}$/.test(token)) return null;
  const key = 'perp-atlas/order-view/' + token;
  const read = async () => {
    const receipt = (await storage.get(key))[key];
    if (receipt?.explain) {
      if (!locks) return null;
      await storage.remove(key);
    }
    const at = now();
    if (receipt?.venue !== venue || (receipt.symbol ?? 'SOL') !== symbol ||
        !Number.isSafeInteger(receipt.until) || receipt.until <= at ||
        (receipt.explain && (receipt.symbol !== symbol || receipt.until > at + 60_000))) return null;
    return receipt;
  };
  try {
    return await (locks ? locks.request(key, read) : read());
  } catch {
    return null;
  }
}

export function matchesOrderView(receipt, sim) {
  // Two different schedules can produce the same counts and means even
  // though the sampled decisions differ. Only similar has a reference bar.
  if (!sim || (receipt.values && (receipt.values.signalMode ?? 'threshold') !== sim.signalMode) ||
      receipt.evaluated !== sim.evaluated || receipt.mean !== sim.current.mean ||
      receipt.comparisonMean !== sim.comparison.mean) return false;
  if (receipt.reference == null || sim.reference == null) return receipt.reference === sim.reference;
  return ['time', 'move', 'volumeRatio', 'rangePct'].every(key => receipt.reference[key] === sim.reference[key]);
}
