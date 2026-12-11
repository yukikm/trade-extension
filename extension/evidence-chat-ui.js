import { tr, currentLanguage } from './i18n.js';
import { chatAnswer, chatPreview, chatSnapshot } from './evidence-chat.js';

const names = {
  plan_delta:['計画との差','Plan difference'],
  history_net:['履歴の純損益','Historical net P&L'],
  sample_count:['公開の比較件数','Public comparison count'],
};
const missing = {
  plan_delta:['計画と実績を照合できません。','The plan and actual result could not be matched.'],
  history_net:['照合済みの取引履歴が不足しています。','Verified trading history is missing.'],
  sample_count:['比較できる公開標本がありません。','No public comparison sample is available.'],
};
function el(tag,text='') {
  const node=document.createElement(tag);
  node.textContent=text;
  return node;
}
function button(label,fn) {
  const node=el('button',label);
  node.type='button';
  node.onclick=e=>{ if(e.isTrusted) fn(); };
  return node;
}
const utc = time => new Date(time).toISOString();

export function mountEvidenceChat(container,{read,open,preview,setEligible=()=>{}}) {
  const box=el('details'), scope=el('p'), log=el('div'), field=el('input'), status=el('p'), outgoing=el('div');
  box.className='ai-comparison evidence-chat';
  status.setAttribute('role','status');
  log.setAttribute('role','log');
  field.maxLength=240;
  field.autocomplete='off';
  field.spellcheck=false;
  field.placeholder=tr('計画との差は？　何件？','How far from plan? How many cases?');
  const label=el('label',tr('この画面の集計に質問','Ask about this comparison'));
  label.append(field);
  let snapshot=null, previous=[], cancelRequest=null, disposed=false;
  const unavailable=tr('時点・市場を確認できません。比較を選び直してください。','Choose a comparison with a verified market and time.');
  function cancel() {
    const close=cancelRequest;
    cancelRequest=null;
    outgoing.replaceChildren();
    if (typeof close==='function') close();
  }
  function allowPreview(ready) {
    review.hidden=!ready;
    setEligible(ready);
  }
  function clear() {
    cancel();
    previous=[];
    field.value='';
    log.replaceChildren();
    status.textContent='';
    allowPreview(false);
  }
  function sync() {
    if (disposed) return false;
    let current;
    try { current=chatSnapshot(read()); } catch { current=null; }
    if (!current || snapshot?.fingerprint!==current.fingerprint) {
      clear();
      snapshot=current;
      scope.textContent=current ? current.market+' · '+utc(current.asOf)+' · '+(current.from!=null
        ? utc(current.from)+' – '+utc(current.to) : tr('画面で選択した範囲','Selection on screen')) : unavailable;
      field.disabled=ask.disabled=!current;
      return false;
    }
    return true;
  }
  function askLocal() {
    if (!sync()) return;
    cancel();
    const answer=chatAnswer(snapshot,field.value,previous);
    field.value='';
    allowPreview(false);
    if (answer.error) {
      previous=[];
      status.textContent=answer.error==='blocked'
        ? tr('機密情報、別口座、指示や操作を含む質問は受け付けません。','Questions containing secrets, other accounts, instructions or actions are blocked.')
        : tr('この質問の対象や条件を照合できません。選択中の計画差、決済の純損益、公開の比較件数について質問してください。',
          'The requested scope or conditions could not be verified. Ask about the selected plan difference, settled net P&L or public sample count.');
      return;
    }
    previous=answer.keys;
    const reply=el('div');
    for (const {key,value} of answer.rows) {
      const row=el('p',tr(...names[key])+' · ');
      if (value==null || (key==='sample_count' && value==='0')) row.append(tr(...missing[key]));
      else {
        const evidence=button(value+(key==='sample_count'?tr('件',' cases'):' USD')+' · '+tr('根拠を見る','See evidence'),()=>{
          if (sync()) open(key);
        });
        row.append(evidence);
      }
      reply.append(row);
    }
    log.append(reply);
    while(log.childElementCount>8) log.firstElementChild.remove();
    const ready=chatPreview(snapshot,currentLanguage());
    allowPreview(!!ready && typeof preview==='function');
    status.textContent=tr('端末内で回答しました。','Answered on this device.')+
      (review.hidden?tr(' AI比較には接続と3項目の照合が必要です。',' AI comparison needs a connection and all three verified fields.'):'');
  }
  function showPreview() {
    if (!sync() || !previous.length || typeof preview!=='function') return;
    cancel();
    const input=chatPreview(snapshot,currentLanguage());
    if (!input) return;
    const fingerprint=snapshot.fingerprint;
    const confirm=button(tr('AIの送信確認へ','Review AI consent'),()=>{
      if (!sync() || snapshot.fingerprint!==fingerprint || !outgoing.contains(confirm)) return;
      confirm.disabled=true;
      try {
        const stop=preview();
        if (typeof stop==='function') cancelRequest=stop;
        status.textContent=tr('AI設定で接続・利用枠・送信項目を確認してください。','Check connection, allowance and fields in AI settings.');
      } catch {
        status.textContent=tr('AI未接続です。端末内の回答は引き続き利用できます。','AI is offline. On-device answers remain available.');
      }
    });
    outgoing.append(el('p',tr('質問文、数値、口座は送りません。送信候補は次の分類だけです。',
      'Your words, amounts and account stay on this device. Only these classifications may be sent.')),
      el('pre',JSON.stringify(input,null,2)),confirm,
      button(tr('取消','Cancel'),()=>{cancel();status.textContent=tr('取り消しました。','Cancelled.');}),
      button(tr('確認し直す','Retry preview'),showPreview));
  }
  const ask=button(tr('端末内で質問','Ask on device'),askLocal);
  const review=button(tr('AI比較の送信内容を見る','Preview AI comparison'),showPreview);
  const erase=button(tr('この会話を削除','Delete conversation'),clear);
  const actions=el('div');
  actions.className='ai-actions';
  actions.append(ask,review,erase);
  // A user can focus and type before the opening details toggle delivers the new evidence.
  field.onfocus=sync;
  field.oninput=()=>{cancel();allowPreview(false);};
  field.onkeydown=event=>{
    if(event.isTrusted && event.key==='Enter' && !event.isComposing) {event.preventDefault();askLocal();}
  };
  box.append(el('summary',tr('選択中の根拠に質問','Ask about selected evidence')),scope,
    el('small',tr('質問文は保存しません。直近8件の回答はこの画面だけに残り、閉じると消えます。',
      'Questions are not saved. Up to eight replies stay in this panel until closed.')),
    log,label,actions,status,outgoing);
  container.append(box);
  const lifetime=new AbortController(), options={signal:lifetime.signal};
  function reset() { clear(); snapshot=null; scope.textContent=''; }
  for (const name of ['pagehide','hashchange','storage','perp-account-erasing','perp-plans-changed'])
    window.addEventListener(name,reset,options);
  const changed=event=>{
    if (!box.contains(event.target) && !event.target.closest?.('#assistance-settings')) sync();
  };
  document.addEventListener('change',changed,options);
  document.addEventListener('input',changed,options);
  box.ontoggle=()=>{ if (box.open) sync(); else reset(); };
  const timer=setInterval(()=>{
    if (!box.isConnected) return dispose();
    if (box.open) sync();
  },400);
  function dispose() {
    if (disposed) return;
    disposed=true;
    clearInterval(timer);
    lifetime.abort();
    reset();
    box.remove();
  }
  sync();
  return dispose;
}
