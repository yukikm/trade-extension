import { receiptTerms } from './order-intent.js';
import { decimal } from './decimal.js';
import { phoenixOrderHistory } from './phoenix-order-history.js';
import { currentPhoenixProof } from './phoenix-plan-link.js';
import { validReference } from './verified-references.js';
import { storePhoenixOrder } from './storage.js';
import { button, el } from './review-elements.js';
import { tr } from './i18n.js';

// A maker fill may arrive after the initial placement. Every old execution
// must still be present with the same identity, economics and timestamp.
export function advancesPhoenixOrder(previous, next) {
  if (!next?.packet || next.state==='unknown') return false;
  if (!previous?.packet) return true;
  if (!['packet','unit','submitted','createdAt','orderType'].every(key =>
        previous[key] == null || previous[key] === next[key])) return false;
  if (!['accepted','partial'].includes(previous.state)) {
    if (!['state','filled','cancelled','remaining'].every(key => next[key] === previous[key])) return false;
  } else if (next.state==='rejected' || decimal(next.filled)<decimal(previous.filled) ||
      decimal(next.cancelled)<decimal(previous.cancelled) || decimal(next.remaining)>decimal(previous.remaining)) return false;
  const fills=new Map(next.fills.map(fill=>[fill.id,fill]));
  return previous.fills.every(fill=>{
    const fresh=fills.get(fill.id);
    return fresh && ['time','quantity','price','fee'].every(key=>fill[key]===fresh[key]) &&
      (fill.subMs == null || fresh.subMs===fill.subMs) &&
      (!fill.signature || fresh.signature===fill.signature);
  });
}

export function phoenixOrderControl(plan,plans,refresh) {
  const box=el('div');
  if (plan.venue!=='phoenix' || !receiptTerms(plan)) return box;
  if (plan.capture && !plan.entryReference) box.append(el('p',tr('この確定画面から計画IDと注文応答の対応を確認できません。Phoenixの公開履歴にあるIDを登録すると照会できます。',
    'The confirmation screen does not identify which response belongs to this plan. Register an ID from Phoenix public history to verify the order.')));
  if (!validReference(plan,plan.entryReference)) return box;
  const own=p=>p.venue==='phoenix' && p.account===plan.account && p.subaccount===plan.subaccount && p.symbol===plan.symbol;
  if (plans.some(p=>p.id!==plan.id && own(p) && p.entryReference===plan.entryReference)) {
    box.append(el('p',tr('同じ識別子を複数の計画が参照しています。照合を保留します。','Multiple plans refer to this ID. Order verification is pending.')));
    return box;
  }
  const result=plan.phoenixOrder;
  if (!['market','limit'].includes(receiptTerms(plan).orderType)) box.append(el('p',tr('操作時の成行・指値が未収録のため、注文の照合を保留します。',
    'Order verification is on hold because the order type was not recorded at the time of the action.')));
  else if (result?.packet && !currentPhoenixProof(plan,result)) box.append(el('p',tr('注文の種類と約定順を再照会してください。',
    'Recheck the order type and execution sequence.')));
  else if (result?.reference===plan.entryReference) {
    const labels={unknown:['未確認','Unconfirmed'],accepted:['受付済み','Accepted'],partial:['部分成立','Partially filled'],
      filled:['全量成立','Filled'],cancelled:['未約定取消','Cancelled without fills'],partialCancel:['部分成立後の取消','Cancelled after partial fill'],
      rejected:['拒否','Rejected']};
    if (result.source==='ticket-notice') box.append(el('p',tr(
      '注文画面の通知からIDを取得し、注文履歴と照合しました。注文操作 ',
      'Order ID from the ticket notification, checked against order history. Ticket action ')+new Date(result.activatedAt).toISOString()));
    box.append(el('p',tr(...labels[result.state])+' · '+tr('照会時点 ','Checked at ')+new Date(result.checkedAt).toISOString()+' · Phoenix orders_v2 / trades_v2'));
    if (result.packet) {
      box.append(el('p',result.packet+' · '+tr('予定 ','Ordered ')+result.submitted+' · '+tr('成立 ','Filled ')+result.filled+' · '+
        tr('取消 ','Cancelled ')+result.cancelled+' · '+tr('残量 ','Remaining ')+result.remaining+' '+result.unit));
      if (result.fills.length) {
        const list=el('details');
        list.append(el('summary',tr('約定座標','Fill coordinates')+' ('+result.fills.length+')'));
        for (const f of result.fills) list.append(el('p',f.id+' · '+f.quantity+' '+result.unit+' @ '+f.price+' USDC'+(f.signature?' · '+f.signature:'')));
        box.append(list);
      }
    }
  } else box.append(el('p',tr('登録IDの注文状態・成立量・残量は未確認です。','Order status, filled and remaining quantities are unverified.')));
  const message=el('p');
  message.setAttribute('role','status');
  const load=button(tr('Phoenixで登録IDの注文と約定を照会','Check registered order and fills with Phoenix'),async()=>{
    if (load.disabled || !box.isConnected) return;
    load.disabled=true;
    message.textContent=tr('注文・約定履歴を照会中…','Checking order and fill history…');
    try {
      const report=await phoenixOrderHistory(plan);
      if (!box.isConnected) return;
      if (Date.now() < result?.checkedAt || !advancesPhoenixOrder(result,report)) {
        message.textContent=tr('最新の注文と約定を照合できません。保存内容は変更していません。',
          'Could not verify the latest order and fills. Saved data is unchanged.');
        return;
      }
      if (result?.source==='ticket-notice') {
        report.source=result.source;
        report.activatedAt=result.activatedAt;
      }
      await storePhoenixOrder(plan,report,()=>box.isConnected);
      await refresh();
    } catch(error) { if(box.isConnected) message.textContent=error.message; }
    finally { load.disabled=false; }
  });
  box.append(load,message);
  return box;
}
