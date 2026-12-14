import { tr } from './i18n.js';
import { automaticReviews, reviewPreference } from './review-preference.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { publicFundamentals } from './fundamentals-endpoint.js';
import { example } from './fundamentals-demo.js';
import { historyRevisionKey } from './review-history.js';
import './fundamentals-ui.js';

const { mount, errorText, portName } = globalThis.PerpAtlasFundamentals;
const make = (tag, text) => Object.assign(document.createElement(tag), { textContent: text });
const installed = () => location.protocol === 'chrome-extension:' && !!globalThis.chrome?.runtime?.id &&
  (window === window.top || document.documentElement.dataset.view === 'dashboard');

export function mountFundamentals(container, { context, closeContext, demo, valid, side, selectedByUser = false }) {
  const live = !demo && installed();
  const trade = live && ['trade', 'position'].includes(context.kind);
  const host = make('details', '');
  host.className = 'fund-host';
  if (live && context.kind === 'position' && container.children[1]) container.children[1].after(host);
  else container.append(host);
  host.append(make('summary', (trade ? tr('取引のAI講評と根拠', 'AI trade review and evidence') :
    tr('ファンダメンタル・出典', 'Fundamentals and sources')) +
    (demo ? tr(' · 架空データの操作例（通信・課金なし）', ' · Fictional example (offline and free)') : ' · ' + context.asset)));
  const choices = demo ? ['overview', 'candle', 'open', 'close'] : context.kind === 'position' ?
    (closeContext ? ['open', 'close'] : ['open']) : [];
  const labels = {
    overview: tr('通貨', 'Market'), candle: tr('確定足', 'Candle'), open: tr('新規時', 'At open'), close: tr('決済時', 'At close'),
  };
  const controls = make('div', '');
  controls.className = 'fund-actions';
  if (choices.length) host.append(controls);
  let dispose, selected;
  // The journal publishes a pending marker before the new IndexedDB revision
  // is visible. Check it synchronously too: storage events skip the writer.
  function currentHistory() {
    if (demo || !context?.owner) return true;
    try { return localStorage.getItem(historyRevisionKey) === JSON.stringify(context.owner.history); }
    catch { return false; }
  }
  function historyChanged(event) {
    if ((event.key === null || event.key === historyRevisionKey) && !currentHistory()) select(selected);
  }
  if (!demo && context?.owner) window.addEventListener('storage', historyChanged);
  function select(key) {
    dispose?.();
    dispose = null;
    selected = key;
    for (const option of controls.children) option.setAttribute('aria-pressed', String(option.value === key));
    if (live && (!host.open || !currentHistory())) return;
    const settings = demo ? example(context?.asset, key) : { context: key === 'close' ? closeContext : context };
    if (live && settings.context.kind === 'spot') {
      // This fallback represents the latest spot bar, never a historical pick.
      const end = Math.floor(Date.now() / 300_000) * 300_000;
      settings.context = { ...settings.context, start:end - 300_000, end, time:end };
      settings.refresh = () => select(key);
    }
    if (live && settings.context.kind === 'position') settings.context = { ...settings.context,
      review:{kind:'trade', action:key, side:side ?? null} };
    dispose = mount(host, {
      ...settings, embedded:true, auto:live, settings:openConnections,
      valid: () => (trade || host.open) && currentHistory() && (!valid || valid(settings.context)),
    });
  }
  for (const key of choices) {
    const option = make('button', labels[key]);
    option.type = 'button';
    option.value = key;
    option.onclick = event => { if (event.isTrusted && option.getAttribute('aria-pressed') !== 'true') select(key); };
    controls.append(option);
  }
  select(live && closeContext ? 'close' : demo && context?.kind !== 'position' ? 'candle' : choices.includes('open') ? 'open' : null);
  // A collapsed trade keeps its result. The visibility gate in mount()
  // defers a pending automatic submission until it is visible again.
  host.addEventListener('toggle', () => { if ((!host.open && !trade) || (live && !dispose)) select(selected); });
  if (live && selectedByUser) host.open = true;
  return {
    dispose() {
      window.removeEventListener('storage', historyChanged);
      dispose?.();
      host.remove();
    },
    rebind(next) {
      ({ context, closeContext } = next);
      select(selected);
    },
  };
}

function openConnections() {
  const search = document.getElementById('fundamentals-settings');
  const ai = document.getElementById('ai-settings');
  for (const field of [search, ai]) if (field && !field.hidden) field.open = true;
  const wrapper = search?.closest('.panel-settings');
  if (wrapper) wrapper.open = true;
  (search?.hidden ? ai : search)?.scrollIntoView({block:'start'});
}

