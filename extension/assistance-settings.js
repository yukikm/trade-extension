// Feature permissions and each one-time confirmation are independent of the
// existing comparison explanations. Values and journal identity remain local.
import { sizeEvidence } from './size-candidates.js';
import { renderNewsTimeline } from './news-timeline-ui.js';
import { sizeResult } from './size-view.js';
import { watchPauseSources } from './pause-dashboard.js';
import { directionView } from './direction-view.js';
import { currentLanguage, tr } from './i18n.js';
import { assistanceSlots, assistanceFeatures, assistanceFieldScope, assistanceInput, assistancePermission, assistanceSpec, validAssistance } from './assistance-contract.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { errorText } from './explanation-ui.js';
import { localHistoryChanges } from './review-history.js';

const names = {direction:['方向','Direction'],size:['サイズ','Size'],behavior:['行動','Behavior'],
  news:['ニュース','News'],chat:['対話','Conversation'],pause:['休止','Pause']};
const slots = {
  size_choices:['選択可能な候補','Eligible candidates'],size_limit:['上限の要因','Binding constraint'],
  upper_buffer:['上限時の損切り後の残枠の区分','Budget buffer after a stop at the upper size'],
  fee_input:['片道手数料率','One-way fee rate'],small_loss:['小さい候補の想定損失','Estimated loss at the smaller size'],
  long_net:['ロング純損益','Long net P&L'],short_net:['ショート純損益','Short net P&L'],holdout_count:['独立評価件数','Holdout count'],
  budget_remaining:['予算残額','Budget remaining'],candidate_net:['候補の純損益','Candidate net P&L'],candidate_loss:['候補の損失','Candidate loss'],
  waiting_delta:['待機時間差','Waiting time difference'],size_delta:['数量差','Size difference'],closed_count:['決済件数','Closed count'],
  publication_lead:['変化足の開始時刻 − 最初の確認版の利用可能時刻（ミリ秒）','Move candle start minus earliest version availability (ms)'],price_change:['価格変化','Price change'],counterexamples:['反例件数','Counterexamples'],
  plan_delta:['計画との差','Plan difference'],history_net:['履歴の純損益','Historical net P&L'],sample_count:['公開の比較件数','Public comparison count'],
  daily_remaining:['当日残額','Daily balance remaining'],waiting_remaining:['残り待機時間','Remaining wait'],eligible_count:['対象件数','Eligible count'],
};
const scopes = {public:['公開指標','Public indicators'],personal:['個人履歴','Personal history'],mixed:['公開指標と個人履歴','Public indicators and personal history']};
const wording = {
  size_small:['小さい候補で下振れを抑える','Limit downside with the smaller candidate'],
  size_large:['上限候補と小さい候補の損失差','Compare the maximum and smaller candidate losses'],
  size_wait:['見送り · 損失枠を残す','Skip and preserve the loss budget'],
  size_pending:['保留 · 板と清算条件を再確認','Pending · Recheck depth and liquidation assumptions'],
  direction_long_evidence:['ロング優位の根拠','Evidence for the long advantage'],
  direction_short_evidence:['ショート優位の根拠','Evidence for the short advantage'],
  direction_wait_evidence:['両方を見送る根拠','Evidence for skipping both'],
  direction_uncertain_evidence:['差を判断できない理由','Why the difference is uncertain'],
  direction_long_counterpoint:['ロング優位への反対材料','Counterevidence to the long advantage'],
  direction_short_counterpoint:['ショート優位への反対材料','Counterevidence to the short advantage'],
  direction_wait_counterpoint:['見送り判断の限界','Limits of the case for skipping both'],
  direction_uncertain_counterpoint:['結論を保留する条件','Reasons to withhold a conclusion'],
  compare_sides:['両方向の結果を比較','Compare both directions'],consider_waiting:['見送り条件を確認','Review conditions for waiting'],
  compare_candidate:['候補サイズを比較','Compare candidate size'],compare_behavior:['行動の違いを比較','Compare behavior'],
  ask_user:['自分の判断を振り返る','Review your own decision'],compare_timing:['時点を比較','Compare timing'],
  consider_counterexamples:['反例を確認','Review counterexamples'],compare_plan:['計画と比較','Compare the plan'],
  compare_history:['履歴と比較','Compare history'],review_rule:['設定した休止条件を確認','Review your pause rule'],
  conditional_sample:['対象局面に限った比較です。','Comparison covers the selected cases.'],
  user_budget:['利用者が設定した予算が基準です。','Uses the budget you set.'],
  motivation_unknown:['行動の理由は利用者にのみ確認できます。','Only you can confirm the reason for an action.'],
  association_only:['時間的な関係を示します。原因は確定できません。','Timing alone cannot establish causation.'],
  selected_evidence_only:['選択した根拠が対象です。','Covers the selected evidence.'],
  user_rule_only:['利用者の休止ルールが基準です。','Uses your own pause rule.'],
};
const sessionKey = 'perp-atlas/explanation-session';
const sampleNumbers = {direction:[12,-8,100],size:[100,8,-4],behavior:[5,-2,12],news:[5,-2,3],chat:[-2,8,12],pause:[20,0,4]};
function el(tag,text) {
  const node=document.createElement(tag);
  if (text != null) node.textContent=text;
  return node;
}
function button(text,click) {
  const node=el('button',text);
  node.type='button'; node.addEventListener('click',click);
  return node;
}
const wrap = (label,control) => { const node=el('label',label); node.append(control); return node; };
function sample(feature) {
  return {values:Object.fromEntries(assistanceFeatures[feature].slots.map((key,i)=>[key,String(sampleNumbers[feature][i])]))};
}

