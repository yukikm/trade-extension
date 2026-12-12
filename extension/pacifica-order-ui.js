import { pacificaOrderStatus } from './account.js';
import { storedHistory } from './review-history.js';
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
      const result = await pacificaOrderStatus(plan,fetch,AbortSignal.timeout(20000),storedHistory);
      if (!box.isConnected) return;
      const names = {accepted:tr('受付済み','Accepted'),rejected:tr('拒否','Rejected'),cancelled:tr('未約定取消','Cancelled without fills'),
        partialCancel:tr('部分成立後の取消','Cancelled after partial fill'),filled:tr('全量成立','Filled'),partial:tr('部分成立','Partially filled')};
      const reasons = {
        orderType: tr('保存した注文種別と取引所の成行・指値が異なります。','The exchange order type differs from the captured market or limit order.'),
        missingType: tr('保存時の成行・指値を確認できません。','The saved plan has no verified order type.'),
        registration: tr('注文作成とID登録の順序が一致しません。','Order creation and ID registration are out of sequence.'),
        fillDetails: tr('取込済みの約定の市場・方向・時刻・数量または価格が注文履歴と矛盾します。','An imported fill conflicts with the order market, side, time, quantity or limit price.'),
        fillAmount: tr('Pacificaの注文成立量と直接取り込んだ約定数量が矛盾します。','The order fill total conflicts with directly imported executions.'),
      };
      if (result.state === 'unknown') {
        status.textContent = tr('登録IDの注文状態は未確認です。','Order status for the registered ID is unverified. ') + (reasons[result.reason] ?? '');
        return;
      }
      const stamp = ms => new Date(ms).toISOString();
      const journal = result.journal === 'checked' ? tr('対象期間の直接取込と数量一致','Quantity agrees with the direct import covering this period') :
        result.journal === 'partial' ? tr('取得済みの一部約定を照合','Available fills checked; coverage is partial') :
        tr('対象期間の直接取込は未確認','Direct fill coverage is unverified');
      status.textContent = [
        tr('手動登録IDの取引所記録。計画との自動照合は未確認。','Exchange record for a manually registered ID. Its link to this plan is unverified.'),
        'ID '+result.orderId, names[result.state], tr('注文 ','Ordered ')+result.initial, tr('成立 ','Filled ')+result.filled,
        tr('取消 ','Cancelled ')+result.cancelled,tr('残 ','Remaining ')+result.remaining+' '+result.unit,
        tr('計画操作 ','Plan action ')+stamp(plan.time),tr('取引所で作成 ','Created at exchange ')+stamp(result.createdAt),
        tr('取引所で更新 ','Updated at exchange ')+stamp(result.updatedAt),
        tr('ID登録 ','ID registered ')+(plan.entryReferenceRegisteredAt ? stamp(plan.entryReferenceRegisteredAt) : tr('未収録','not recorded')),
        journal, 'Pacifica orders/history',
      ].join(' · ');
    } catch (error) {
      if (box.isConnected) status.textContent = tr('注文状態は未確認です。','Order status unverified. ')+error.message;
    } finally { load.disabled = false; }
  });
  const saved = plan.entryReferenceEvidence;
  if (saved?.orderId === plan.entryReference && ['accepted','partial'].includes(saved.state)) {
    box.append(el('p',tr('登録時点の成立量は ', 'Filled at registration · ')+saved.filled+' '+saved.unit+
      tr('。追加の約定があれば、登録IDを解除して履歴から同じ注文を選び直してください。',
        ' · If more fills arrive, remove the registered ID and select the same order from history again.')));
  }
  box.append(load,status);
  return box;
}
