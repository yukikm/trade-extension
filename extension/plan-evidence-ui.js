import { tr } from './i18n.js';
import { reproducePlan } from './plan-evidence.js';
import { isScheduledSignal } from './replay-signal.js';
import { getPlan } from './storage.js';

const statuses = {
  deleted:['この計画と保存時の根拠は削除済みです。','The plan and its original evidence have been deleted.'],
  legacy:['旧版の計画です。保存されている集計のみ表示します。','Legacy plan. Only its recorded summaries are available.'],
  version:['この計算版の再実行には対応していません。','This calculation version cannot be rerun here.'],
  'no-estimate':['確定操作に一致する試算がありません。','No estimate matched the captured confirmation.'],
  'no-history':['確定時の市場履歴が不足しています。','Market history was unavailable at confirmation.'],
  damaged:['保存記録が欠落しているか指紋が一致しません。','Saved evidence is missing or its fingerprint differs.'],
  matched:['保存したデータ・設定で当初の数値と対象局面が一致しました。','Replayed the original values and decision set using saved inputs.'],
  mismatch:['再計算が当初の記録と一致しません。以下は保存時の結果です。','Recalculation differs from the original. The results below are the saved ones.'],
};
const labels = {cost:['費用未照合','Costs unverified'],missingSpot:['現物欠損','Missing spot'],noSignal:['条件外','No signal'],pending:['未確定','Pending'],
  missingBar:['先物足欠損','Missing futures bar'],gap:['価格ギャップ','Price gap'],ambiguous:['先後不明','Unknown order'],evaluated:['評価','Evaluated']};
const date = t => new Date(t).toISOString();
function line(tag,text) { const e=document.createElement(tag); e.textContent=text; return e; }
function downloadJson(id,value) {
  const blob=new Blob([JSON.stringify(value)],{type:'application/json'});
  const anchor=document.createElement('a'), url=URL.createObjectURL(blob);
  anchor.href=url; anchor.download=id+'.json';
  anchor.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
}
export function savedPlanEvidence(plan) {
  const details=document.createElement('details');
  details.className='plan-evidence';
  const title=line('summary',tr('保存時の根拠と再現','Original evidence and replay'));
  const body=document.createElement('div');
  body.setAttribute('role','status');
  details.append(title,body);
  let ticket=0;
  details.ontoggle=async()=>{
    const own=++ticket;
    if (!details.open) return;
    body.replaceChildren(line('p',tr('保存記録を照合中…','Checking saved evidence…')));
    try {
      const current=await getPlan(plan.id), result=await reproducePlan(current);
      if (ticket!==own || !details.isConnected) return;
      body.replaceChildren(line('p',tr(...statuses[result.state])));
      if (!current) return;
      if (!current.similarSnapshot) {
        body.append(line('p',current.similarEvidenceState === 'erased' ? tr('参照口座の類似取引は削除済みです。','Similar-trade evidence was erased with the source account.') :
          tr('保存時に参照できる口座・類似取引資料はありません。','No account-specific similar-trade evidence was available when saved.')));
      }
      if (result.assessment) {
        const names={matched:['登録・評価資料と当初の判定が一致','Original registration, bundle and result matched'],
          missing:['元資料を保存していない旧記録','Legacy result without its original bundle'],
          mismatch:['保存時の評価と不一致','Differs from original assessment'],damaged:['評価資料の指紋不一致','Assessment evidence damaged'],
          version:['未対応の計算版','Unsupported assessment version']};
        body.append(line('p',tr('独立評価 · ','Independent assessment · ')+tr(...names[result.assessment.state])));
        if (result.assessment.text) {
          const archive=current.assessmentArchive;
          body.append(line('p',archive.engine+' · SHA-256 '+archive.bundle.sha256));
          const download=line('button',tr('保存した評価資料・登録・判定入力をJSONで取得','Download original assessment bundle, registration and inputs'));
          download.type='button';
          download.onclick=()=>downloadJson('perp-atlas-assessment-'+current.id,{engine:archive.engine,sha256:archive.bundle.sha256,
            sourceText:result.assessment.text,registration:archive.registration,context:archive.context,result:current.assessment});
          body.append(download);
        }
      }
      if (!result.original) return;
      const {original, market} = result, receipt=current.reproduction;
      const scheduled = isScheduledSignal(original.signalMode);
      const sources = scheduled ? [market.perpSource] : [market.spotSource,market.perpSource];
      body.append(line('p',receipt.engine+' · '+tr('入力版 ','Input revision ')+receipt.inputRevision+
        ' · '+tr('基準 ','Cutoff ')+date(receipt.asOf)),
        line('p',sources.filter(Boolean).join(' · ')+' · SHA-256 '+receipt.market.sha256),
        line('p',tr('評価件数 ','Evaluated ')+original.evaluated+' · '+tr('保存時の合計 ','Original totals ')+
          original.current.totalExact+' / '+original.comparison.totalExact+' USD'));
      if (receipt.costFingerprint) body.append(line('p',tr('時点別費用資料 ','Historical costs ') +
        current.costSchedule?.source+' · SHA-256 '+receipt.costFingerprint));
      if (current.execution) {
        const names={matched:['一致','matched'],mismatch:['不一致','differs'],damaged:['指紋不一致','damaged'],missing:['元資料なし','original inputs unavailable']};
        body.append(line('p',tr('板・注文の再試算 · ','Depth/order replay · ')+tr(...names[result.depth ?? 'missing'])+
          (current.executionFile?' · SHA-256 '+current.executionFile.sha256:'')));
      }
      const intervals=document.createElement('details');
      intervals.append(line('summary',tr('評価・除外した局面と費用','Evaluated and excluded decisions and costs')));
      if (scheduled) intervals.append(line('p',original.signalMode === 'quarterHourly'
        ? tr('15分ごとに入る試算です。表示時刻は入口の5分前です。','Entries every 15 minutes. Times shown are 5 minutes before entry.')
        : tr('毎時00分に入る試算です。表示時刻は入口の5分前です。','Entries on the hour. Times shown are 5 minutes before entry.')));
      for (const row of original.decisions) intervals.append(line('p',date(row.first)+(row.first===row.last?'':' – '+date(row.last))+
        ' · '+tr(...labels[row.reason])));
      for (const c of original.cases) intervals.append(line('p',date(c.time)+' · '+tr('純損益 ','Net ')+c.cashflows.net+' / '+c.comparisonAmount+
        ' USD · '+tr('入場／決済費用・保有費用 ','Entry / exit fees and carry ')+[c.cashflows.entryFee,c.cashflows.exitFee,c.cashflows.carry].join(' / ')));
      const download=line('button',tr('保存した市場足・設定・局面をJSONで取得','Download original market bars, settings and decisions'));
      download.type='button';
      download.onclick=()=>downloadJson('perp-atlas-market-replay-'+current.id,{engine:receipt.engine,cutoff:receipt.asOf,inputs:result.inputs,
        marketFingerprint:receipt.market.sha256,market,results:original,
        ...(receipt.costFingerprint && {costSchedule:current.costSchedule,costFingerprint:receipt.costFingerprint})});
      body.append(intervals,download);
    } catch {
      if (ticket===own && details.isConnected) body.replaceChildren(line('p',tr(...statuses.damaged)));
    }
  };
  return details;
}