// The consumer reads a fresh snapshot at every authorization boundary.
// Local values, source revisions and owner identity never enter the model payload.
export function initAssistanceSettings({readEvidence = () => null,
  api = location.protocol === 'chrome-extension:' ? globalThis.chrome : null} = {}) {
  const live = () => !!api?.runtime?.id && mode.value === 'live' && !document.documentElement.hasAttribute('data-replay-only');
  const panel=document.getElementById('assistance-settings'), mode=document.getElementById('mode');
  const select=el('select'), enabled=el('input'), status=el('p'), state=el('div'), details=el('div');
  enabled.type='checkbox'; enabled.autocomplete='off';
  for (const [feature,label] of Object.entries(names)) select.add(new Option(tr(...label),feature));
  const cancel=button(tr('閉じる・同意を撤回','Close and withdraw consent'),()=>stop());
  const review=button(tr('送信内容を確認','Review request'),event=>{if(event.isTrusted) preview(false);});
  const example=button(tr('送信せずに例を見る','Preview an offline example'),()=>preview(true));
  const connectionTest=button(tr('公開の合成例で接続を試す','Test connection with a public example'),event=>{
    if (event.isTrusted && live() && assistanceFeatures[select.value].scope==='public') preview(false,true);
  });
  const quotaNotice=el('p',tr(
    '「送信内容を確認」や公開例の接続テストを押すと、この接続の認証トークンを '+explanationOrigin+' に送り、本日の残り利用回数を照会します。分類データは、送信項目を確認し「同意して送信」を押した後に送ります。',
    'Selecting “Review request” or testing the connection with a public example sends your connection token to '+explanationOrigin+' to check today’s remaining allowance. Classifications are sent only after you select what to share and choose “Confirm and send”.'));
  quotaNotice.id='assistance-quota-notice';
  for (const control of [review,connectionTest]) control.setAttribute('aria-describedby',quotaNotice.id);
  const pairing=button(tr('接続設定を開く','Open connection settings'),()=>{
    const settings=document.getElementById('ai-settings'); settings.open=true; settings.querySelector('summary')?.focus();
  });
  const enableLabel=wrap('',enabled), enableText=el('span');
  enableLabel.append(enableText); enableLabel.className='ai-consent';
  const actions=el('div'); actions.className='ai-actions'; actions.append(example,review,connectionTest,pairing);
  state.className='ai-body'; state.setAttribute('aria-live','polite'); status.setAttribute('role','status');
  panel.append(el('summary',tr('追加AI機能の設定','Additional AI feature settings')),
    wrap(tr('機能','Feature'),select),enableLabel,details,quotaNotice,actions,status,state,cancel);
  let pauseSources;
  let request=null, channel=null, timer, watch, expiresAt=0, generation=0, enabledHere=false;
  function stop(message='') {
    generation++;
    if (request?.pause) {
      try { request.pause.port.postMessage({op:'cancel',id:request.pause.id}); } catch { /* Ticket closed. */ }
    }
    const old=channel; channel=null; old?.disconnect();
    clearTimeout(timer); clearInterval(watch); request=null; state.replaceChildren(); state.hidden=cancel.hidden=true;
    status.textContent=message;
  }
  function invalidate() {
    if (request) stop(tr('条件が変わりました。内容を確認し直してください。','Conditions changed. Review the request again.'));
  }
  function read(feature,offline) {
    try {
      const source=offline ? sample(feature) : feature==='pause' ? pauseSources?.read() : readEvidence(feature);
      if (!source) return null;
      const {scope}=assistanceFeatures[feature];
      const input=assistanceInput(feature,source.values,currentLanguage());
      if (!input) return null;
      if (feature==='chat' && !offline && typeof source.openEvidence!=='function') return null;
      if (feature==='news' && !offline) {
        const relation=source.report?.articles?.[0]?.relation;
        const lead=Number(source.values.publication_lead);
        if (source.report?.reasons?.length || !(relation==='before' && lead>0 || relation==='after' && lead<0)) return null;
      }
      if (feature==='direction' && source.comparison &&
          (source.comparison.verdict!==source.values.verdict || source.comparison.reason!==source.values.reason)) return null;
      if (feature==='size' && input.facts.length===6) {
        const verified=sizeEvidence(source.report,source.values.fee_input);
        if (!verified || Object.keys(verified).some(k=>verified[k]!==source.values[k])) return null;
      }
      const values=assistanceSlots(input).map(k=>String(source.values[k]));
      let owner;
      if (!offline && scope!=='public') {
        const o=source.owner;
        if (!o?.account || !o.venue || !o.revision) return null;
        owner={venue:o.venue,account:o.account,revision:o.revision};
      }
      const fingerprint=JSON.stringify([feature,input.locale,input.facts,values,source.revision ?? null,owner,source.comparison]);
      return {input,values,owner,fingerprint,openEvidence:feature==='chat' ? source.openEvidence : null,
        comparison:source.comparison,pause:feature==='pause' ? source.pause : null,newsReport:feature==='news' ? source.report : null,behavior:source.behavior,sizeReport:feature==='size' ? source.report : null};
    } catch { return null; }
  }
  function valid(r) {
    return request===r && panel.isConnected && panel.open && !panel.hidden &&
      select.value===r.feature && (r.offline || live() && enabledHere && Date.now()<Math.min(r.dayEnd,expiresAt)) &&
      read(r.feature,r.offline || r.connectionTest)?.fingerprint===r.fingerprint;
  }
  function showResult(r,data,offline) {
    if (!valid(r) || !validAssistance(r.input,data)) return stop(errorText('invalid_explanation'));
    if (r.pause) {
      try {
        r.pause.port.postMessage({op:'result',id:r.pause.id,focus:data.focus,expiresAt:Math.min(r.dayEnd,expiresAt,r.pause.until,Date.now()+5000)});
      } catch { return stop(errorText('offline')); }
    } else {
      const closed=channel; channel=null; closed?.disconnect();
    }
    const list=el('ul');
    for (const id of data.evidence) {
      const i=r.input.facts.indexOf(id), key=assistanceSlots(r.input)[i];
      if (!key) continue;
      const item=el('li',tr(...slots[key])+' · ');
      if (r.openEvidence) {
        const unit=key==='sample_count' ? tr('件',' cases') : ' USD';
        item.append(button(r.values[i]+unit+' · '+tr('根拠を見る','See evidence'),event=>{
          if (!event.isTrusted) return;
          if (!valid(r) || !r.openEvidence(key)) invalidate();
        }));
      } else item.append(r.values[i]);
      list.append(item);
    }
    state.replaceChildren(el('strong',tr(...wording[data.focus])));
    if (r.behavior) {
      const {win,ratio,wait,usualWait}=r.behavior;
      const fact=el('p',tr('観測 · 直前の決済からの間隔（通常との差、ミリ秒） ', 'Observation · Interval vs typical (ms) ')+
        (wait-usualWait)+tr(' · 通常の元本比 ',' · Size vs typical ')+Number(ratio).toFixed(2)+'×');
      const question=el('p',win ?
        tr('仮説 · 利益の後、予定外に増額しましたか？ 事前の計画と照らしてみてください。',
          'Hypothesis · Did you increase size beyond plan after a win? Check against your original plan.') :
        tr('仮説 · 損失の後、取り戻そうと急ぎましたか？ 事前の計画と照らしてみてください。',
          'Hypothesis · Did you rush to recover a loss? Check against your original plan.'));
      if (data.focus==='ask_user') state.append(question,fact);
      else state.append(fact,question);
    }
    if (r.newsReport) {
      const report=el('div');
      renderNewsTimeline(report,r.newsReport);
      const first=r.newsReport.articles[0];
      if (data.focus==='consider_counterexamples') {
        state.append(el('p',tr('反例の内訳は変化後の記事数と代替要因の数です。個別の売買や流動性も確認してください。',
          'The count combines later articles and alternative explanations. Check order flow and liquidity as well.')));
      } else if (first) {
        state.append(el('p',tr('最初に確認できた版と変化の順序を比較します。','Compare the earliest verified version with the move.')));
      }
      state.append(report);
    }
    if (r.sizeReport) state.append(sizeResult(r.sizeReport,data.focus.slice('size_'.length)));
    if (r.comparison) state.append(directionView(r.comparison,data.focus));
    state.append(list,el('p',tr(...wording[data.caveat])));
    status.textContent=offline ? tr('合成例 · 端末内で表示','Synthetic example · shown on device') : r.connectionTest ?
      tr('接続確認済み · 公開の合成例','Connection verified · synthetic public example') : tr('照合済みの端末集計','Verified local comparison');
  }
  function outgoing(r) {
    const box=el('details'); box.open=true;
    const fields=el('ul');
    for (const [i,key] of assistanceSlots(r.input).entries()) {
      const scope=assistanceFieldScope(r.feature,key);
      fields.append(el('li',tr(...scopes[scope])+' · '+tr(...slots[key])+' · '+r.input.facts[i]));
    }
    if (r.sizeReport) {
      for (const [i,key] of ['size_choices','size_limit','upper_buffer'].entries()) {
        const scope=assistanceFieldScope('size',key);
        fields.append(el('li',tr(...scopes[scope])+' · '+tr(...slots[key])+' · '+r.input.facts[i+3]));
      }
    }
    if (r.comparison) fields.append(el('li',tr('端末の方向判定と理由','Local direction verdict and reason')+' · '+r.input.facts[3]));
    box.append(el('summary',tr('モデルへ送信する全項目','All fields sent to the model')),fields,el('pre',JSON.stringify(r.input,null,2)));
    return box;
  }
  function preview(offline,connectionTest=false) {
    stop();
    const feature=select.value, snapshot=read(feature,offline || connectionTest);
    if (!snapshot) { status.textContent=tr('照合できる端末内の集計がありません。','Verified local evidence is unavailable.'); return; }
    if (!offline && (!live() || !enabledHere)) return;
    const dayEnd=(Math.floor(Date.now()/86400000)+1)*86400000;
    const r=request={...snapshot,feature,offline,connectionTest,dayEnd};
    cancel.hidden=state.hidden=false;
    if (offline) {
      const spec=assistanceSpec(r.input);
      showResult(r,{focus:spec.focus[0],evidence:spec.required,caveat:spec.caveat[0],next:spec.next[0]},true);
      state.append(outgoing(r));
      return;
    }
    timer=setTimeout(invalidate,Math.max(0,Math.min(dayEnd,expiresAt)-Date.now()));
    watch=setInterval(()=>{if (!valid(r)) invalidate();},500);
    const id=crypto.randomUUID();
    const port=channel=api.runtime.connect({name:'perp-assistance-v1'});
    const local=el('details');
    local.append(el('summary',tr('比較に使う端末内の数値','Local values used in this comparison')));
    const values=el('ul');
    assistanceSlots(r.input).forEach((key,i)=>values.append(el('li',tr(...slots[key])+' · '+r.values[i])));
    local.append(values);
    if (r.newsReport) {
      const report=el('div'); renderNewsTimeline(report,r.newsReport); local.append(report);
    }
    if (r.sizeReport) local.append(sizeResult(r.sizeReport));
    if (r.comparison) local.append(directionView(r.comparison));
    state.replaceChildren(outgoing(r),local);
    if (r.pause) {
      const p=r.pause;
      state.prepend(el('p',p.venue+' / '+p.symbol+' / '+p.side+' · '+p.account),
        el('p',tr('1は正、0はゼロ、−1は負を示します。取引所の元時刻を照合できない場合は観察のみです。',
          '1 means positive, 0 zero and −1 negative. Missing exchange timestamps allow observation only.')));
    }
    if (connectionTest) state.prepend(el('strong',tr('公開の合成例 · 接続テスト（通常枠を1回使用）','Synthetic public example · connection test (one standard request)')));
    status.textContent=tr('利用枠を照会中…','Checking allowance…');
    let consented, challenge, stage='preview';
    port.onDisconnect.addListener(()=>{if(channel===port)stop(errorText('offline'));});
    port.onMessage.addListener(reply=>{
      if (channel!==port) return;
      if (!valid(r)) return invalidate();
      if (reply.op==='error') return stop(errorText(reply.code));
      if (reply.generation!==id) return stop(errorText('invalid_explanation'));
      if (stage==='preview' && reply.op==='preview') {
        const remaining=reply.remaining?.standard;
        if (!Number.isSafeInteger(remaining) || remaining<=0) return stop(errorText('quota_exceeded'));
        challenge=reply.challenge; stage='consent';
        const title=tr(...names[feature]);
        status.textContent=tr('本日の通常枠の残り '+remaining+'回（UTC）','Standard requests left today (UTC) · '+remaining);
        const controls=el('div'); controls.className='ai-consent';
        const checks={};
        for (const scope of ['public','personal']) {
          if (r.input.scope!==scope && r.input.scope!=='mixed') continue;
          const check=el('input'); check.type='checkbox'; check.autocomplete='off';
          const label=wrap('',check);
          label.append(tr('今回「'+title+'」に'+tr(...scopes[scope])+'の分類を送る',
            'Share '+tr(...scopes[scope])+' classifications once for '+title));
          controls.append(label);
          checks[scope]=check;
        }
        consented=()=>Object.values(checks).every(check=>check.checked);
        const submit=button(tr('同意して送信','Confirm and send'),event=>{
          if (!event.isTrusted || stage!=='consent' || !consented()) return;
          if (!valid(r)) return invalidate();
          stage='confirm'; submit.disabled=true;
          port.postMessage({op:'confirm',challenge,generation:id,feature,
            public:checks.public?.checked===true,personal:checks.personal?.checked===true});
        });
        submit.disabled=true;
        for (const check of Object.values(checks)) check.onchange=()=>{
          if (stage!=='consent') return invalidate();
          submit.disabled=!consented();
        };
        controls.append(submit); state.append(controls);
      } else if (stage==='confirm' && reply.op==='verify' && reply.challenge===challenge && consented()) {
        stage='result'; port.postMessage({op:'verified',challenge,generation:id});
      } else if (stage==='result' && reply.op==='result' && consented()) {
        stage='settled';
        showResult(r,reply.explanation,false);
      }
      else stop(errorText('invalid_explanation'));
    });
    port.postMessage({op:'preview',generation:id,mode:'live',input:r.input,...(r.owner && {owner:r.owner})});
  }
  function closePause() { pauseSources?.close(); pauseSources=null; }
  async function refresh() {
    stop(); closePause(); enabledHere=false;
    const version=generation, feature=select.value, key=assistancePermission(feature), f=assistanceFeatures[feature];
    enableText.textContent=tr('この端末で「'+tr(...names[feature])+'」を有効にする','Enable '+tr(...names[feature])+' on this device');
    enabled.disabled=true; enabled.checked=false; review.hidden=connectionTest.hidden=pairing.hidden=true;
    quotaNotice.hidden=!live();
    details.replaceChildren(el('p',tr(...scopes[f.scope])+' · '+f.slots.map(k=>tr(...slots[k])).join(' / ')),
      el('p',tr('元の数値は端末に残り、選択した項目の正・負・ゼロを送ります。','The original values stay on this device. Each selected field is sent as positive, negative or zero.')),
      el('p',tr(explanationOrigin+' → OpenAI · 通常枠は1人1日10回まで。同時1件。サーバー予算に達すると受付を終了します。',
        explanationOrigin+' → OpenAI · Up to 10 standard requests per person per UTC day, one at a time. The server budget also applies.')),
      el('p',tr('アプリは要求本文と応答を保存しません。OpenAIの不正利用監視で通常最長30日間保持される場合があります。無効化するとこの端末の許可を消去し、進行中の要求と表示を終了します。',
        'The app does not store request or response bodies. OpenAI may retain them for abuse monitoring for up to 30 days. Disabling a feature removes its local permission, cancels a pending request and clears the result.')));
    if (feature==='behavior') details.append(el('p',tr(
      '取引の振り返りで再注文の比較を開きます。待機時間差（ミリ秒）、通常元本比から1を引いた差、件数の符号のみを送ります。本人の回答は送信しません。',
      'Open the re-entry comparison in Trade review. Only the signs of the wait delta (ms), size ratio minus one and count are shared. Answers stay local.')));
    if (feature==='news') details.append(el('p',tr(
      '分析画面のニュースと値動きの時間比較で照会してください。最初の確認版と変化が同じ5分足なら前後関係が不明なためAI比較を保留します。送るのは変化足の開始と最初の確認版の時間差（ミリ秒）、価格変化率（%）、反例数の符号のみです。リンク・見出し・本文は送りません。',
      'Open the news timeline in analysis. If the earliest verified version and the move share a five-minute candle, their order is unknown and the AI comparison is withheld. Only signs of the lead to the candle start (ms), price change (%) and counterexample count are sent. Links, headlines and bodies stay local.')));
    if (feature==='chat') details.append(el('p',tr(
      '取引の振り返りで計画と出口を選び、計画差、決済の純損益、公開の比較件数について端末内で質問してください。質問文と回答履歴は送信しません。',
      'Choose a matched plan and exit in Trade review, then ask on device about the plan difference, settled net P&L or public sample count. Questions and replies stay on this device.')));
    if (feature==='size' && panel.open) {
      const r=read('size',false);
      if (r?.sizeReport) {
        details.firstElementChild.textContent=tr(...scopes.mixed);
        details.append(el('p',tr('予算・片道手数料・損失の符号、候補の種類、上限の要因（予算または流動性）、上限時の損切り後の残枠（0、10%未満、10%以上）の区分だけを送ります。',
          'Shares only budget, fee and loss signs, candidate types, the budget or depth constraint, and the budget left after a stop at the upper size (none, below 10%, or at least 10%).')),sizeResult(r.sizeReport));
      }
    }
    if (feature === 'direction' && panel.open) {
      let report;
      try { report = readEvidence(feature)?.comparison; } catch { /* No usable market snapshot. */ }
      if (report) details.append(el('p',tr('方向の比較では端末での判定と理由も分類として送ります。',
        'Direction requests also include the local verdict and reason as a classification.')),directionView(report));
    }
    if (!live()) {status.textContent=tr('端末内の合成例を確認できます。','Explore the synthetic example on this device.');return;}
    try {
      const [stored,sessions]=await Promise.all([api.storage.local.get(key),api.storage.session.get(sessionKey)]);
      if (generation!==version || !live()) return;
      const session=sessions[sessionKey], paired=session?.origin===explanationOrigin && session.expiresAt>Date.now();
      enabled.checked=enabledHere=stored[key]===true; enabled.disabled=false;
      expiresAt=paired ? session.expiresAt : 0;
      pairing.hidden=!!paired;
      if (feature==='pause' && panel.open && enabledHere) {
        const sources=pauseSources=watchPauseSources(api,()=>{
          if (pauseSources!==sources) return;
          if (request?.pause && !valid(request)) invalidate();
          const ready=!!read('pause',false);
          review.hidden=!ready; review.disabled=!paired || !ready;
          if (!request) status.textContent=ready ? '' : tr('観察対象を1タブだけ選び、対応する口座履歴を読み込んでください。',
            'Enable observation in exactly one tab and load matching account history.');
        });
        details.append(el('p',tr('取引所タブの「休止ルール」で観察を開始してください。保存した日次上限と、同じ口座の履歴が必要です。BULK以外は日次上限の集計方法で「受払の計上日」を選んで保存してください。',
          'Start observing under Order safeguards on the exchange tab. A saved daily limit and matching account history are required. On venues other than BULK, select Cashflow posting day for the daily limit and save the safeguards.')));
      }
      const available=!!read(feature,false);
      review.hidden=!available; review.disabled=!paired || !enabledHere || !available;
      connectionTest.hidden=f.scope!=='public'; connectionTest.disabled=!paired || !enabledHere;
      status.textContent=available?'':tr('この機能の照合済み集計はまだありません。端末内の例を確認できます。','No verified evidence is available for this feature. You can preview the on-device example.');
    } catch { if (version===generation) status.textContent=errorText('offline'); }
  }
  localHistoryChanges.addEventListener('change',invalidate);
  enabled.onchange=async event=>{
    if (!event.isTrusted || !live()) return;
    const key=assistancePermission(select.value), on=enabled.checked;
    stop(); enabledHere=false; enabled.disabled=true;
    try {
      if (on) await api.storage.local.set({[key]:true}); else await api.storage.local.remove(key);
      await refresh();
    } catch {
      await refresh();
      status.textContent=tr('この端末に許可の変更を保存できませんでした。','Could not save the permission change on this device.');
    }
  };
  select.onchange=refresh; mode.addEventListener('change',refresh);
  panel.addEventListener('toggle',()=>{if(panel.open)void refresh();else {stop();closePause();}});
  for (const name of ['pagehide','hashchange','storage','perp-account-erasing','perp-plans-changed']) window.addEventListener(name,invalidate);
  for (const name of ['input','change']) document.addEventListener(name,event=>{if(!panel.contains(event.target))invalidate();},true);
  api?.storage?.onChanged?.addListener((changes,area)=>{
    if (area==='local' && (changes[assistancePermission(select.value)] || changes['perp-atlas/language']) ||
        area==='session' && changes[sessionKey]) void refresh();
  });
  void refresh();
  function previewChat() {
    if (!live() || !read('chat',false)) throw Error('offline');
    stop();
    select.value='chat';
    panel.open=true;
    void refresh();
    panel.scrollIntoView({block:'center'});
    select.focus({preventScroll:true});
    return () => { if (select.value==='chat') stop(); };
  }
  return {refresh,invalidate,previewChat};
}
