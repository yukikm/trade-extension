// Display aggregate evidence only. Shared by the live estimate and an explicit
// historical candle replay. Neither path needs an account or execution IDs.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  function create({ el, note, pair, stats, metric, figure, amount, money, sideText, date }) {
    function replay({ terms, asOf, current, comparison, results, historyReason, assumptions, usdAssumption, priceBasis },
      { candle = false } = {}) {
      const { side, holdMinutes, notional, compareNotional, thresholdPct, signalMode } = terms;
      const area = el('section', 'block');
      const method = el('div', 'block');
      const exit = terms.exitMode === 'bracket'
        ? tr('利確 ' + terms.targetPct + '% · 損切 ' + terms.stopPct + '% · 最長' + holdMinutes + '分',
          'Target ' + terms.targetPct + '% · Stop ' + terms.stopPct + '% · ' + holdMinutes + ' min max')
        : tr(holdMinutes + '分後に決済', 'Exit after ' + holdMinutes + ' min');
      const description = [sideText(side), exit,
        signalMode === 'quarterHourly' ? tr('直近72時間、15分ごとに入る', 'Every 15 minutes over the last 72 hours')
          : signalMode === 'hourly' ? tr('直近72時間の毎時00分', 'Hourly over the last 72 hours')
          : signalMode === 'similar' ? tr('類似する現物5分足', 'Similar 5-minute spot candles')
          : tr('現物15分変動幅 ', '15-minute spot move ') + thresholdPct + '%'];
      if (candle) {
        area.append(el('h3', '', tr('費用込みの仮想損益', 'Simulated net P&L')), note(description.join(' · ')));
        area.append(note(tr('選択時点までの最大3日間。', 'Up to 3 days through the selected close.') +
          (priceBasis === 'oracle' ? tr(' オラクル価格で試算。', ' Uses oracle prices.') : '')));
      } else area.append(el('div', 'topline', el('h3', '', tr('新規注文の損益試算', 'Simulated P&L for a new order')),
        note(date(asOf))), note(description.join(' · ')));
      if (results?.evaluated) {
        const { evaluated, signals, split, missingSpot, missingPerp, pending } = results;
        if (!candle) area.append(stats(
          metric(tr('評価した局面', 'Setups evaluated'), String(evaluated)),
          metric(tr('入口条件に一致', 'Entry signals'), String(signals))));
        const table = el('table', 'results replay-table',
          el('thead', '', el('tr', '', el('th', '', tr('想定元本', 'Notional')),
            el('th', '', figure(amount(notional))), el('th', '', figure(amount(compareNotional))))));
        const rows = el('tbody');
        function row(label, a, b) {
          const cell = n => el('td', '', figure(money(n), n));
          rows.append(el('tr', '', el('th', '', label), cell(a), cell(b)));
        }
        row(tr('1回平均', 'Average'), current.mean, comparison.mean);
        row(tr('下位10%平均', 'Worst 10% avg.'), current.worstDecileMean, comparison.worstDecileMean);
        if (candle || Number.isInteger(current.wins)) {
          rows.append(el('tr', '', el('th', '', tr('利益あり / 全件', 'Wins / total')),
            ...[current, comparison].map(x => el('td', '', figure(x.wins + ' / ' + evaluated)))));
        }
        if (!candle) {
          row(tr('利益時平均', 'Average win'), current.winMean, comparison.winMean);
          row(tr('損失時平均', 'Average loss'), current.lossMean, comparison.lossMean);
          for (const [label, period] of [[tr('前半70%', 'First 70%'), split.earlier], [tr('後半30%', 'Last 30%'), split.later]]) {
            row(label + ' (' + period.count + ')', period.mean, period.comparisonMean);
          }
        }
        table.append(rows);
        area.append(table);
        if (!candle) area.append(note(tr('期間別は1回平均。括弧内は件数。', 'Period averages with sample counts in parentheses.')));
        (candle ? method : area).append(note(tr('現物不足 ', 'Missing spot ') + missingSpot + tr(' · 先物不足 ', ' · Missing perp ') +
            missingPerp + tr(' · 未決済 ', ' · Pending ') + pending));
      } else {
        area.append(pair(tr('想定元本', 'Notionals'), amount(notional) + ' / ' + amount(compareNotional)),
          el('h3', 'no-setups', tr('試算できる局面がありません', 'No setups to evaluate')));
        if (results && (!candle || signalMode !== 'similar')) area.append(note(results.signals
          ? tr('入口条件に一致した局面の決済を確認できません。', 'The matching setups have no verified exits.')
          : tr('対象期間の入口条件と価格データを確認してください。', 'Check the entry conditions and price coverage for this period.')));
        if (candle) area.append(note(tr('別の足を選ぶか、詳細で条件を変更してください。', 'Pick another candle or change the settings in Details.')));
      }
      if (historyReason) (candle && results?.evaluated ? method : area).append(note(historyReason));
      if (usdAssumption) area.append(note(usdAssumption));
      if (assumptions?.length) method.append(...assumptions.map(note));
      if (method.childElementCount) area.append(el('details', '',
        el('summary', '', tr('比較の根拠・費用の仮定', 'Method and cost assumptions')), method));
      return area;
    }

    function similar({ terms, asOf, similar: s, similarEvidenceState }) {
      const area = el('section', 'block',
        el('div', 'topline', el('h3', '', tr('取込履歴 · ', 'Imported · ') + sideText(terms.side)), note(date(asOf))),
        note(tr('直近100件の決済から同じ銘柄・方向を選び、新規時の現物5分足の騰落方向と出来高区分を比較します。',
          'From the last 100 closes, match this asset and side, then compare spot direction and volume range at entry.')));
      if (!s) {
        area.append(note(similarEvidenceState === 'ambiguous'
          ? tr('複数の口座があります。照合する口座を選んでください。', 'Select one of your accounts to compare.')
          : similarEvidenceState === 'empty'
          ? tr('この取引所の履歴を取り込むと、似た相場での成績を確認できます。', 'Import trades from this exchange to see your results in similar markets.')
          : tr('照合に必要な取引履歴または現物の価格データが不足しています。',
            'Some trade history or spot prices are missing.')));
        return area;
      }
      area.append(pair(tr('現物足を確認 / 同じ銘柄・方向', 'Spot available / same asset and side'), s.available + ' / ' + s.eligible),
        pair(tr('損益を確認 / 類似取引', 'Verified P&L / matches'), s.count + ' / ' + s.matched));
      if (s.count) {
        area.append(stats(metric(tr('勝率', 'Win rate'), (100 * s.wins / s.count).toFixed(1) + '%'),
          metric(s.tradeOnly ? tr('取引純損益', 'Trade net P&L') : tr('純損益', 'Net P&L'), s.total)),
          pair(tr('1回平均', 'Average'), s.mean), pair(tr('下位10%平均', 'Worst 10% average'), s.tail));
        if (s.tradeOnly) area.append(note(tr('取引費用を照合した決済のみ。ウォレットの受払とは異なります。',
          'Only closes with verified trading costs. Wallet cash flows may differ.')));
      } else area.append(note(tr('損益まで確認できた類似取引はありません。', 'No matches with verified P&L.')));
      return area;
    }
    return { replay, similar };
  }
  globalThis.PerpAtlasReplayUI = Object.freeze({ create });
})();
