import { previewErasure, confirmErasure } from './account-erasure.js';
import { tr } from './i18n.js';

export function mountAccountErasure(root, venue) {
  if (root.dataset.venue === (venue || '')) return;
  root.replaceChildren();
  root.dataset.venue = venue || '';
  root.hidden = !venue;
  if (!venue) return;
  const make = (tag, label) => Object.assign(document.createElement(tag), { textContent: label || '' });
  const details = make('details'), label = make('label', tr('対象口座 ', 'Account '));
  const account = make('input'), inspect = make('button', tr('削除対象を確認', 'Review data to delete'));
  const result = make('div'), status = make('p'), confirm = make('button', tr('この口座のデータを削除', 'Delete this account’s data'));
  const cancel = make('button', tr('取り消す', 'Cancel'));
  account.autocomplete = 'off';
  account.maxLength = 200;
  label.append(account);
  details.append(make('summary', tr('口座データの一括削除', 'Delete account data')), label, inspect, result, confirm, cancel, status);
  root.append(details);
  status.setAttribute('role', 'status');
  for (const b of [inspect, confirm, cancel]) b.type = 'button';
  let preview, version = 0, choices = [];
  const reset = () => {
    version++;
    preview = null;
    choices = [];
    result.replaceChildren();
    status.textContent = '';
    confirm.hidden = cancel.hidden = true;
  };
  reset();
  account.oninput = cancel.onclick = reset;
  const scope = () => ({ venue, account: account.value.trim() });
  const names = { history: tr('取込明細', 'History rows'), plans: tr('計画・計画内集計', 'Plans or plan aggregates'),
    links: tr('照合', 'Links'), indexes: tr('索引', 'Index entries'), versions: tr('履歴の版', 'History versions'), scans: tr('同期位置・保存ページ', 'Sync checkpoints and pages'),
    feedback: tr('再注文の振り返り回答', 'Re-entry answers'),
    settings: tr('休止条件', 'Guard settings'), interventions: tr('休止記録', 'Pause records'), caches: tr('一時データ', 'Cached records') };
  inspect.onclick = async () => {
    reset();
    const seq = version, selected = scope();
    if (!selected.account || selected.account.length > account.maxLength) {
      status.textContent = tr('取込時の口座名または公開アドレスを入力してください。', 'Enter the imported account name or public address.');
      return;
    }
    try {
      const p = await previewErasure(selected);
      if (seq !== version || !root.contains(details)) return;
      preview = p;
      result.append(make('p', venue + ' · ' + selected.account + tr(' · 全サブ口座', ' · All subaccounts') +
        (p.subaccounts.length ? ' (' + p.subaccounts.join(', ') + ')' : '')));
      for (const [key, n] of Object.entries(p.counts)) if (Object.hasOwn(names, key)) result.append(make('div', names[key] + ' · ' + n));
      if (p.legacyPlans.length) result.append(make('p', tr('旧版で参照口座を保存していない計画です。この口座の集計を含む計画を選択してください。', 'These older plans lack a reference account. Select the plans containing this account’s aggregates.')));
      for (const plan of p.legacyPlans) {
        const option = make('label'), box = make('input'); box.type = 'checkbox';
        const date = new Date(plan.time);
        const time = Number.isFinite(date.valueOf()) ? date.toISOString() : '';
        option.append(box, ' ' + [plan.symbol, time, plan.id].filter(Boolean).join(' · '));
        result.append(option);
        choices.push([box, plan.id]);
      }
      confirm.hidden = cancel.hidden = false;
      if (p.pending) status.textContent = tr('前回の削除は未完了です。内容を確認して再試行してください。', 'Deletion is incomplete. Review the remaining items and retry.');
    } catch (e) { if (seq === version) status.textContent = e.message; }
  };
  confirm.onclick = async e => {
    if (!e.isTrusted || !preview || confirm.disabled) return;
    const selected = scope(), p = preview;
    account.disabled = confirm.disabled = inspect.disabled = cancel.disabled = true;
    try {
      await confirmErasure(selected, p, choices.filter(([box]) => box.checked).map(([, id]) => id));
      reset();
      account.value = '';
      status.textContent = tr('口座データを削除しました。', 'Account data deleted.');
    } catch (error) {
      reset();
      status.textContent = tr('削除は完了していません。「削除対象を確認」から再試行してください。', 'Deletion did not complete. Review the remaining data and retry. ') + error.message;
    } finally { account.disabled = confirm.disabled = inspect.disabled = cancel.disabled = false; }
  };
}
