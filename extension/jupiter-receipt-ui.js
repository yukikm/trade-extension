import {
  eligibleJupiterPlan,
  jupiterOrderReceipt,
  jupiterPlanHold,
  jupiterRpcOrigin,
  jupiterSignature,
} from './jupiter-receipt.js';
import { replaceJupiterReceipt } from './storage.js';
import { tr } from './i18n.js';
const node = (type, text) => {
  const el = document.createElement(type);
  el.textContent = text;
  return el;
};
const labels = {
  unconfirmed: ['未確認', 'Unconfirmed'],
  accepted: ['受付済み', 'Accepted'],
  rejected: ['拒否', 'Rejected'],
  canceled: ['未約定取消', 'Canceled without fills'],
  partialCanceled: ['部分成立後の取消', 'Partially filled · remainder canceled'],
  partial: ['部分成立', 'Partially filled'],
  filled: ['全量成立', 'Fully filled'],
};
export function jupiterReceiptControl(box, plan, conflict, refresh, state) {
  if (!eligibleJupiterPlan(plan) || plan.entryReference || (state && !plan.jupiterReceipt)) return;
  const panel = node('details', ''),
    r = plan.jupiterReceipt;
  const hold = r && r.status !== 'unconfirmed' && jupiterPlanHold(plan,r);
  panel.className = 'jupiter-receipt';
  panel.append(
    node(
      'summary',
      tr('Jupiter の送信結果', 'Jupiter submission result') +
        ' · ' +
        tr(...(labels[r?.status] ?? labels.unconfirmed)) +
        (hold ? tr(' · 計画との照合は保留', ' · Plan match on hold') : ''),
    ),
  );
  panel.append(
    node(
      'p',
      tr(
        'この計画で本人が送信した取引の公開IDまたはエクスプローラのリンクを指定してください。許可した Solana RPC で要求と約定を読み取ります。',
        'Select the public ID or explorer link for the transaction you submitted for this plan. The permitted Solana RPC reads its request and executions.',
      ),
    ),
  );
  const form = node('form', ''),
    input = node('input', ''),
    label = node('label', tr('送信取引', 'Submission transaction'));
  input.required = true;
  input.maxLength = 140;
  input.autocomplete = 'off';
  input.spellcheck = false;
  input.value = r?.submit ?? '';
  input.readOnly = !!r;
  label.append(input);
  form.append(label);
  if (r) {
    const missing = tr('取得不能', 'Unavailable');
    panel.append(
      node(
        'p',
        tr('送信要求 / 成立 / 未成立（USD）', 'Submitted / filled / unfilled (USD)') +
          ' · ' +
          [r.requested, r.filled, r.remaining].map((v) => v ?? missing).join(' / '),
      ),
    );
    for (const [name, value] of [
      [tr('送信時の指値', 'Submitted limit'), r.triggerPrice && r.triggerPrice+' USD'],
      [tr('要求', 'Request'), r.request],
      [tr('建玉', 'Position'), r.position],
      ...(r.fills ?? []).map((f) => [tr('約定', 'Fill'), f.id + ' · ' + f.size + ' USD']),
    ])
      if (value) panel.append(node('p', name + ' · ' + value));
    if (r.checkedAt)
      panel.append(
        node(
          'small',
          tr('確定RPCの照会時刻 ', 'Finalized RPC checked at ') + new Date(r.checkedAt).toISOString(),
        ),
      );
    if (hold === 'quantity')
      panel.append(node('p',tr(
        '送信結果はUSDで確認しました。計画の数量と一致することを確認できないため、約定を自動で紐付けません。',
        'The submission reports USD. The planned quantity is unverified, so fills are not linked automatically.')));
    else if (hold)
      panel.append(node('p',tr(
        '保存した送信結果と計画の照合を保留しました。もう一度照会してください。',
        'Matching this submission to the plan is on hold. Check the submission again.')));
    else if (conflict)
      panel.append(
        node(
          'p',
          tr(
            '同じ公開IDを複数の計画が参照しています。照合を保留しました。',
            'Several plans claim the same public ID. Matching is on hold.',
          ),
        ),
      );
    else if (r.fills?.length && !state)
      panel.append(node('p', tr('対応する取引履歴の照合待ちです。', 'Awaiting matching exchange history.')));
  }
  const check = node('button', tr('確定した送信結果を照会', 'Check finalized submission')),
    status = node('p', '');
  check.type = 'submit';
  status.setAttribute('role', 'status');
  form.append(check, status);
  form.onsubmit = async (event) => {
    event.preventDefault();
    const sig = jupiterSignature(input.value.trim());
    if (!sig) {
      status.textContent = tr(
        '本番の公開トランザクションIDを確認してください。',
        'Check the mainnet transaction ID.',
      );
      return;
    }
    check.disabled = true;
    try {
      if (!(await chrome.permissions.request({ origins: [jupiterRpcOrigin] })))
        throw Error(tr('RPCのアクセス許可がありません。', 'RPC access was not granted.'));
      const result = await jupiterOrderReceipt(plan, sig);
      await replaceJupiterReceipt(plan, { ...result, checkedAt: Date.now() }, () => box.isConnected);
      await refresh();
    } catch (e) {
      status.textContent = tr('今回の照会は取得不能です。', 'This check is unavailable. ') + e.message;
      check.disabled = false;
    }
  };
  if (r) {
    const remove = node('button', tr('この送信結果との照合を解除', 'Unlink this submission'));
    remove.type = 'button';
    remove.onclick = async () => {
      try {
        await replaceJupiterReceipt(plan, null, () => box.isConnected);
        await refresh();
      } catch (e) {
        status.textContent = e.message;
      }
    };
    form.append(remove);
  }
  panel.append(form);
  box.append(panel);
}
