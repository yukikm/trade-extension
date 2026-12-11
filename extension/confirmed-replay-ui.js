import { submissionTime } from './confirmation-ledger.js';
import { replayConfirmations } from './confirmed-replay.js';
import { button, choice, el, pnl, table } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { tr } from './i18n.js';

const stamp = t => Number.isSafeInteger(t) ? new Date(t).toISOString() : '—';
const reasons = () => ({
  unmatched:tr('計画と独立に照合できる注文・約定IDなし','No independently matched order or fill ID'),
  open:tr('対象時点に未決済','Position still open at cutoff'),
  allocation:tr('新規・増玉間の決済または費用配分が未確定','Settlement or fees not allocated between entries'),
  cost:tr('純損益または費用が未確定','Unverified net P&L or costs'),
  route:tr('確定操作の経路または当時の記録なし','No verified confirmation route or contemporaneous record'),
  ledger:tr('確定時に有効な台帳版・設定を復元できない','No valid confirmation-time ledger and settings'),
  active:tr('見送り','Skip'), inactive:tr('通過','Pass'),unknown:tr('履歴範囲・順序・金額が未確定','Incomplete coverage, order or amounts'),
  disabled:tr('設定なし','Disabled'),
});
export function createConfirmedReplay(onInspect) {
  const panel=el('details',null,'review-help confirmed-replay'), form=el('div',null,'review-tools'), result=el('div');
  const labels=reasons(), daily=el('input'), loss=el('input'), wait=el('input');
  const fields=[[daily,tr('試算上限 USD','Simulated daily limit (USD)'),'50'],
    [loss,tr('試算損失 USD','Simulated loss threshold (USD)'),'30'],[wait,tr('試算待機（分）','Simulated cooldown (min)'),'30']];
  const overrides=el('div',null,'review-tools');
  for (const [input,name,initial] of fields) {
    input.value=initial;
    input.size=8;
    const label=el('label',name+' ');
    label.append(input);
    overrides.append(label);
  }
  let current=[], links, until, positions=[], mode='saved', page=0;
  const pageSize=10, states=['daily','cooldown','either'];
  const names=[tr('日次上限','Daily limit'),tr('損失後の待機','Cooldown'),tr('どちらか（重複除外）','Either (counted once)')];
  form.append(choice(tr('比較する設定','Settings to simulate'),[
    ['saved',tr('各注文の確定時設定','Settings recorded at confirmation')],['custom',tr('同じ取得範囲で別のしきい値','Other thresholds on the same evidence')],
  ],mode,v=>{mode=v;page=0;draw();}),overrides);
  overrides.addEventListener('input',()=>{page=0;draw();});
  panel.append(el('summary',tr('注文確定時の台帳で休止ルールを再検証','Replay safeguards on the confirmation-time ledger')),
    el('p',tr('この口座の新規・増玉・反転など、新規建玉を含む注文計画が対象です。判定にはその操作時の全市場照会、損益には現在照合できる成立分を使います。注文の見送り・通過は仮想結果です。本人が休止後に選んだ行動は行動記録に表示します。',
      'Includes plans that open or add exposure on this account, including reversals. Decisions use the account-wide read available at each action. Outcomes use its currently reconciled fills. Skips and passes are simulated. Self-reported actions appear in the pause journal.')),
    form,result);
  function draw() {
    result.replaceChildren(); overrides.hidden=mode==='saved';
    if (!panel.open) return;
    let thresholds;
    if (mode==='custom') {
      const amounts=[daily.value.trim(),loss.value.trim()];
      if (!amounts.some(Boolean) || !amounts.every(s=>s==='' || /^\d{1,32}(?:\.\d{1,18})?$/.test(s) && Number(s)>0) ||
          (amounts[1] && (!/^\d+$/.test(wait.value) || +wait.value<1 || +wait.value>1440))) {
        result.append(el('p',tr('正のUSD額と1〜1440分の待機時間を入力してください。','Enter positive USD amounts and a cooldown of 1–1,440 minutes.')));return;
      }
      thresholds={dailyLimit:amounts[0],lossThreshold:amounts[1],cooldownMs:Number(wait.value)*60000};
    }
    const {rows,matched,scenarios,uncovered}=replayConfirmations(current,links,thresholds,until,positions);
    result.append(el('p',tr(`対象 ${rows.length}件 ／ 注文ID照合 ${matched}件 ／ 未照合 ${rows.length-matched}件`,
      `Target orders ${rows.length} · Matched ${matched} · Unmatched ${rows.length-matched}`)),
      table([tr('条件','Rule'),tr('照合・復元済み','Assessed'),labels.active,tr('回避する損失','Losses avoided'),tr('逃した利益','Gains forgone'),
        tr('復元不能・保留','Unresolved'),labels.disabled],states.map((key,i)=>{
        const r=scenarios[key];
        return [names[i],r.assessed,r.skipped,reviewUsd(r.avoided,false),reviewUsd(r.forgone,false),r.held,r.disabled];
      })));
    if (uncovered.length) {
      const gaps=el('details');
      const orders=uncovered.filter(r=>r.id).length;
      gaps.append(el('summary',tr(`計画未照合の入口 · 注文ID ${orders}件 ／ IDなし明細 ${uncovered.length-orders}件`,
        `Entries without a matched plan · ${orders} order IDs / ${uncovered.length-orders} fills without IDs`)));
      gaps.ontoggle=()=>{
        if (!gaps.open || gaps.childElementCount>1) return;
        const list=el('div');
        let shown=0;
        const more=button(tr('次の10件','Next 10'),show);
        function show() {
          for (const {position,event,id} of uncovered.slice(shown,shown+pageSize))
            list.append(button(stamp(event.time)+' · '+position.symbol+' · '+(id || tr('IDなし','No ID')),()=>onInspect(position)));
          shown+=pageSize; more.hidden=shown>=uncovered.length;
        }
        gaps.append(list,more);show();
      };
      result.append(gaps);
    }
    for (const row of rows.slice(page*pageSize,(page+1)*pageSize)) {
      const {plan,positions,rules}=row, ledger=row.rules && plan.capture.clickLedger, settings=plan.capture.rules;
      const detail=el('details');
      detail.append(el('summary',(submissionTime(plan) == null ? tr('注文クリック ', 'Order click ') + stamp(plan.time) : tr('送信 ', 'Submitted ') + stamp(submissionTime(plan)))+' · '+plan.symbol+' · '+plan.id));
      const note=[row.ledgerReason,row.reason].filter(Boolean).map(k=>labels[k]);
      for (const key of ['daily','cooldown']) {
        const rule=rules?.[key];
        if (rules) note.push(names[states.indexOf(key)]+' '+labels[row.states[key]]+(rule?.time!=null ? ' · '+stamp(rule.time) : ''));
      }
      detail.append(el('p',note.join(' / ')));
      if (settings) detail.append(el('p',tr('クリック時の設定','Settings at click')+' · '+(plan.capture.ruleRevision ?? tr('このタブの設定','Tab-local settings'))+
        (plan.capture.ruleVersion!=null ? ' (v'+plan.capture.ruleVersion+')' : '')+' · '+(settings.dailyBasis ?? tr('取引所既定','Exchange basis'))+
        ' · '+names[0]+' '+(settings.dailyLimit || '—')+' USD · '+names[1]+' '+(settings.lossThreshold || '—')+' USD / '+(settings.cooldownMs/60000 || 0)+' min · '+settings.timeZone));
      if (ledger) detail.append(el('p',tr('確定時台帳版','Confirmation ledger version')+' '+ledger.revision+' · '+tr('照会開始','Read started')+' '+stamp(ledger.readAt)+' · '+
        tr('判定資料取得','Evidence available')+' '+stamp(ledger.checkedAt)+' · '+tr('日次開始','Day start')+' '+stamp(ledger.start)+' · '+tr('待機照会開始','Cooldown coverage from')+' '+stamp(ledger.closesCoveredFrom)),
        el('p',[ledger.coverage,ledger.dailyReason,
          tr('日次範囲','Daily coverage')+' '+(ledger.dailyComplete ? tr('取得済み','Complete') : tr('一部・不明','Incomplete')),
          tr('決済範囲','Close coverage')+' '+(ledger.closesComplete ? tr('取得済み','Complete') : tr('一部・不明','Incomplete'))].filter(Boolean).join(' · ')));
      if (row.net!=null) { const amount=el('p',tr('帰属確認済みの純損益 ','Attributed net P&L ')); amount.append(pnl(row.net)); detail.append(amount); }
      for (const p of positions) detail.append(button(tr('該当する約定・費用明細','View associated fills and fees'),()=>onInspect(p)));
      result.append(detail);
    }
    if (rows.length>pageSize) {
      const prev=button(tr('前の10件','Previous 10'),()=>{page--;draw();}), next=button(tr('次の10件','Next 10'),()=>{page++;draw();});
      prev.disabled=page===0; next.disabled=(page+1)*pageSize>=rows.length;
      result.append(prev,el('span',(page*pageSize+1)+'–'+Math.min(rows.length,(page+1)*pageSize)+' / '+rows.length),next);
    }
  }
  panel.ontoggle=()=>{if(panel.open)draw();};
  return {panel,update(plans,claims,cutoff,sourcePositions) {current=plans;links=claims;until=cutoff;positions=sourcePositions;page=0;draw();}};
}
