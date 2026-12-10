import { costPicker, costDetails } from './historical-cost-ui.js';
import { tr } from './i18n.js';
import { bulkReversalFees, validExitCosts } from './exit-replay.js';
import { exitBasis, exitSettlement, oracleNote } from './exit-reference.js';
import { compareExits } from './exit-comparison.js';
import { createExitMarkets, EXIT_DAY_LIMIT, loadExitDays, missingExitDays } from './exit-markets.js';
import { phoenixAssumption } from './market.js';
import { button, choice, el, pnl, pnlPlot, table } from './review-elements.js';

const pageSize = 10;
const utc = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ');

function statsTable({ actual, scenarios }, minutes) {
  const difference = pnlPlot(scenarios.map(item => item.difference));
  const grid = table(
    [tr('保有時間', 'Holding time'), tr('純損益合計', 'Total net P&L'), tr('実績との差', 'Vs. actual'), tr('1回平均', 'Avg. per trade'), tr('下位10%平均', 'Worst 10% avg.'), tr('改善・悪化', 'Better / worse')],
    [actual, ...scenarios].map((stats, i) => [
      i ? minutes[i - 1] + tr('分', ' min') : tr('実績', 'Actual'), pnl(stats.total), difference(stats.difference),
      pnl(stats.mean), pnl(stats.tailMean), i ? tr(stats.improved + '件・' + stats.worsened + '件', `${stats.improved} / ${stats.worsened}`) : '—',
    ])
  );
  grid.querySelector('table').dataset.exitStats = '';
  return grid;
}

function breakdown(onInspect) {
  const section = el('details', null, 'exit-breakdown');
  const tools = el('div', null, 'review-tools'), content = el('div');
  const pager = el('div', null, 'review-tools'), count = el('span');
  let rows, minutes, page = 0;
  const filter = choice(tr('表示する建玉', 'Positions'), [['all', tr('すべて', 'All')], ['common', tr('共通のみ', 'Comparable only')], ['held', tr('保留のみ', 'Unavailable only')]], 'all', () => {
    page = 0;
    draw();
  });
  const prev = button(tr('前の10件', 'Previous 10'), () => { page--; draw(); });
  const next = button(tr('次の10件', 'Next 10'), () => { page++; draw(); });
  tools.append(filter, el('small', tr('日時を選ぶと約定明細が開きます。下段は実績との差です。', 'Select a time to view fills. The second line shows the difference from actual P&L.')));
  pager.append(prev, count, next);
  section.append(el('summary', tr('建玉ごとの損益と保留理由', 'P&L by position and reasons for exclusions')), tools, content, pager);
  function draw() {
    const selected = filter.querySelector('select').value;
    const filtered = selected === 'all' ? rows : rows.filter(row => row.eligible === (selected === 'common'));
    page = Math.max(0, Math.min(page, Math.ceil(filtered.length / pageSize) - 1));
    const start = page * pageSize;
    const visible = filtered.slice(start, start + pageSize);
    prev.disabled = !page;
    next.disabled = start + pageSize >= filtered.length;
    pager.hidden = filtered.length <= pageSize;
    count.textContent = tr((start + 1) + '〜' + (start + visible.length) + '件 ／ ' + filtered.length + '件', `${start + 1}–${start + visible.length} of ${filtered.length}`);
    if (!visible.length) {
      content.replaceChildren(el('p', tr('この条件に該当する建玉はありません。', 'No positions match this filter.')));
      return;
    }
    const grid = table(
      [tr('開始 UTC', 'Opened (UTC)'), tr('銘柄・方向', 'Market and side'), tr('実績', 'Actual'), ...minutes.map(t => t + tr('分', ' min'))],
      visible.map(({ position: p, results, eligible }) => {
        const inspect = button(utc(p.openedAt), () => onInspect(p, minutes[0]));
        inspect.setAttribute('aria-label', tr(utc(p.openedAt) + ' UTC 開始の' + p.symbol + 'の約定明細', `View fills for ${p.symbol} opened at ${utc(p.openedAt)} UTC`));
        const market = el('span', p.symbol + (p.side === 'long' ? tr(' ロング', ' Long') : tr(' ショート', ' Short')));
        if (!eligible) market.append(el('small', tr('集計外', 'Excluded')));
        const cells = results.map(result => {
          if (result.status === 'held') {
            const held = el('span', result.reason, 'exit-reason');
            if (result.costs) held.append(costDetails(result.costs));
            return held;
          }
          const cell = el('span'), delta = el('small');
          delta.append(pnl(result.differenceExact));
          cell.append(pnl(result.netExact), delta);
          if (result.costs) cell.append(costDetails(result.costs));
          return cell;
        });
        return [inspect, market, pnl(results.some(r => r.costs) && ['phoenix','pacifica'].includes(p.venue) ?
          results.find(r => r.actualNetExact != null)?.actualNetExact : exitSettlement(p).netExact), ...cells];
      })
    );
    content.replaceChildren(grid);
  }
  return {
    section,
    clear() {
      rows = [];
      content.replaceChildren();
      section.hidden = true;
    },
    update(result, choices, reset) {
      if (reset) {
        page = 0;
        filter.querySelector('select').value = 'all';
      }
      rows = result.rows;
      minutes = choices;
      draw();
    },
  };
}

