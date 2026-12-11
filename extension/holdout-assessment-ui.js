import { assessBundle, assessmentReason, installAssessment, maxAssessmentBytes, parseAssessmentBundle, readAssessment, registerAssessmentRule, removeAssessment } from './holdout-assessment.js';
import { reviewUsd } from './review-money.js';
import { el } from './review-elements.js';
import { tr } from './i18n.js';

const utc=t=>new Date(t).toISOString().replace('T',' ').replace('.000Z',' UTC');
// Saved plans from the first format may have an eligible flag but no actual
// registration timestamp. Preserve their figures as historical reference.
function retrospective(a) {
  return a.reasons.includes('registration') || a.sizes.length>0 &&
    !(Number.isSafeInteger(a.registeredAt) && a.registeredAt>=0 && a.registeredAt<a.rule.evaluationFrom && a.rule.spotSeries);
}
export function assessmentTitle(a) {
  const reasons=retrospective(a)?[...new Set(['registration',...a.reasons])]:a.reasons;
  return a.status==='eligible' && !reasons.length ? tr('独立評価期間の期待損益　今回 ','Independent evaluation mean · Current ')+reviewUsd(a.sizes[0].mean)+
    tr(' ／ 比較 ',' / Comparison ')+reviewUsd(a.sizes[1].mean) :
    tr('期待損益は推定保留 · ','Expected P&L withheld · ')+reasons.map(assessmentReason).join(' / ');
}
export function assessmentView(a) {
  const box=el('details'), r=a.rule;
  const reference=retrospective(a);
  box.append(el('summary',reference ? tr('参考成績と申告された基準','Historical reference and declared criteria') :
    tr('独立評価の成績と固定基準','Independent evaluation and frozen criteria')),
    el('p',assessmentTitle(a)),el('p',r.id+' · '+r.source+' · '+a.dataset+' · '+a.spotSource+' · '+a.orderSource),
    el('p',tr('調整期間 ','Training ')+utc(r.trainingFrom)+' – '+utc(r.frozenAt)+' · '+(a.training?.count??'—')+
      tr('件。適用期限 ',' matched. Valid until ')+utc(r.validUntil)),
    el('p',tr('最低共通件数 ','Minimum matched ')+r.minCount+tr(' · 最大欠損率 ',' · Max missing ')+r.maxMissingPct+
      tr('% · 期間差の上限（今回／比較） ','% · Max interval mean spread (current / comparison) ')+r.maxGapUsd.join(' / ')+' USD'));
  if (a.registeredAt!=null) box.append(el('p',tr('この端末での事前登録 ', 'Registered on this device ')+utc(a.registeredAt)));
  if (!a.sizes.length) return box;
  box.append(el('p',tr('共通 ','Matched ')+a.count+'/'+a.universe+tr(' · 判定不能または比較除外 ',' · Unknown or excluded ')+
    (a.universe-a.count)+'/'+a.universe+' ('+(a.universe?((a.universe-a.count)*100/a.universe).toFixed(2)+'%':'—')+')'));
  for (const [reason,n] of Object.entries(a.exclusions)) box.append(el('p',assessmentReason(reason)+' · '+n));
  const table=el('table'); table.className='numbers';
  const header=table.createTHead().insertRow();
  for (const label of [(reference ? tr('参考期間の純損益','Historical reference net P&L') : tr('独立評価の純損益','Independent net P&L')),...r.notionals.map(n=>n+' USD')]) header.append(el('th',label));
  const body=table.createTBody();
  for (const [key,n,title] of [['winMean','wins',tr('勝ち平均','Mean win')],['lossMean','losses',tr('負け平均','Mean loss')],
    ['mean','count',tr('全件平均','Mean across all')],['bottomMean','bottomCount',tr('下位10%平均','Bottom 10% mean')],['gapUsd',null,tr('区間平均の差','Interval mean spread')]]) {
    const row=body.insertRow();
    row.append(el('th',title),...a.sizes.map(s=>el('td',(s[key]==null?'—':reviewUsd(s[key]))+(n?' (n='+s[n]+')':''))));
  }
  box.append(table);
  for (const p of a.periods) box.append(el('p',utc(p.from)+' – '+utc(p.to)+' · '+p.count+'/'+p.universe+
    ' · '+p.sizes.map(s=>s.mean==null?'—':reviewUsd(s.mean)).join(' / ')));
  return box;
}

