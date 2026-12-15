import { tr, currentLanguage } from './i18n.js';
import { explanationSpec, validExplanation } from './explanation-contract.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { publicFundamentals } from './fundamentals-endpoint.js';
import { historyRevisionKey, journalBaseline, storedHistory } from './review-history.js';

const destination = new URL(explanationOrigin);
const originPattern = destination.protocol + '//' + destination.hostname + '/*';
const sessionKey = 'perp-atlas/explanation-session';
const liveMode = () => document.getElementById('mode').value === 'live';
const installed = () => location.protocol === 'chrome-extension:' && !!globalThis.chrome?.runtime?.id;
const connect = () => chrome.runtime.connect({ name: 'perp-explanation-v2' });
const active = new Map(), changed = new WeakSet();
const revisions = new WeakMap(), checks = new WeakMap();
const orderQuestions = new WeakMap();

// The order panel already received a trusted click. The dashboard can
// continue it only after taking the matching single-use order receipt.
export function runOrderComparison(trigger) {
  if (globalThis.PerpAtlasDetail) orderQuestions.get(trigger)?.();
}

// Storage events run later, and never reach the tab which made the edit.
// Bind personal comparisons to the ledger that produced the visible rows.
export function bindExplanationHistory(container, file, group) {
  revisions.set(container, { revision:file.revision ?? null, accountRevisions:file.accountRevisions, group });
}

function historyCheck(root) {
  let owner = root;
  while (owner && !revisions.has(owner)) owner = owner.parentElement;
  try {
    if (owner) {
      const binding = revisions.get(owner), key = binding.group?.();
      const [venue, account] = key ? JSON.parse(key) : [];
      const revision = account && journalBaseline(binding, venue, account);
      const valid = () => {
        try {
          const raw = localStorage.getItem(historyRevisionKey);
          if (!raw) return false;
          if (raw === JSON.stringify(binding.revision)) return true;
          if (!revision || !(raw.startsWith('pending/erasure/') || raw.startsWith('"erased/'))) return false;
          return journalBaseline(storedHistory(), venue, account) === revision;
        } catch { return false; }
      };
      valid.owner = revision ? {venue,account,revision} : {revision:binding.revision};
      return valid;
    }
  } catch { /* A deleted or unreadable ledger cannot authorize a comparison. */ }
  return () => false;
}

function el(tag, text, className) {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}
function button(label, action, className) {
  const node = el('button', label, className);
  node.type = 'button';
  node.onclick = action;
  return node;
}
const labels = {
  open_costs: ['費用を見る', 'See costs'], open_sample: ['対象件数を確認', 'Check sample'],
  open_returns: ['騰落率を見る', 'See returns'], open_volume: ['出来高を見る', 'See volume'],
  open_trades: ['取引実績を見る', 'See trades'], open_profits: ['見送る利益を見る', 'See profits missed'],
  open_losses: ['回避する損失を見る', 'See losses avoided'], open_median: ['中央値で見る', 'Compare medians'],
  open_periods: ['期間別に見る', 'Compare periods'], open_size_band: ['同じ元本帯で見る', 'Compare similar sizes'],
};
export function errorText(code) {
  const reasons = {
    feature_disabled: ['この機能は無効です。', 'This feature is disabled.'],
    unauthorized: ['未接続または認証の期限切れです。接続コードを確認してください。', 'Check the pairing code or reconnect.'],
    explanations_disabled: ['サーバーのAI解説が無効です。', 'AI explanations are disabled on the server.'],
    invalid_explanation: ['応答と根拠が一致しないため表示しません。', 'The response did not match the evidence.'],
    invalid_request: ['送信内容を確認できません。条件を開き直してください。', 'Reopen the comparison to verify the inputs.'],
    source_timeout: ['応答が時間内に届きませんでした。', 'The request timed out.'],
    busy: ['別の解説を処理中です。', 'Another explanation is in progress.'],
    quota_exceeded: ['本日の利用枠を使い切りました。', 'Daily allowance used up.'],
    budget_exceeded: ['サーバーの費用上限に達しました。', 'Server budget reached.'],
    rate_limited: ['混雑しています。時間を置いてお試しください。', 'Rate limited. Try again later.'],
    duplicate_request: ['この要求は処理済みです。', 'This request was already processed.'],
    source_unavailable: ['モデルを利用できません。', 'The model is unavailable.'],
    permission: ['解説APIへの接続が許可されていません。', 'Access to the explanation API was denied.'],
  };
  return Object.hasOwn(reasons, code) ? tr(...reasons[code]) :
    tr('解説サーバーに接続できません。', 'Cannot reach the explanation server.');
}
function quotaText({ standard, detail }) {
  return tr('本日の残り　通常 ' + standard + '回 · 詳細 ' + detail + '回（UTC基準）',
    'Remaining today · ' + standard + ' standard · ' + detail + ' detailed (UTC)');
}

