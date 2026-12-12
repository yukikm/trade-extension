import { receiptTerms } from './order-intent.js';
import { phoenixOrderHistory } from './phoenix-order-history.js';
import { currentPhoenixProof } from './phoenix-plan-link.js';
import { validReference } from './verified-references.js';
import { storePhoenixOrder } from './storage.js';
import { button, el } from './review-elements.js';
import { tr } from './i18n.js';

export function phoenixOrderControl(plan,plans,refresh) {
  const box=el('div');
  if (plan.venue!=='phoenix' || !receiptTerms(plan)) return box;
  if (plan.capture) box.append(el('p',tr('この確定画面から計画IDと注文応答の対応を確認できません。Phoenixの公開履歴にあるIDを登録すると照会できます。',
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
    box.append(el('p',tr(...labels[result.state])+' · '+new Date(result.checkedAt).toISOString()+' · Phoenix orders_v2 / trades_v2'));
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
  }
  const message=el('p');
  message.setAttribute('role','status');
  const load=button(tr('Phoenixで登録IDの注文と約定を照会','Check registered order and fills with Phoenix'),async()=>{
    load.disabled=true;
    message.textContent=tr('注文・約定履歴を照会中…','Checking order and fill history…');
    try {
      let report;
      try { report=await phoenixOrderHistory(plan); }
      catch { report={state:'unknown',fills:[]}; }
      await storePhoenixOrder(plan,report,()=>box.isConnected);
      await refresh();
    } catch(error) { if(box.isConnected) message.textContent=error.message; }
    finally { load.disabled=false; }
  });
  box.append(load,message);
  return box;
}
