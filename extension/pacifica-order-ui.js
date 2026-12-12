import { pacificaOrderStatus } from './account.js';
import { decimal } from './decimal.js';
import { storedHistory } from './review-history.js';
import { replaceEntryReference } from './storage.js';
import { validReference } from './verified-references.js';
import { tr } from './i18n.js';
import { button, el } from './review-elements.js';

const stamp = ms => Number.isSafeInteger(ms) && ms > 0 && ms <= 8.64e15 ? new Date(ms).toISOString() : '—';

// A later API read can still come from a lagging replica. Preserve the saved
// registration on conflicts, including incompatible data at the same revision.
export function advancesPacificaOrder(previous, next) {
  if (!next || next.state === 'unknown' || previous?.association !== 'registered' ||
      !['orderId','association','createdAt','unit','initial','limitPrice'].every(key => next[key] === previous[key]) ||
      !Number.isSafeInteger(previous.updatedAt) || !Number.isSafeInteger(next.updatedAt) ||
      next.updatedAt < previous.updatedAt) return false;
  const same = ['state','filled','cancelled','remaining'].every(key => next[key] === previous[key]);
  if (same) return true;
  return next.updatedAt > previous.updatedAt && ['accepted','partial'].includes(previous.state) &&
    ['partial','partialCancel','cancelled','filled'].includes(next.state) &&
    decimal(next.filled) >= decimal(previous.filled) && decimal(next.cancelled) >= decimal(previous.cancelled) &&
    decimal(next.remaining) <= decimal(previous.remaining);
}

function report(plan, result, checkedAt) {
  const names = {accepted:tr('受付済み','Accepted'),rejected:tr('拒否','Rejected'),cancelled:tr('未約定取消','Cancelled without fills'),
    partialCancel:tr('部分成立後の取消','Cancelled after partial fill'),filled:tr('全量成立','Filled'),partial:tr('部分成立','Partially filled')};
  const journal = result.journal === 'checked' ? tr('対象期間の直接取込と数量一致','Quantity agrees with the direct import covering this period') :
    result.journal === 'partial' ? tr('取得済みの一部約定を照合','Available fills checked, coverage is partial') :
    tr('対象期間の直接取込は未確認','Direct fill coverage is unverified');
  const automated = result.source === 'ticket-notice';
  return [
    automated ? tr('注文画面の通知からIDを取得し、注文履歴と照合しました。','Order ID from the ticket notification, checked against order history.') :
      tr('手動登録IDの取引所記録。計画との自動照合は未確認。','Exchange record for a manually registered ID. Its link to this plan is unverified.'),
    'ID '+result.orderId, names[result.state] ?? tr('未確認','Unconfirmed'),
    tr('注文 ','Ordered ')+result.initial, tr('成立 ','Filled ')+result.filled,
    tr('取消 ','Cancelled ')+result.cancelled,tr('残量 ','Remaining ')+result.remaining+' '+result.unit,
    tr('計画操作 ','Plan action ')+stamp(plan.time),
    ...(automated ? [tr('注文操作 ','Ticket action ')+stamp(result.activatedAt)] : []),
    tr('取引所で作成 ','Created at exchange ')+stamp(result.createdAt),
    tr('取引所で更新 ','Updated at exchange ')+stamp(result.updatedAt),
    tr('ID登録 ','ID registered ')+stamp(result.registeredAt ?? plan.entryReferenceRegisteredAt),
    tr('照会時点 ','Checked at ')+stamp(checkedAt), journal, 'Pacifica orders/history',
  ].join(' · ');
}

export function pacificaOrderControl(plan, plans, refresh) {
  const box = el('div');
  if (plan.venue !== 'pacifica' || !validReference(plan,plan.entryReference) || (plan.subaccount ?? 0) !== 0) return box;
  const repeats = plans.filter(p => p.venue === plan.venue && p.account === plan.account &&
    (p.subaccount ?? 0) === 0 && p.entryReference === plan.entryReference);
  if (repeats.length !== 1) {
    box.append(el('p',tr('同じ注文IDを複数の計画に登録しているため、照合を保留します。',
      'Multiple plans refer to this order ID. Order verification is pending.')));
    return box;
  }
  const saved = plan.entryReferenceEvidence;
  const status = el('p');
  status.setAttribute('role','status');
  if (saved?.orderId === plan.entryReference && saved.state !== 'unknown')
    box.append(el('p',report(plan,saved,saved.checkedAt ?? plan.entryReferenceRegisteredAt)));
  else status.textContent = tr('登録IDの注文状態・成立量・残量は未確認です。','Order status, filled and remaining quantities are unverified.');
  const label = saved ? tr('Pacificaに再照会して注文状態を更新','Update saved order status with Pacifica') :
    tr('登録IDの注文状態をPacificaに照会','Check registered order ID with Pacifica');
  const load = button(label,async () => {
    if (load.disabled || !box.isConnected) return;
    load.disabled = true;
    status.textContent = tr('注文口座の履歴を取得中…','Loading account order history…');
    try {
      const result = await pacificaOrderStatus(plan,fetch,AbortSignal.timeout(20000),storedHistory);
      if (!box.isConnected) return;
      const reasons = {
        orderType: tr('保存した注文種別と取引所の成行・指値が異なります。','The exchange order type differs from the captured market or limit order.'),
        missingType: tr('保存時の成行・指値を確認できません。','The saved plan has no verified order type.'),
        registration: tr('注文作成とID登録の順序が一致しません。','Order creation and ID registration are out of sequence.'),
        fillDetails: tr('取込済みの約定の市場・方向・時刻・数量または価格が注文履歴と矛盾します。','An imported fill conflicts with the order market, side, time, quantity or limit price.'),
        fillAmount: tr('Pacificaの注文成立量と直接取り込んだ約定数量が矛盾します。','The order fill total conflicts with directly imported executions.'),
      };
      if (result.state === 'unknown') {
        status.textContent = tr('登録IDの最新の注文状態は未確認です。','Latest order status for the registered ID is unverified. ') + (reasons[result.reason] ?? '');
        return;
      }
      // A typed reference was never verified against a selected order. Keep
      // this legacy lookup read-only instead of silently changing its linkage.
      if (!saved) {
        status.textContent = report(plan,result,Date.now());
        return;
      }
      result.checkedAt = Date.now();
      result.registeredAt = saved.registeredAt ?? plan.entryReferenceRegisteredAt;
      if (result.checkedAt < plan.entryReferenceRegisteredAt || !advancesPacificaOrder(saved,result)) {
        status.textContent = tr('以前の注文記録と矛盾するため更新できません。保存済みの結果を維持しました。',
          'The response conflicts with the saved order. The saved result was retained.');
        return;
      }
      if (saved.source === 'ticket-notice') {
        result.source = saved.source;
        result.activatedAt = saved.activatedAt;
      }
      await replaceEntryReference(plan,plan.entryReference,()=>box.isConnected,result);
      await refresh();
    } catch (error) {
      if (box.isConnected) status.textContent = tr('最新の注文状態は未確認です。','Latest order status unverified. ')+error.message;
    } finally { load.disabled = false; }
  });
  box.append(load,status);
  return box;
}