function settingsAction(message) {
  return new Promise((resolve, reject) => {
    const port = connect();
    port.onDisconnect.addListener(() => reject(Error('offline')));
    port.onMessage.addListener(reply => {
      port.disconnect();
      if (reply.op === 'error') reject(Error(reply.code));
      else resolve(reply);
    });
    port.postMessage(message);
  });
}

export function initExplanationSettings() {
  const panel = document.getElementById('ai-settings');
  const invalidate = () => { for (const close of [...active.values()]) close(true); };
  window.addEventListener('pagehide', invalidate);
  window.addEventListener('hashchange', invalidate);
  window.addEventListener('storage', event => {
    if (event.key !== historyRevisionKey) return invalidate();
    for (const [root, close] of active) {
      const check = checks.get(root);
      if (check && !check()) close(true);
    }
  });
  window.addEventListener('perp-account-erasing', ({detail}) => {
    for (const [root, close] of active) {
      const owner = checks.get(root)?.owner;
      if (owner && (!owner.account || (owner.venue === detail.venue && owner.account === detail.account))) close(true);
    }
  });
  window.addEventListener('perp-plans-changed', invalidate);
  document.addEventListener('toggle', event => {
    if (event.target.tagName !== 'DETAILS' || event.target.open) return;
    for (const [root, close] of active) if (event.target.contains(root)) close(true);
  }, true);
  // Several tables are replaced as a unit, also when a journal is deleted.
  new MutationObserver(() => {
    for (const [root, close] of active) if (!root.isConnected || root.closest('[hidden]')) close(true);
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['hidden'] });
  document.addEventListener('input', event => {
    if (!event.target.closest('.ai-comparison, #ai-settings, #account-erasure')) invalidate();
  }, true);
  if (!installed()) return;
  const summary = el('summary'), code = el('input'), label = el('label', tr('接続コード', 'Pairing code'));
  code.type = 'password';
  code.autocomplete = 'off';
  code.maxLength = 128;
  code.spellcheck = false;
  label.append(code);
  const status = el('p');
  status.setAttribute('role', 'status');
  let working = false, expiryTimer;
  const update = async () => {
    const current = (await chrome.storage.session.get(sessionKey))[sessionKey];
    const connected = current?.origin === explanationOrigin && current.expiresAt > Date.now();
    clearTimeout(expiryTimer);
    if (connected) expiryTimer = setTimeout(() => {
      invalidate();
      status.textContent = errorText('unauthorized');
      void update();
    }, current.expiresAt - Date.now() + 1);
    summary.textContent = (publicFundamentals ? tr('追加AI機能の接続（招待制） · ', 'Additional AI tools (invite only) · ') :
      tr('AI解説 · ', 'AI explanations · ')) + (connected
      ? tr('接続中', 'Connected') : tr('未接続', 'Disconnected'));
    label.hidden = pair.hidden = connected;
    disconnect.hidden = !connected;
    panel.hidden = !liveMode();
    if (panel.hidden) code.value = '';
  };
  async function change(event, pairing) {
    if (!event.isTrusted || !liveMode() || working) return;
    working = pair.disabled = disconnect.disabled = true;
    invalidate();
    status.textContent = tr('接続を確認中…', 'Checking connection…');
    try {
      if (pairing && !await chrome.permissions.request({ origins: [originPattern] }))
        throw Error('permission');
      if (!liveMode()) return;
      const reply = await settingsAction(pairing ? { op: 'pair', code: code.value.trim() } : { op: 'unpair' });
      const expiry = pairing && new Date(reply.expiresAt).toLocaleTimeString(currentLanguage());
      status.textContent = pairing ? tr('接続の有効期限　' + expiry, 'Connected until ' + expiry)
        : tr('接続を解除しました。', 'Disconnected.');
    } catch (e) {
      status.textContent = errorText(e.message);
    } finally {
      code.value = '';
      working = pair.disabled = disconnect.disabled = false;
      await update();
    }
  }
  const pair = button(tr('接続する', 'Connect'), event => change(event, true));
  const disconnect = button(tr('接続を解除', 'Disconnect'), event => change(event, false));
  const actions = el('div', '', 'ai-actions');
  actions.append(label, pair, disconnect);
  panel.append(summary);
  if (publicFundamentals) panel.append(el('p', tr(
    '損益のAI比較とファンダメンタル分析は接続コードなしで使えます。',
    'P&L comparisons and market reviews work without a pairing code.')));
  panel.append(el('p', tr(
    explanationOrigin + ' の解説サーバーで発行したコードを使います。APIキーは入力しないでください。自動講評は「AIの講評」の設定で変更できます。',
    'Use the code from the explanation server at ' + explanationOrigin + '. Never enter an API key. Change automatic reviews under AI review.')), actions, status);
  chrome.storage.onChanged.addListener((changes, area) => {
    if (area === 'session' && changes[sessionKey]) {
      invalidate();
      if (!working) status.textContent = changes[sessionKey].newValue ? '' : errorText('unauthorized');
      void update();
    }
    if (area === 'local' && changes['perp-atlas/language']) invalidate();
  });
  document.getElementById('mode').addEventListener('change', update);
  panel.addEventListener('toggle', () => { if (panel.open) void update(); });
  void update();
}