function costInput(parent, name, text, initial, min) {
  const label = el('label', text);
  const input = el('input');
  Object.assign(input, { type: 'number', step: 'any', min, max: 100, name, value: initial, required: true, autocomplete: 'off' });
  label.append(input);
  parent.append(label);
  return input;
}

// The journal owns one instance. Reattach its controls after a background
// refresh, but never apply a pending lookup to a new account or filter.
export function createExitComparison({ venue, demo, historicalExits, getAsOf, onInspect, onDetailChange }) {
  const priceBasis = exitBasis(venue, demo);
  const oracle = priceBasis === 'oracle';
  const panel = el('details', null, 'review-help exit-comparison');
  const form = el('div', null, 'exit-inputs');
  const times = el('fieldset'), costs = el('div', null, 'review-tools');
  times.append(el('legend', tr('最初の約定から', 'Time from first fill')));
  const choices = [5, 15, 30, 60].map(t => {
    const field = el('input'), label = el('label');
    Object.assign(field, { type: 'checkbox', name: 'exit-minutes', value: t, checked: t !== 5 });
    label.append(field, t + tr('分', ' min'));
    times.append(label);
    return field;
  });
  const fee = costInput(costs, 'exit-fee', tr('出口手数料（bp）', 'Exit fee (bp)'), 3.5, 0);
  const slip = costInput(costs, 'exit-slip', tr('出口の滑り（bp）', 'Exit slippage (bp)'), 2, 0);
  const carry = costInput(costs, 'exit-carry', tr('保有費用（bp/時）', 'Holding cost (bp/h)'), 0, -100);
  const historical = demo ? null : costPicker(form, () => {
    cancel(); resetPage = true; render(); onDetailChange();
  });
  let accountPositions = [], reversalFees;
  function fees() {
    const result = { feeBps: fee.value, slippageBps: slip.value, carryBpsPerHour: carry.value };
    const costSchedule = historical?.get();
    if (!costSchedule) return result;
    reversalFees ??= bulkReversalFees(accountPositions);
    return { ...result, costSchedule, reversalFees };
  }
  const validCosts = () => [fee, slip, carry].every(field => field.validity.valid) && validExitCosts(fees());
  form.append(times, costs);
  const coverage = el('p', null, 'exit-coverage'), result = el('div'), actions = el('div', null, 'review-tools');
  coverage.dataset.exitCoverage = '';
  coverage.setAttribute('role', 'status');
  const progress = el('span');
  progress.setAttribute('role', 'status');
  const detail = breakdown(onInspect);
  const backfill = button(tr('不足する先物足を取得', 'Load missing perp candles'), load);
  const stop = button(tr('取得を中断', 'Stop loading'), () => {
    cancel();
    progress.textContent = tr('取得を中断しました。取得済みの足で再計算しました。', 'Stopped loading. Recalculated with the available candles.');
    historicalExits.onLoad();
  });
  actions.append(backfill, stop, progress);
  const note = el('small', tr('1 bp＝0.01%。保有費用は各入口の元本に対する1時間の率で、受取は負の値を入力します。', '1 bp = 0.01%. Holding cost is the hourly rate on each entry’s notional. Enter a negative rate for payments received.'));
  panel.append(
    el('summary', tr('保有時間別に決済結果を比較', 'Compare exits by holding time')),
    el('p', oracle ? tr('指定した時間で全量を決済する試算です。参照価格は実際の約定価格と異なる場合があります。', 'Simulates a full exit after each holding time. Reference prices can differ from execution prices.') : tr('絞り込んだ建玉の新規・増玉と入口手数料を固定し、部分決済を含むすべての出口を一括決済に置き換えます。', 'Keep the actual entry fills, additions and entry fees for the filtered positions. Replace all exits, including partial closes, with one full exit.')),
    form, note, coverage, actions, result, detail.section
  );
  const basisNote = el('small');
  if (oracle) panel.insertBefore(basisNote, form);
  if (!demo && venue === 'phoenix') panel.append(el('small', phoenixAssumption()));

  let positions = [], perp, days = [], run, resetPage = true;
  function cancel() {
    run?.abort();
    run = null;
    progress.textContent = '';
  }
  async function load() {
    if (run || !days.length || !panel.isConnected) return;
    const request = run = new AbortController();
    const total = Math.min(days.length, EXIT_DAY_LIMIT);
    const update = ({ completed, failed, lastError }) => {
      if (request !== run) return;
      progress.textContent = (oracle ? tr('参照足の照会 ', 'Loading reference candles ') : tr('先物足の照会 ', 'Loading perp candles ')) +
        tr('' + (completed + (failed ?? 0)) + ' / ' + total + '件', `${completed + (failed ?? 0)} / ${total}`) +
        (failed ? tr('、失敗 ' + failed + '件。' + lastError, ` · ${failed} failed. ${lastError}`) : '');
    };
    backfill.hidden = true;
    stop.hidden = false;
    update({ completed: 0 });
    try {
      const report = await loadExitDays(days, { venue, historicalExits, signal: request.signal, onProgress: update });
      update(report);
    } catch (error) {
      if (request === run) progress.textContent = error.message;
    } finally {
      if (request === run && !historicalExits.signal.aborted) {
        run = null;
        historicalExits.onLoad();
      }
    }
  }
  function render() {
    if (!panel.open || !positions.length) return;
    const minutes = choices.filter(field => field.checked).map(field => Number(field.value));
    const invalid = !validCosts();
    result.replaceChildren();
    detail.section.hidden = true;
    backfill.hidden = true;
    stop.hidden = !run;
    days = [];
    if (invalid || !minutes.length) {
      detail.clear();
      coverage.textContent = invalid
        ? tr('出口手数料と滑りは0〜100 bp、保有費用は−100〜100 bpで入力してください。', 'Enter 0–100 bp for exit fee and slippage, and −100 to 100 bp for holding cost.')
        : tr('比較する保有時間を1つ以上選択してください。', 'Select at least one holding time to compare.');
      return;
    }
    const asOf = getAsOf();
    const marketFor = createExitMarkets({ venue, demo, perp, historicalExits, priceBasis });
    const comparison = compareExits({ positions, venue, asOf, minutes, marketFor, ...fees() });
    const { common, rows } = comparison;
    coverage.replaceChildren(
      el('span', tr('共通 ' + common + '件 ／ 対象 ' + rows.length + '件　保留 ' + (rows.length - common) + '件', `${common} of ${rows.length} comparable · ${rows.length - common} excluded`)),
      el('span', tr(utc(asOf) + ' UTC 時点', `As of ${utc(asOf)} UTC`))
    );
    days = missingExitDays(rows, marketFor);
    if (days.length) {
      backfill.hidden = Boolean(run);
      backfill.textContent = oracle ? tr(
        `不足する参照足を取得（${Math.min(days.length, EXIT_DAY_LIMIT)} / ${days.length}件）`,
        `Load missing reference candles (${Math.min(days.length, EXIT_DAY_LIMIT)} / ${days.length})`
      ) : tr('不足する先物足を取得（' + Math.min(days.length, EXIT_DAY_LIMIT) + ' / ' + days.length + '件）', `Load missing perp candles (${Math.min(days.length, EXIT_DAY_LIMIT)} / ${days.length})`);
      result.append(el('small', venue === 'gmtrade' ?
        tr('銘柄ごとに最新の参照足を取得します。口座や約定明細は送信しません。', 'Loads the latest reference candles per market. No account or fill details are sent.')
        : tr('1銘柄の1日分（UTC）を1件として照会します。口座や約定明細は送信しません。', 'Each request covers one market for one UTC day. No account or fill details are sent.')));
    }
    if (common) {
      result.append(
        statsTable(comparison, minutes),
        el('small', tr('全条件を試せた建玉だけを集計。差は仮想の純損益から実績を引いた額です。改善と悪化は実績より増えた件数と減った件数で、同額は含みません。下位10%は各行の損益が低い順に' +
          Math.ceil(common / 10) + '件です。', `Only positions available for every holding time are included. Differences equal simulated minus actual net P&L. Better and worse counts exclude ties. The worst 10% includes the ${Math.ceil(common / 10)} lowest ${common <= 10 ? 'result' : 'results'} in each row.`))
      );
    } else {
      result.append(el('p', tr('すべての保有時間で比較できる建玉がありません。保留理由を確認して、条件を変更してください。', 'No positions can be compared across all selected holding times. Check the exclusions and adjust your settings.')));
    }
    if (common < rows.length) {
      const reasons = new Map();
      for (const row of rows) {
        const held = row.results.filter(r => r.status === 'held').map(r => r.reason);
        for (const reason of new Set(held)) reasons.set(reason, (reasons.get(reason) ?? 0) + 1);
      }
      const list = el('ul');
      for (const [reason, count] of reasons) list.append(el('li', tr(count + '件　' + reason, `${count} · ${reason}`)));
      result.append(el('small', tr('保留の内訳（同じ建玉に複数の理由がある場合があります）', 'Reasons for exclusion (a position can have more than one)')), list);
    }
    if (rows.some(row => marketFor(row.position))) result.append(el('small', tr((demo ? '合成データ' : oracle ? '取引所の参照価格' : '取引所の先物約定足') +
      'を使用。指定時間以降、最初の確定5分足の始値で全量を決済すると仮定します。流動性・清算や後続取引への影響は含みません。', `Uses ${demo ? 'simulated data' : oracle ? 'reference prices from the exchange' : 'perp trade candles from the exchange'}. Assumes a full exit at the open of the first closed 5-minute candle starting at or after the selected time. Excludes liquidity, liquidation and effects on later trades.`)));
    else result.append(el('small', oracle ? tr('参照価格での比較はSOL・BTC・ETHに対応しています。', 'Reference price comparisons support SOL, BTC and ETH.') : tr('公開足を使った比較にはBULKのUSD建て契約、Pacifica・PhoenixのSOL・BTC・ETH約定履歴が必要です。', 'Public candle comparisons require fills for BULK USD contracts or SOL, BTC or ETH on Pacifica or Phoenix.')));
    detail.section.hidden = false;
    detail.update(comparison, minutes, resetPage);
    resetPage = false;
  }
  form.addEventListener('input', () => {
    cancel();
    resetPage = true;
    render();
    onDetailChange();
  });
  panel.addEventListener('toggle', () => {
    if (panel.open) render();
  });
  historicalExits.signal.addEventListener('abort', cancel, { once: true });
  return {
    panel, render,
    costs: () => validCosts() ? fees() : null,
    update(next, bars, account = next) {
      accountPositions = account;
      reversalFees = undefined;
      if (positions.length !== next.length || positions.some((p, i) => p !== next[i])) {
        cancel();
        resetPage = true;
      }
      if (!panel.open || !next.length) {
        coverage.replaceChildren();
        result.replaceChildren();
        detail.clear();
        backfill.hidden = stop.hidden = true;
      }
      if (oracle) basisNote.textContent = next.some(p => p.native) ? oracleNote(venue) :
        tr('正規化済みの約定と入口手数料を固定し、出口のみに参照価格を使います。', 'Uses imported fills and entry fees, with reference prices for the exit only.');
      positions = next;
      perp = bars;
      render();
    },
  };
}