export function assessmentPicker(root,changed) {
  const details=el('details'), input=el('input'), label=el('label',tr('この市場の固定ルールと評価資料を採用（端末内JSON）',
    'Use frozen rule and evaluation data for this market (local JSON)'));
  Object.assign(input,{type:'file',accept:'.json,application/json',id:'assessment-evidence-file'}); label.append(input);
  const ruleFile=el('input'), register=el('label',tr('評価前にルールと対象系列を登録（ルールのみのJSON）',
    'Register rule and market series before evaluation (rule-only JSON)'));
  Object.assign(ruleFile,{type:'file',accept:'.json,application/json',id:'assessment-rule-file'}); register.append(ruleFile);
  const clear=el('button',tr('この市場から資料を外す','Remove data for this market')); clear.type='button';
  const status=el('p'),output=el('div');
  status.setAttribute('role','status'); output.id='assessment-result';
  details.append(el('summary',tr('独立評価のルールと資料','Independent evaluation rule and evidence')),
    register,label,clear,status,el('p',tr('採用した資料を同じ端末の注文パネルでも使います。対象はUSD元本の新規成行・時間指定決済です。',
    'Uses the selected data in this device’s order panel for new, USD-sized market orders with time exits.')));
  root.append(details,output);
  const channel=typeof BroadcastChannel==='function'?new BroadcastChannel('perp-atlas-assessment'):null;
  let market=null,bundle=null,ticket=0,busy=false;
  function report() {
    clear.hidden=!bundle;
    status.textContent=bundle?bundle.rule.id+' · '+bundle.dataset:tr('資料未設定 · 利確・損切シナリオを表示します。','No active rule · showing take-profit and stop-loss scenarios.');
  }
  async function reload() {
    const request=++ticket;
    bundle=null; busy=!!market; report();
    if (!market) return;
    try {
      const saved=await readAssessment(market.venue,market.symbol);
      if (request!==ticket) return;
      if (saved) bundle={...parseAssessmentBundle(saved.text),digest:saved.digest,registration:saved.registration};
      report();
    } catch {
      if (request===ticket) status.textContent=tr('評価資料を読み取れません。','Could not read evaluation data.');
    } finally { if (request===ticket) { busy=false; changed(); } }
  }
  function notifyMarket(key) {
    channel?.postMessage(key);
    globalThis.chrome?.storage?.local?.set({holdoutAssessmentRevision:crypto.randomUUID()})?.catch(()=>{});
  }
  if (channel) channel.onmessage=({data})=>{ if (market && data===market.key) { reload(); changed(); } };
  ruleFile.onchange=async()=>{
    const file=ruleFile.files[0], selected=market;
    if (!file || !selected) return;
    const request=++ticket;
    busy=true; changed();
    try {
      if (file.size>maxAssessmentBytes) throw Error(tr('8 MiB以下のJSONを選んでください。','Choose a JSON file of 8 MiB or less.'));
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      if (request!==ticket) return;
      const registration=await registerAssessmentRule(text,selected);
      if (request===ticket) status.textContent=tr('ルールを登録しました · ', 'Rule registered · ')+utc(registration.registeredAt);
    } catch(error) {
      if (request===ticket) status.textContent=error.message;
    } finally { if (request===ticket) {busy=false; ruleFile.value=''; changed();} }
  };
  input.onchange=async()=>{
    const file=input.files[0]; if (!file || !market) return;
    const selected=market, request=++ticket;
    busy=true; changed();
    try {
      if (file.size>maxAssessmentBytes) throw Error(tr('8 MiB以下のJSONを選んでください。','Choose a JSON file of 8 MiB or less.'));
      const text=new TextDecoder('utf-8',{fatal:true}).decode(await file.arrayBuffer());
      if (request!==ticket) return;
      const parsed=parseAssessmentBundle(text);
      if (parsed.rule.venue!==selected.venue || parsed.rule.symbol!==selected.symbol)
        throw Error(tr('選択中の取引所・銘柄と異なります。','The file does not match the selected venue and market.'));
      const installed=await installAssessment(text);
      notifyMarket(selected.key);
      if (request!==ticket) return;
      bundle=installed; report();
    } catch(error) {
      if (request===ticket) {
        report();
        status.textContent=tr('資料を採用できません。','File rejected. ')+error.message+' · '+status.textContent;
      }
    } finally { if (request===ticket) { busy=false; input.value=''; changed(); } }
  };
  clear.onclick=async()=>{
    if (!market) return;
    const selected=market,request=++ticket; busy=true; changed();
    try {
      await removeAssessment(selected.venue,selected.symbol); notifyMarket(selected.key);
      if (request===ticket) { bundle=null; report(); }
    } catch { if (request===ticket) status.textContent=tr('資料を外せませんでした。','Could not remove the data.'); }
    finally { if (request===ticket) { busy=false; changed(); } }
  };
  return {
    apply(data,draft,asOf) {
      const enabled=data?.mode==='live' && ['bulk','pacifica','phoenix'].includes(data.exchange);
      const key=enabled?data.exchange+'/'+data.symbol:null;
      root.hidden=!enabled; output.replaceChildren();
      if (key!==(market?.key??null)) { market=key?{key,venue:data.exchange,symbol:data.symbol}:null; input.value=''; ruleFile.value=''; reload(); }
      if (!draft || !bundle || busy) return null;
      const a=assessBundle(bundle,{...draft,venue:data.exchange,symbol:data.symbol,mode:data.mode,asOf});
      output.append(assessmentView(a)); return a;
    },
    get pending() { return busy; }
  };
}