function previewDetails(input) {
  const details = el('details');
  details.append(el('summary', tr('送信する全項目を確認', 'Review all outgoing fields')),
    el('pre', JSON.stringify(input, null, 2)));
  return details;
}

// The model can only order a local explanation and choose fixed destinations.
// Do not put model text, HTML or a model-provided URL in the document.
export function mountExplanation(container, options, openPort = installed() ? connect : null) {
  const { question, source, local, caveat, open, replay, render } = options;
  const input = options.input && structuredClone(options.input);
  const spec = explanationSpec(input);
  const root = el('div', '', 'ai-comparison'), body = el('div', '', 'ai-body');
  const direct = publicFundamentals && !replay && spec && render && openPort && liveMode();
  const trigger = button(direct ? 'AI · ' + question : question, event => {
    if (direct && !event.isTrusted) return;
    if (body.hidden) expand();
    else close(false, true);
  }, 'ai-question');
  if (publicFundamentals) orderQuestions.set(trigger, () => { if (body.hidden) expand(); });
  const hint = el('small');
  const showChange = () => { hint.textContent = tr('条件が変わりました。質問を選び直してください。', 'Conditions changed. Reopen the question.'); };
  if (changed.delete(container)) showChange();
  trigger.setAttribute('aria-expanded', 'false');
  body.hidden = true;
  body.setAttribute('aria-live', 'polite');
  root.append(trigger);
  if (direct) {
    const note = el('small', input.scope === 'public'
      ? tr('比較用の分類をOpenAIに送信します。金額は端末内に残ります。',
        'Shares comparison categories with OpenAI. Amounts stay on this device.')
      : tr('取引の傾向を分類してOpenAIに送信します。金額や口座は送りません。',
        'Shares trade patterns with OpenAI. Amounts and accounts stay on this device.'));
    note.id = 'ai-info-' + crypto.randomUUID();
    trigger.setAttribute('aria-describedby', note.id);
    root.append(note);
  }
  root.append(hint, body);
  container.append(root);
  let port, dayTimer;
  function stop() {
    const prior = port;
    port = null;
    prior?.disconnect();
  }
  function close(stale, focus = false) {
    clearTimeout(dayTimer);
    stop();
    active.delete(root);
    if (!body.hidden && stale) showChange();
    body.hidden = true;
    body.replaceChildren();
    trigger.setAttribute('aria-expanded', 'false');
    if (focus) trigger.focus();
  }
  root.addEventListener('keydown', event => {
    if (event.key === 'Escape' && !body.hidden) {
      event.stopPropagation();
      close(false, true);
    }
  });
  const evidence = (next) => button(tr(...(labels[next] ?? ['根拠を見る', 'See evidence'])), () => open(next));
  function result(data, example) {
    const box = el('div', '', 'ai-result');
    box.append(el('strong', example ? tr('説明例 · 通信なし', 'Example · offline') : tr('AI解説', 'AI explanation')),
      el('p', render(data)));
    if (caveat) box.append(el('p', caveat));
    const actions = el('div', '', 'ai-actions');
    if (open) for (const next of [data.next].flat()) actions.append(evidence(next));
    box.append(actions);
    return box;
  }
  function expand() {
    hint.textContent = '';
    trigger.setAttribute('aria-expanded', 'true');
    body.hidden = false;
    active.set(root, close);
    const cancel = button(tr('閉じる', 'Close'), () => close(false, true));
    const state = el('div');
    const title = replay && !source?.includes(tr('合成例', 'Synthetic'))
      ? tr('合成例 · 端末内', 'Synthetic example · on device') : tr('端末内', 'On device');
    const summary = el('div');
    summary.append(el('p', local));
    if (caveat) summary.append(el('p', caveat));
    if (open) summary.append(evidence());
    const sourceLabel = el('strong', [source, title].filter(Boolean).join(' · '));
    body.append(sourceLabel, summary, state, cancel);
    function showResult(data, example) {
      // Keep the local fallback available without repeating every amount and
      // caveat directly above the finished explanation.
      const original = el('details');
      original.append(el('summary', tr('端末の集計と根拠を見る', 'See local summary and evidence')));
      if (direct) original.append(sourceLabel);
      original.append(summary);
      state.replaceChildren(result(data, example), original);
    }
    if (!spec || !render) return;
    if (replay) {
      const data = { focus: spec.focus[0], evidence: spec.required, caveat: spec.caveat[0],
        next: spec.detail ? spec.next.slice(0, 2) : spec.next[0] };
      showResult(data, true);
      return;
    }
    if (!openPort || !liveMode()) return;
    const currentHistory = input.scope === 'public' ? () => true : historyCheck(root);
    checks.set(root, currentHistory);
    const valid = () => active.has(root) && root.isConnected && !root.closest('[hidden]') &&
      liveMode() && !root.closest('details:not([open])') && currentLanguage() === input.locale && currentHistory();
    if (direct) {
      function retry(code) {
        stop();
        cancel.textContent = tr('閉じる', 'Close');
        state.replaceChildren(el('p', errorText(code === 'unauthorized' ? 'source_unavailable' : code), 'ai-error'),
          button(tr('もう一度比較する', 'Retry comparison'), e => { if (e.isTrusted) compare(); }));
      }
      function compare() {
        if (!valid()) return close(true);
        if (port) return;
        const generation = crypto.randomUUID();
        cancel.textContent = tr('キャンセル', 'Cancel');
        state.replaceChildren(el('strong', tr('AIで比較中…', 'Comparing with AI…')));
        try {
          const channel = port = openPort();
          channel.onDisconnect.addListener(() => { if (port === channel) retry('offline'); });
          channel.onMessage.addListener(reply => {
            if (channel !== port) return;
            if (!valid()) return close(true);
            if (reply?.op === 'error') return retry(reply.code);
            if (reply?.op !== 'result' || reply.generation !== generation || !validExplanation(input, reply.explanation))
              return retry('invalid_explanation');
            stop();
            showResult(reply.explanation, false);
            cancel.textContent = tr('閉じる', 'Close');
          });
          // Only classification fields reach the API. The worker uses the
          // optional owner locally to check that the ledger is still current.
          channel.postMessage({ op:'compare', generation, input,
            ...(currentHistory.owner && { owner:currentHistory.owner }) });
        } catch { retry('offline'); }
      }
      compare();
      return;
    }
    let generation;
    // The local edition still uses paired sessions and a UTC daily limit.
    const dayEnd = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
    dayTimer = setTimeout(() => close(true), dayEnd - Date.now());
    const validPreview = () => Date.now() < dayEnd && valid();
    function fail(code) {
      stop();
      const needsPairing = code === 'unauthorized' && ['explain-size', 'explain-history'].includes(container.id);
      const retry = code === 'unauthorized' ? button(tr('AIの接続設定を開く', 'Open AI connection settings'), () => {
        const settings = document.getElementById('ai-settings');
        settings.open = true;
        settings.querySelector('summary').focus();
      }) : button(tr('もう一度確認', 'Review again'), preview);
      const message = needsPairing
        ? tr('上の集計は端末内で計算しました。AIで比較するには、接続コードでAIに接続してください。',
          'The figures above were calculated on this device. Connect with a pairing code for an AI comparison.')
        : errorText(code);
      state.replaceChildren(el('p', message, needsPairing ? 'ai-pairing' : 'ai-error'), retry);
      cancel.textContent = tr('閉じる', 'Close');
    }
    function preview() {
      if (!validPreview()) return close(true);
      stop();
      const channel = port = openPort();
      generation = crypto.randomUUID();
      state.replaceChildren(previewDetails(input));
      channel.onDisconnect.addListener(() => { if (channel === port) fail('offline'); });
      let confirm, consented, allowanceChallenge;
      channel.onMessage.addListener(reply => {
        if (channel !== port) return;
        if (!validPreview()) return close(true);
        if (reply.op === 'error') return fail(reply.code);
        if (reply.generation !== generation) return fail('invalid_explanation');
        if (reply.op === 'prepared') {
          const lookup = button(tr('利用枠を照会する', 'Check remaining allowance'), event => {
            if (!event.isTrusted || lookup.disabled) return;
            if (!validPreview()) return close(true);
            lookup.disabled = true;
            allowanceChallenge = reply.challenge;
            lookup.textContent = tr('利用枠を確認中…', 'Checking allowance…');
            channel.postMessage({ op: 'allowance', authorized: true, generation, challenge: reply.challenge });
          });
          state.replaceChildren(el('p', tr(
            explanationOrigin + ' にこの接続の認証情報を送って残り回数を確認します。説明の分類は、内容を確認して生成を選んだときに送ります。',
            'Check your remaining allowance by sending this connection’s authorization to ' + explanationOrigin +
              '. The categories are sent when you approve generating the explanation.')),
            previewDetails(input), lookup);
        } else if (reply.op === 'verify-allowance' && allowanceChallenge && reply.challenge === allowanceChallenge) {
          allowanceChallenge = null;
          channel.postMessage({ op: 'allowance-verified', generation, challenge: reply.challenge });
        } else if (reply.op === 'preview') {
          const { remaining, challenge } = reply;
          const checks = el('div', '', 'ai-consent');
          const allow = (ja, en) => {
            const check = el('input'), label = el('label');
            check.type = 'checkbox';
            check.autocomplete = 'off';
            label.append(check, el('span', tr(ja, en)));
            checks.append(label);
            return check;
          };
          const pub = input.scope !== 'personal' && allow('公開指標・試算の分類を今回送る', 'Share market or simulation categories once');
          const personal = input.scope !== 'public' && allow('個人の取引から得た分類を今回送る', 'Share personal trade categories once');
          consented = () => (!pub || pub.checked) && (!personal || personal.checked);
          let pending = false;
          confirm = button(tr('この内容で説明を作る', 'Generate this explanation'), event => {
            if (!event.isTrusted || pending || !consented()) return;
            if (!validPreview()) return close(true);
            pending = confirm.disabled = true;
            confirm.textContent = tr('説明を作成中…', 'Generating…');
            cancel.textContent = tr('キャンセル', 'Cancel');
            channel.postMessage({ op: 'confirm', challenge, generation, public: !!pub, personal: !!personal });
          }, 'primary');
          confirm.disabled = true;
          checks.onchange = () => {
            if (pending) return close(false, true);
            confirm.disabled = !consented();
          };
          const model = spec.detail ? 'GPT-6.2 Sol' : 'GPT-6.1 Terra';
          state.replaceChildren(el('strong', explanationOrigin + ' → OpenAI · ' + model),
            el('p', quotaText(remaining)), el('p', describe(input, options.oracle)), previewDetails(input),
            el('small', tr('金額・注文ID・口座・ウォレット・記事やメモは送りません。OpenAIで不正利用監視のため通常最長30日間保持される場合があります。送信済みの内容は取り消せません。',
              'Amounts, IDs, accounts, wallets, articles and notes stay local. OpenAI may retain data for abuse monitoring for up to 30 days. Sent data cannot be recalled.')));
          if (remaining[spec.detail ? 'detail' : 'standard'] > 0) state.append(checks, confirm);
          else state.append(el('p', errorText('quota_exceeded')));
        } else if (reply.op === 'verify' && consented?.()) {
          channel.postMessage({ op: 'verified', challenge: reply.challenge, generation });
        } else if (reply.op === 'result' && consented?.() && validExplanation(input, reply.explanation)) {
          stop();
          showResult(reply.explanation, false);
          state.append(el('small', quotaText(reply.remaining)));
          cancel.textContent = tr('閉じる', 'Close');
          if (document.activeElement === document.body || body.contains(document.activeElement))
            cancel.focus({ preventScroll: true });
        } else fail('invalid_explanation');
      });
      channel.postMessage({ op: 'prepare', generation, input, mode: 'live', ...(currentHistory.owner && { owner: currentHistory.owner }) });
    }
    preview();
  }
  return () => {
    orderQuestions.delete(trigger);
    if (!body.hidden || hint.textContent) changed.add(container);
    close(false);
    root.remove();
  };
}

