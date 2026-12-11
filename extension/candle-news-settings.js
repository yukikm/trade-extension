import { explanationOrigin } from './explanation-endpoint.js';
import { newsPermission, newsSessionKey, validNewsCode } from './candle-news.js';
import { tr } from './i18n.js';

export function initCandleNewsSettings() {
  if (!globalThis.chrome?.runtime?.id || !chrome.storage?.session || !chrome.permissions) return;
  const panel = document.getElementById('candle-news-settings'), mode = document.getElementById('mode');
  const beta = explanationOrigin.startsWith('https:'), permission = { origins: [newsPermission(explanationOrigin)] };
  const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
  const input = Object.assign(document.createElement('input'), {
    type: 'password', autocomplete: 'off', maxLength: 48, spellcheck: false,
  });
  const label = make('label', tr('記事専用の招待コード', 'News invitation code'));
  label.append(input);
  label.hidden = !beta;
  const save = make('button', tr('記事照会を設定', 'Set up news access'));
  const clear = make('button', tr('記事コードを削除', 'Remove news code'));
  save.type = clear.type = 'button';
  clear.hidden = !beta;
  const status = make('p', '');
  status.setAttribute('role', 'status');
  panel.append(make('summary', tr('選択足の公開記事', 'News for selected candles')),
    make('p', beta ? tr('記事専用コードはブラウザを閉じるまで保持します。', 'The news code is kept for this browser session.')
      : tr('ローカル市場APIに公開記事を照会します。', 'Fetch published articles from the local market API.')), label, save, clear, status);
  function refresh() { panel.hidden = mode.value !== 'live'; if (panel.hidden) input.value = ''; }
  mode.addEventListener('change', refresh);
  refresh();
  save.onclick = async event => {
    if (!event.isTrusted || panel.hidden) return;
    const code = input.value.trim();
    input.value = '';
    if (beta && !validNewsCode(code)) {
      status.textContent = tr('記事専用の招待コードを確認してください。', 'Check the news invitation code.'); return;
    }
    try {
      if (!await chrome.permissions.request(permission) || panel.hidden) throw Error();
      if (beta) await chrome.storage.session.set({ [newsSessionKey]: { origin: explanationOrigin, code } });
      status.textContent = tr('設定を保存しました。取引所で確定足を選び、記事を照会できます。', 'Saved. Select a closed candle on the exchange to look up news.');
    } catch { status.textContent = tr('記事照会の接続許可を確認してください。', 'Check the permission for news access.'); }
  };
  clear.onclick = async event => {
    if (!event.isTrusted || panel.hidden) return;
    await chrome.storage.session.remove(newsSessionKey);
    status.textContent = tr('記事コードを削除しました。', 'News code removed.');
  };
}
