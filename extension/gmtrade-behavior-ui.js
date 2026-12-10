import { gmtradeBehavior, gmtradeBehaviorScope } from './gmtrade-behavior.js';
import { gmtradeReviewDetails } from './gmtrade.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { tr } from './i18n.js';
import { button, choice, el, pnl, table } from './review-elements.js';

const labels = () => ({
  raised:tr('利益後・初回元本増', 'After a win · larger opening size'),
  unchanged:tr('利益後・初回元本同額以下', 'After a win · same or smaller opening size'),
  quick:tr('損失後・待機時間未満', 'After a loss · before wait elapsed'),
  waited:tr('損失後・待機時間以上', 'After a loss · wait elapsed'),
  win:tr('連勝後','After winning streak'), loss:tr('連敗後','After losing streak'),
  mixed:tr('直前の勝敗が混在','Mixed prior results'), flat:tr('直前に損益ゼロを含む','Break-even in lookback'),
  first:tr('直前の決済なし（取込内の初回）','No prior close in imported scope'),
  short:tr('連続回数に達する履歴なし','Fewer closes than streak length'),
  order:tr('先後不明','Execution order unknown'),amount:tr('損益・初回元本不明','P&L or opening size unknown'),
  cost:tr('費用・受領未確認','Fee or receipt unverified'), source:tr('取込元未照合','Unverified source'),
});
const stamp = ms=>new Date(ms).toISOString().replace('T',' ').replace('Z',' UTC');
function original(row, label, at) {
  const p = row.position, details = el('details');
  details.append(el('summary',label+' · '+stamp(at)));
  details.addEventListener('toggle',()=>{
    if (details.open && details.childElementCount===1) {
      details.append(el('p',(p.marketName ?? p.market)+' · '+p.side+' · '+tr('初回元本 ','Opening size ')+(row.size ?? '—')+' USD · '+
        tr('取引純損益 ','Trade net ')+(row.net ?? '—')+' USD'));
      if (row.costEventId) {
        details.append(el('p',tr('減玉の資金調達の実支払額を確認できません。原本 ','Actual funding paid on the decrease is unverified. Original record ') +
          row.costEventId + tr(' · 名目額 ',' · Nominal amount ') + row.nominalFunding.atoms + ' atoms (' + row.nominalFunding.token + ')'));
      }
      // The raw event drilldown remains available. Suppress an older import's
      // aggregate when it labelled the nominal debit as paid.
      details.append(gmtradeReviewDetails(row.costEventId ? {...p,feeEstimates:null} : p));
    }
  });
  return details;
}

export function createGmtradeBehavior() {
  const panel=el('details',null,'review-help gmtrade-behavior'), controls=el('div',null,'review-tools'), output=el('div'), list=el('div');
  const groupLabels=labels(), pageSize=10;
  let history=[], sample=[], scope, depth=2, waitMinutes=30, group, page=0, report;
  const scopeBox=el('span'), wait=el('input'), waitLabel=el('label',tr('損失後の待機時間（分） ','Wait after a loss (min) '));
  Object.assign(wait,{type:'number',min:1,max:1440,step:1,value:'30'});
  waitLabel.append(wait);
  wait.oninput=()=>{waitMinutes=wait.valueAsNumber;render();};
  controls.append(scopeBox,choice(tr('連続回数','Streak length'),[2,3,4,5].map(n=>[String(n),String(n)]),'2',
    value=>{depth=Number(value);render();}),waitLabel);
  panel.append(el('summary',tr('GMTradeの連勝・連敗、利益後のサイズ、損失後の再注文','GMTrade streaks, sizing after wins and re-entry after losses')),
    el('p',tr('同じ口座・市場プール・方向で、開始時点までに最終決済した取引を比較します。元本は最初の増加USD額です。後日の着金を必要とする取引は費用未確認に含めます。',
      'Compares final closes known at entry on the same account, market pool and side. Opening size is the first USD increase. Trades requiring a later funding receipt are unverified here.')),
    el('small',gmtradeScopeNote()),controls,output,list);
  function drawList() {
    list.replaceChildren();
    const rows=report?.[group?.[0]]?.[group?.[1]]?.rows;
    if (!rows?.length) return;
    const start=page*pageSize;
    list.append(el('h4',groupLabels[group[1]]),table(
      [tr('対象建玉','Selected position'),tr('参照した最終決済（新しい順）','Previous final closes, latest first')],
      rows.slice(start,start+pageSize).map(row=>{
        const previous=el('div');
        for (const prior of row.prior) previous.append(original(prior,tr('直前の決済','Previous close'),prior.closedAt));
        for (const uncertain of row.uncertain) previous.append(original(uncertain,tr('先後不明の決済候補','Close with unverified order'),uncertain.closedAt));
        if (!previous.childElementCount) previous.textContent='—';
        return [original(row.current,tr('今回の建玉','Current position'),row.current.openedAt),previous];
      })));
    if (rows.length>pageSize) {
      const prev=button(tr('前の10件','Previous 10'),()=>{page--;drawList();}),next=button(tr('次の10件','Next 10'),()=>{page++;drawList();});
      prev.disabled=page===0; next.disabled=start+pageSize>=rows.length;
      list.append(prev,el('span',(start+1)+'–'+Math.min(rows.length,start+pageSize)+' / '+rows.length),next);
    }
  }
  function render() {
    list.replaceChildren(); output.replaceChildren(); scopeBox.replaceChildren(); report=null; group=null; page=0;
    if (!panel.open || !sample.length) return;
    const scopes=new Map(sample.map(p=>[gmtradeBehaviorScope(p),p]));
    if (!scopes.has(scope)) scope=scopes.keys().next().value;
    scopeBox.replaceChildren(choice(tr('プール・方向','Pool and side'),[...scopes].map(([key,p])=>[key,[
      p.marketName || p.market,p.side==='long'?tr('ロング','Long'):tr('ショート','Short'),
      p.historySource==='file'?tr('ローカル取引JSON','Local transaction JSON'):tr('取引イベント','Trade events'),
      p.events?.[0]?.store?.slice(-8),
    ].join(' · ')]),scope,value=>{scope=value;render();}));
    if (!wait.validity.valid || !Number.isInteger(waitMinutes)) {
      output.append(el('p',tr('待機時間は1〜1440分の整数で指定してください。','Enter a whole number of minutes from 1 to 1,440.')));return;
    }
    report=gmtradeBehavior({positions:history,sample,scope,depth,waitMinutes});
    for (const [key,title] of [['behavior',tr('勝敗後の元本・再注文','Sizing and re-entry after each result')],['streak',tr('連勝・連敗後の結果','Results after streaks')]]) {
      output.append(el('h4',title),table([tr('開始時の条件','At entry'),tr('件数','Count'),tr('取引純損益合計','Total trade net P&L')],
        Object.entries(report[key]).map(([kind,data])=>{
          const label=groupLabels[kind];
          return [data.rows.length ? button(label,()=>{group=[key,kind];page=0;drawList();list.querySelector('summary')?.focus();}) : label,
            data.rows.length,pnl(data.total)];
        })));
    }
  }
  panel.ontoggle=()=>{if(panel.open)render();};
  return {panel,update(positions,rows){history=positions;sample=rows;render();}};
}
