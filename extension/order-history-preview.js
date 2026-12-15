// Reuse the worker's aggregate for this estimate. Never fetch an account,
// request an AI explanation, or reuse an earlier estimate's matches here.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;

  function emptyState({ similar: s, similarEvidenceState: state, results }, trade) {
    if (s?.matched) return ['journal', tr('履歴を確認', 'Review trades'),
      tr('似た取引はありますが、損益や費用を確認できません。', 'The matching trades have unverified P&L or costs.')];
    if (s?.eligible > s?.available || state === 'missingSpot') return ['matches', tr('不足分を確認', 'Check gaps'),
      tr('値動きや出来高のデータが不足し、似た相場を照合できません。', 'Missing spot price or volume data for matching trades.')];
    if (s) return ['matches', tr('対象を確認', 'Check matches'),
      tr('直近100件までの決済に、今と値動き・出来高が似た' + trade + 'の取引はありません。',
        'No recent closes match ' + trade + ' in similar price and volume conditions.')];
    if (state === 'ambiguous') return ['matches', tr('口座を選ぶ', 'Choose account'),
      tr('複数の口座があります。比較する口座を選べます。', 'Choose one of your accounts for this comparison.')];
    if (state === 'changed') return ['recheck',tr('再計算', 'Recalculate'),
      tr('履歴が更新されました。', 'Your trade history changed.')];
    if (!results) return ['recheck', tr('再計算','Recalculate'),
      tr('照合に必要な市場データがありません。', 'Market data for matching past trades is unavailable.')];
    if (state === 'empty') return ['journal', tr('履歴を取り込む', 'Import trades'),
      tr('取引履歴を取り込むと、似た相場での' + trade + 'の成績が出ます。',
        'Import your trades to see how ' + trade + ' performed in similar markets.')];
    return ['journal', tr('履歴を確認', 'Check history'),
      tr('取引履歴を確認できませんでした。', 'Could not verify your imported trades.')];
  }

  function render(container, estimate, symbol = '', side = '') {
    const element = (tag, text, className = '') => {
      const node = document.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const note = text => element('p', text, 'note');
    const s = estimate.similar;
    const trade = [symbol, side].filter(Boolean).join(' ');
    container.replaceChildren();
    if (!s?.count) {
      const [kind, label, message] = emptyState(estimate, trade);
      container.append(note(message));
      return {kind, label};
    }
    const row = element('div', '', 'row');
    for (const [caption, value] of [
      [tr('取引数', 'Trades'), String(s.count) + tr('件', '')],
      [tr('勝率', 'Win rate'), (100 * s.wins / s.count).toFixed(1) + '%'],
      [tr('1回平均', 'Avg. P&L'), s.mean],
    ]) {
      const cell = element('div');
      // Keep personal figures out of page search and text selection.
      const figure = element('b', '', 'private-amount');
      figure.setAttribute('role', 'img');
      figure.setAttribute('aria-label', value);
      cell.append(note(caption), figure);
      row.append(cell);
    }
    const scope = s.tradeOnly
      ? tr('取引費用を確認できた決済のみ。当時の数量で集計。', 'Trade P&L only, at historical sizes with verified costs.')
      : tr('当時の数量で集計。', 'At historical sizes.');
    const partial = s.eligible > s.available || s.matched > s.count;
    container.append(row, note((trade ? trade + ' · ' : '') + scope +
      (partial ? tr('未確認分を除く。', ' Unverified trades excluded.') : '')));
    return {kind:'matches', label:tr('内訳を見る', 'View matches')};
  }

  globalThis.PerpAtlasOrderHistory = Object.freeze({ render });
})();
