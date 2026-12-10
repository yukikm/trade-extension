import { pacificaOrderStatus } from './account.js';
import { validReference } from './verified-references.js';
import { tr } from './i18n.js';
import { button, el } from './review-elements.js';

export function pacificaOrderControl(plan, plans) {
  const box = el('div');
  if (plan.venue !== 'pacifica' || !validReference(plan,plan.entryReference) || (plan.subaccount ?? 0) !== 0) return box;
  const repeats = plans.filter(p => p.venue === plan.venue && p.account === plan.account &&
    (p.subaccount ?? 0) === 0 && p.entryReference === plan.entryReference);
  if (repeats.length !== 1) {
    box.append(el('p',tr('同じ注文IDを複数の計画に登録しているため、照合を保留します。',
      'Multiple plans refer to this order ID. Order verification is pending.')));
    return box;
  }
  const status = el('p');
  status.setAttribute('role','status');
  const load = button(tr('登録IDの注文状態をPacificaに照会','Check registered order ID with Pacifica'),async () => {
    load.disabled = true;
    status.textContent = tr('注文口座の履歴を取得中…','Loading account order history…');
    try {
      const result = await pacificaOrderStatus(plan,fetch,AbortSignal.timeout(20000));
      if (!box.isConnected) return;
      const names = {accepted:tr('受付済み','Accepted'),rejected:tr('拒否','Rejected'),cancelled:tr('未約定取消','Cancelled without fills'),
        partialCancel:tr('部分成立後の取消','Cancelled after partial fill'),filled:tr('全量成立','Filled'),partial:tr('部分成立','Partially filled')};
      status.textContent = result.state === 'unknown' ? tr('登録IDの注文状態は未確認です。','Order status for the registered ID is unverified.')
        : [names[result.state],tr('注文 ','Ordered ')+result.initial,tr('成立 ','Filled ')+result.filled,
          tr('取消 ','Cancelled ')+result.cancelled,tr('残 ','Remaining ')+result.remaining].join(' · ')+' '+result.unit+
          ' · '+new Date(result.updatedAt).toISOString()+' · Pacifica orders/history';
    } catch (error) {
      if (box.isConnected) status.textContent = tr('注文状態は未確認です。','Order status unverified. ')+error.message;
    } finally { load.disabled = false; }
  });
  box.append(load,status);
  return box;
}