// Also expose the preference before the first live selection. Search and
// AI connections have separate credentials and never change this setting.
function reviewSettings(panel, mode) {
  const host = make('details', '');
  host.className = 'ai-consent';
  const label = make('label', '');
  const input = Object.assign(document.createElement('input'), { type:'checkbox', disabled:true });
  const status = make('p', '');
  status.setAttribute('role', 'status');
  label.append(input, tr('自動講評', 'Auto review'));
  host.append(make('summary', tr('AIの講評', 'AI review')), label, make('p', tr(
    '銘柄・確定足・取引を選ぶと、市況と記事の見出し・要旨をOpenAIに送信します。取引は約定前後それぞれ最大7日間を対象に、方向と新規・決済などの区分も使います。口座、数量、損益、正確な約定時刻は送りません。講評と詳細は一度に生成します。設定は全タブで共有されます。',
    'Selecting a market, closed candle or trade sends market data, headlines and summaries to OpenAI. Trade reviews cover up to seven days before and after a fill and include side and action. Accounts, size, P&L and exact fill times stay local. Each review and its details use one request. This setting applies across tabs.')));
  host.append(make('p', tr(
    '取引の傾向分析はボタンを押したときだけ実行します。最大50件から方向・区分・勝敗・保有時間帯などを集計し、照合できた市況・報道の件数とともにOpenAIに送ります。市況の検索には銘柄と時間単位に丸めた日時を使います。個別の金額や明細は送りません。',
    'Trend reviews run only on request. OpenAI receives counts for up to 50 trades, including sides, actions, outcomes, holding periods and matched market or news observations. Market lookups use the symbol and an hour-rounded time. Individual records and amounts stay local.')));
  if (publicFundamentals) host.append(make('p', tr(
    'crypto.newsの過去記事は、話題の分類と日時だけを送ります。確定足は直前7日間から最大20件、取引は約定前後から各最大10件を選びます。',
    'For crypto.news articles only topic categories and timestamps are shared. Candle reviews use up to 20 articles from the preceding week. Trade reviews use up to 10 before and 10 after the fill.')));
  host.append(status);
  panel.before(host);
  const show = () => { host.hidden = mode.value !== 'live'; };
  show();
  mode.addEventListener('change', show);
  async function sync(write) {
    input.disabled = true;
    status.textContent = '';
    try {
      if (write) await chrome.storage.local.set({ [reviewPreference]:input.checked });
      input.checked = await automaticReviews(chrome);
    } catch {
      if (write) input.checked = !input.checked;
      status.textContent = tr('設定を更新できませんでした。', 'Could not update this setting.');
    }
    input.disabled = false;
  }
  input.onchange = event => { if (event.isTrusted) void sync(true); };
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'local' && changes[reviewPreference]) input.checked = changes[reviewPreference].newValue !== false;
  });
  void sync(false);
}

export function initFundamentalsSettings(panel) {
  if (!installed() || !panel) return;
  const mode = document.getElementById('mode');
  reviewSettings(panel, mode);
  if (publicFundamentals) return;
  const heading = make('summary', tr('ファンダメンタル記事の検索', 'Fundamentals search'));
  const label = make('label', tr('検索専用コード', 'Search access code'));
  const input = Object.assign(document.createElement('input'), {
    type: 'password', autocomplete: 'off', maxLength: 128, spellcheck: false,
  });
  label.append(input);
  const pair = make('button', tr('検索に接続', 'Connect search'));
  const clear = make('button', tr('検索接続を解除', 'Disconnect search'));
  pair.type = clear.type = 'button';
  const status = make('p', '');
  status.setAttribute('role', 'status');
  panel.append(heading, make('p', explanationOrigin + ' · ' + tr(
    '検索には専用のコードを使います（有効期間1時間）。APIキーを入力しないでください。AI総合分析には「AI解説」も接続してください。',
    'Use a dedicated search code for one hour of access. Never enter an API key. Connect AI explanations separately for AI analysis.')),
    label, pair, clear, status);
  const url = new URL(explanationOrigin);
  let active, expiry;
  async function change(op) {
    if (panel.hidden || active) return;
    const message = { op };
    if (op === 'pair') {
      message.code = input.value.trim();
      input.value = '';
    }
    const action = {};
    active = action;
    pair.disabled = clear.disabled = true;
    try {
      if (op === 'pair' && !await chrome.permissions.request({ origins: [url.protocol + '//' + url.hostname + '/*'] }))
        throw Error('permission');
      if (panel.hidden || active !== action) return;
      const port = action.port = chrome.runtime.connect({ name: portName });
      const reply = await new Promise((resolve, reject) => {
        port.onMessage.addListener(resolve);
        port.onDisconnect.addListener(() => reject(Error('expired')));
        port.postMessage(message);
      });
      if (reply.op === 'error') throw Error(reply.code);
      if (active !== action) return;
      const connected = reply.expiresAt > Date.now();
      clearTimeout(expiry);
      if (connected) expiry = setTimeout(() => void change('status'), reply.expiresAt - Date.now() + 1);
      label.hidden = pair.hidden = connected;
      clear.hidden = !connected;
      status.textContent = connected ? tr('有効期限 ', 'Connected until ') + new Date(reply.expiresAt).toISOString()
        : tr('検索未接続', 'Search disconnected');
    } catch (error) {
      if (active === action) status.textContent = errorText(error.message, op);
    } finally {
      action.port?.disconnect();
      if (active === action) {
        active = null;
        pair.disabled = clear.disabled = false;
      }
    }
  }
  function refresh() {
    panel.hidden = mode.value !== 'live';
    if (panel.hidden) {
      clearTimeout(expiry);
      active?.port?.disconnect();
      active = null;
      input.value = '';
      panel.open = false;
    }
  }
  refresh();
  mode.addEventListener('change', refresh);
  panel.addEventListener('toggle', () => {
    if (panel.open) void change('status');
    else {
      clearTimeout(expiry);
      input.value = '';
    }
  });
  pair.onclick = event => { if (event.isTrusted) void change('pair'); };
  clear.onclick = event => { if (event.isTrusted) void change('unpair'); };
}
