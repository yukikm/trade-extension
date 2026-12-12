import { orderHistoryPicker } from './order-history-picker.js';
import { gmSubmissionControl } from './gmtrade-submission-ui.js';
import { gmSubmissionConflict } from './gmtrade-match.js';
import { tr } from './i18n.js';
import { referenceLabel, validReference } from './verified-references.js';
import { replaceEntryReference } from './storage.js';

export function referenceControl(box, p, state, refresh, plans) {
  if (p.venue==='gmtrade') {
    gmSubmissionControl(box,p,state,refresh,gmSubmissionConflict(p,plans));
    if (p.gmSubmission) return;
  }
  const name = referenceLabel(p);
  if (!name || (!p.entryReference && (state || p.jupiterReceipt))) return;
  if (!p.entryReference) {
    orderHistoryPicker(box,p,refresh);
    if (!p.capture) return;
  }
  const panel = document.createElement('details');
  panel.className = 'entry-reference';
  const summary = document.createElement('summary');
  summary.textContent = p.entryReference ? name + ' · ' + p.entryReference :
    tr('履歴取込前に識別子を登録', 'Register an ID before importing fills');
  const hint = document.createElement('p');
  hint.textContent = tr('取引所に表示された公開IDだけを入力してください。取込のたびに口座・銘柄・方向・時刻とIDを照合します。秘密鍵や署名用データは入力しないでください。',
    'Use only the public ID shown by the exchange. Each import checks the account, market, side, time and ID. Never enter private keys or signing data.');
  if (p.venue === 'phoenix') hint.append(tr(' 約定IDは slot/slotIndex/eventIndex、注文は order:slot/slotIndex/instructionIndex/eventIndex です。',
    ' Enter a fill as slot/slotIndex/eventIndex, or an order as order:slot/slotIndex/instructionIndex/eventIndex.'));
  if (['gmtrade','jupiter'].includes(p.venue) && p.capture?.orderType && !p.entryReferenceEvidence) {
    hint.append(tr(' 計画の数量や指値を確認できない場合は参考IDとしてのみ扱います。送信と元の注文種別は未確認です。',
      ' The ID is for reference only when the quantity or limit cannot be checked. Submission and original order type are unverified.'));
  }
  if (['gmtrade','jupiter'].includes(p.venue) && p.entryReferenceEvidence) {
    const row = p.entryReferenceEvidence;
    hint.textContent = tr('選択した増加約定 ', 'Selected increase fill ') + new Date(row.time).toISOString() +
      ' · '+row.amount+' USD'+(row.price ? ' · '+row.price+' USD / '+p.symbol : '')+
      tr('。送信と元の注文種別は未確認です。',' · Submission and original order type unverified.');
    if (row.referenceOnly) {
      summary.textContent = tr('参考IDのみ · ', 'Reference only · ') + p.entryReference;
      hint.append(tr(' 計画の数量または指値を照合できないため、約定との自動照合は行いません。送信結果から確認するには、このIDを解除してください。',
        ' Quantity or limit could not be confirmed. Fills are not linked automatically. Remove this ID to check the submission instead.'));
    }
  }
  const form = document.createElement('form');
  const label = document.createElement('label');
  label.textContent = name;
  const input = document.createElement('input');
  input.required = true;
  input.maxLength = 100;
  input.autocomplete = 'off';
  input.spellcheck = false;
  label.append(input);
  if (!p.entryReference) form.append(label);
  const button = document.createElement('button');
  button.type = 'submit';
  button.textContent = p.entryReference ? tr('登録したIDを解除', 'Remove registered ID') : tr('IDを登録', 'Register ID');
  const message = document.createElement('p');
  message.setAttribute('role', 'status');
  form.append(button, message);
  form.onsubmit = async event => {
    event.preventDefault();
    const value = p.entryReference ? null : input.value.trim();
    if (value !== null && !validReference(p, value)) {
      message.textContent = tr('IDの形式を確認してください。', 'Check the ID format.');
      input.focus();
      return;
    }
    button.disabled = true;
    try {
      await replaceEntryReference(p, value, () => box.isConnected);
      await refresh();
    } catch (e) {
      button.disabled = false;
      message.textContent = e.message;
    }
  };
  panel.append(summary, hint, form);
  box.append(panel);
}
