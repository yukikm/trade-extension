// Reuse the worker's aggregate for this estimate. Never fetch an account,
// request an AI explanation, or reuse an earlier estimate's matches here.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;

  function emptyState({ similar: s, similarEvidenceState: state, results }, trade) {
    if (s?.matched) return tr('似た取引はありますが、損益や費用を確認できません。', 'The matching trades have unverified P&L or costs.');
    if (s?.eligible > s?.available || state === 'missingSpot') return tr('値動きや出来高のデータが不足し、似た相場を照合できません。', 'Missing spot price or volume data for matching trades.');
    if (s) return tr('直近100件までの決済に、今と値動き・出来高が似た' + trade + 'の取引はありません。',
        'No recent closes match ' + trade + ' in similar price and volume conditions.');
    if (state === 'ambiguous') return tr('複数の口座があります。比較する口座を選べます。', 'Choose one of your accounts for this comparison.');
    if (state === 'changed') return tr('履歴が更新されました。', 'Your trade history changed.');
    if (!results) return tr('照合に必要な市場データがありません。', 'Market data for matching past trades is unavailable.');
    if (state === 'empty') return tr('比較できる取引がありません。', 'No past trades to compare.');
    return tr('取引履歴を確認できませんでした。', 'Could not verify your imported trades.');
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
      container.append(note(emptyState(estimate, trade)));
      return;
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
    container.append(note(tr('今と値動き・出来高が似たときの' + trade + 'の実績です。',
      'Your ' + trade + ' trades in similar price and volume conditions.')), row, note(scope +
      (partial ? tr('未確認分を除く。', ' Unverified trades excluded.') : '')));
  }

  globalThis.PerpAtlasOrderHistory = Object.freeze({ render });
})();