// Explain what can be inferred even though the preview contains no amounts.
function describe({ task, basis, facts }, oracle) {
  const polarity = id => id.endsWith('_negative') ? tr('マイナス', 'negative')
    : id.endsWith('_positive') ? tr('プラス', 'positive') : tr('ゼロ', 'zero');
  const band = id => id.endsWith('_30_plus') ? tr('30件以上', '30+') : tr('10〜29件', '10–29');
  if (task === 'plan_gap') {
    const components = {
      size: ['数量', 'quantity'], entry: ['入口価格', 'entry price'], exit: ['出口価格', 'exit price'],
      cost: ['費用', 'costs'], residual: ['決済集計・丸め', 'settlement and rounding'],
    };
    const impact = id => tr(...components[id.split('_')[0]]) + ' ' + polarity(id);
    const level = basis === 'take_profit' ? tr('利確', 'take-profit') : tr('損切', 'stop-loss');
    const below = facts[0] === 'net_below_plan';
    return tr(level + '計画を' + (below ? '下回り' : '上回り') + '、寄与の絶対額は' + impact(facts[1]) +
      'が最大、次が' + impact(facts[2]) + 'です。', 'Net P&L is ' + (below ? 'below ' : 'above ') + 'the ' +
      level + ' plan. Largest impacts in order · ' + impact(facts[1]) + ', ' + impact(facts[2]) + '.');
  }
  if (task === 'size_compare') return tr(
    '同じ標本で大きい元本の平均は' + polarity(facts[1]) + '、小さい元本は' + polarity(facts[2]) + '。損益率の比較と費用の範囲も送ります。',
    'Matched sample · mean at larger size ' + polarity(facts[1]) + ', smaller size ' + polarity(facts[2]) + '. Includes rate comparison and cost coverage.');
  if (task === 'market_context') return oracle
    ? tr('現物・オラクル価格の上下と、現物出来高の中央値との比較を送ります。', 'Shares spot and oracle price directions and spot volume relative to the median.')
    : tr('現物・先物の上下と、現物出来高の中央値との比較を送ります。', 'Shares spot and perp directions and spot volume relative to the median.');
  if (task === 'pause_replay') return tr('見送りは' + band(facts[0]) + '。利益と損失の両方があり、純損益差の符号と判定基準も送ります。',
    'Skipped ' + band(facts[0]) + ' with both wins and losses. Includes the direction of the net difference and accounting basis.');
  if (basis === 'similar_setups') return tr(
    '個人の実績は' + band(facts[2]) + 'で平均は' + polarity(facts[0]) + '。固定元本の試算は平均' + polarity(facts[1]) + '。数量と費用の前提を含みます。',
    'Personal · ' + band(facts[2]) + ' positions, mean ' + polarity(facts[0]) + '. Fixed-size simulation · mean ' +
      polarity(facts[1]) + '. Includes sizing and cost assumptions.');
  return tr('連敗後' + band(facts[0]) + 'と対照群' + band(facts[1]) + 'の損失平均・中央値の大小と、期間別の傾向を送ります。',
    'Compares mean and median losses after a losing streak (' + band(facts[0]) + ') with controls (' + band(facts[1]) + '), including period differences.');
}
