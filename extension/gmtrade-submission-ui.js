import { gmPlan, gmRpc, gmSignature, gmSubmission } from './gmtrade-submission.js';
import { replaceGmSubmission } from './storage.js';
import { tr } from './i18n.js';

const element=(tag,text)=>{const e=document.createElement(tag);e.textContent=text;return e;};
const labels={
  accepted:['受付済み','Accepted'],rejected:['拒否','Rejected'],unconfirmed:['未確認','Unconfirmed'],
  partial:['部分成立','Partially filled'],partialCanceled:['部分成立後の取消','Partially filled, remainder canceled'],
  filled:['全量成立','Fully filled'],canceled:['未約定取消','Canceled without fills'],
};
export function gmSubmissionControl(box,plan,state,refresh,conflict) {
  if(!gmPlan(plan) || plan.entryReference || (state && !plan.gmSubmission)) return;
  const receipt=plan.gmSubmission;
  const expectedKind = {market:3,limit:6}[plan.capture.orderType];
  const verified = !conflict && receipt && expectedKind && expectedKind===receipt.kind &&
    Array.isArray(receipt.fills) && receipt.fills.every(f=>f.economics?.feeOracle && f.economics?.fees);
  const panel=element('details',''), summary=element('summary',
    tr('GMTrade の送信結果','GMTrade submission result')+' · '+tr(...labels[verified ? receipt.status : 'unconfirmed']));
  const form=element('form',''), label=element('label',tr('送信取引の公開IDまたはリンク','Public submission transaction ID or link'));
  const input=element('input','');input.required=true;input.maxLength=155;input.readOnly=!!receipt;input.value=receipt?.submit??'';
  input.autocomplete='off';input.spellcheck=false;label.append(input);form.append(label);
  const submit=element('button',receipt?tr('確定履歴を更新','Refresh finalized history'):tr('送信結果から注文を照合','Verify order from submission'));
  submit.type='submit';form.append(submit);
  const status=element('p','');status.setAttribute('role','status');
  panel.append(summary,element('p',tr('この計画で本人が送信した結果を選んでください。許可したSolana RPCで送信元とUSDC-USDCプールを照合し、注文アドレスを読み取ります。',
    'Select the result of the transaction you submitted for this plan. The permitted Solana RPC verifies the signer and USDC-USDC pool and reads the order address.')),form,status);
  if(receipt) {
    const unknown=tr('取得不能','Unavailable');
    panel.append(element('p',tr('注文アドレス ','Order address ')+receipt.order),
      element('p',tr('予定 / 成立 / 残量（USD）','Requested / filled / remaining (USD)')+' · '+
        (verified ? [receipt.requested,receipt.filled,receipt.remaining] : [null,null,null]).map(v=>v??unknown).join(' / ')));
    if(conflict) panel.append(element('p',tr('該当し得る計画が複数あるため照合を保留しています。','Multiple plans could match. Linking is withheld.')));
    else if(!verified) panel.append(element('p',tr('保存当時の注文種別または約定の経済値を確認できません。','The saved order type or fill economics could not be verified.')));
    if(verified && receipt.incomplete) panel.append(element('p',tr('受付を確認しました。確定した全履歴を取得できません。','Submission accepted. The complete finalized order history is unavailable.')));
    const unlink=element('button',tr('送信結果の照合を解除','Remove submission link'));unlink.type='button';
    unlink.onclick=async()=>{try {await replaceGmSubmission(plan,null,()=>box.isConnected);await refresh();}catch(e){status.textContent=e.message;}};
    panel.append(unlink);
  }
  form.onsubmit=async event=>{
    event.preventDefault();const sig=gmSignature(input.value.trim());
    if(!sig){status.textContent=tr('メインネットの送信取引IDを確認してください。','Check the mainnet submission transaction ID.');return;}
    submit.disabled=true;
    try {
      if(globalThis.chrome?.permissions && !await chrome.permissions.request({origins:[gmRpc+'/*']}))
        throw Error(tr('Solana RPCの読み取り許可が必要です。','Solana RPC read permission is required.'));
      const result=await gmSubmission(plan,sig);
      await replaceGmSubmission(plan,result,()=>box.isConnected && gmSignature(input.value.trim())===sig);
      await refresh();
    } catch(e) {status.textContent=e.message;}
    finally {submit.disabled=false;}
  };
  box.append(panel);
}
