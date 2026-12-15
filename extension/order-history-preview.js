// Reuse the worker's aggregate for this estimate. Never fetch an account,
// request an AI explanation, or reuse an earlier estimate's matches here.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;

  function emptyMessage({ similar: s, similarEvidenceState, results }) {
    if (s) {
      if (s.matched) return tr('似た取引の損益や費用を確認できませんでした。',
        'The matching trades have unverified P&L or costs.');
      if (s.eligible > s.available) return tr('一部の現物データが不足し、確認できた範囲に似た取引はありません。',
        'Some spot data is missing. No matches in the verified history.');
      return tr('直近の決済に、同じ銘柄・方向で相場も似た取引はありません。',
        'No recent closes match this asset, side and market conditions.');
    }
    if (similarEvidenceState === 'ambiguous') return tr('複数の口座があります。取引レビューで口座を選んでください。',
      'Choose one account in Trade review to compare your trades.');
    if (similarEvidenceState === 'changed') return tr('履歴が更新されました。もう一度試算してください。',
      'History changed. Recalculate to see your matches.');
    if (!results) return tr('比較に必要な市場データを取得できませんでした。',
      'Market data for matching past trades is unavailable.');
    return tr('取引履歴または現物データが不足し、似た取引を探せませんでした。',
      'Matching requires both imported trades and spot data.');
  }

  function render(container, estimate) {
    const element = (tag, text, className = '') => {
      const node = document.createElement(tag);
      node.className = className;
      if (text) node.textContent = text;
      return node;
    };
    const note = text => element('p', text, 'note');
    const s = estimate.similar;
    container.replaceChildren(element('h3', tr('過去の類似取引', 'Your similar trades')));
    if (!s?.count) {
      container.append(note(emptyMessage(estimate)));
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
      : tr('直近100件までの決済から抽出。当時の数量で集計。', 'From up to 100 recent closes, at historical sizes.');
    const partial = s.eligible > s.available || s.matched > s.count;
    container.append(row, note(scope + (partial ? tr('未確認分を除く。', ' Unverified trades excluded.') : '')));
  }

  globalThis.PerpAtlasOrderHistory = Object.freeze({ render });
})();
