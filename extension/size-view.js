import { decimal, textAmount } from './decimal.js';
import { sizeCandidates, resolveSizeCandidate, sizeEvidence } from './size-candidates.js';
import { tr } from './i18n.js';

const labels = {
  lossBudget:['許容損失 (USD)','Loss budget (USD)'], dailyRemaining:['日次残枠 (USD)','Remaining daily budget (USD)'],
  position:['現在の保有量（ショートは負）','Current size (negative for shorts)'],
  liquidation:['増玉後の清算価格の想定 (USD)','Post-fill liquidation assumption (USD)'],
  liquidity:['往復可能な追加数量','Additional depth on both legs'], step:['数量刻み','Lot size'],
};
const reasons = {
  budget:['損失枠が上限です。','Limited by the loss budget.'], liquidity:['流動性が上限です。','Limited by available depth.'],
  noBudget:['見送り · 残枠がありません。','Skip · No budget remains.'], noLiquidity:['見送り · 最小刻みを満たす板がありません。','Skip · Depth below one lot.'],
  heldRisk:['見送り · 既存の建玉で枠に達します。','Skip · Existing exposure uses the budget.'],
  belowStep:['見送り · 1刻みでも枠を超えます。','Skip · One lot exceeds the budget.'],
  input:['判定保留 · 価格、数量、保有時間、費用、損失枠を確認してください。','Pending · Check price, size, holding period, costs and budget.'],
  positionStep:['判定保留 · 保有量と数量刻みが一致しません。','Pending · Position is off the lot grid.'],
  reversal:['判定保留 · 反対方向の建玉があります。','Pending · There is an opposite position.'],
  stop:['判定保留 · 損切条件を確認してください。','Pending · Check the stop.'],
  liquidation:['判定保留 · 滑りを含む損切価格より先に清算されないことを確認できません。',
    'Pending · Could not establish that the slipped stop precedes liquidation.'],
};
function el(tag, text='') { const n=document.createElement(tag); n.textContent=text; return n; }
export function sizeResult(report, choice) {
  const result = el('div');
  result.className='size-report';
  result.append(el('strong',tr(...reasons[report.reason])));
  if (!report.candidates.length) return result;
  const picked = choice && resolveSizeCandidate(report,choice);
  if (choice && !picked) throw Error('invalid_candidate');
  result.append(el('p',tr('追加上限 ', 'Maximum additional size ') + report.limit + tr(' · 損失枠 ',' · Loss budget ') + report.budget + ' USD'));
  for (const c of report.candidates) {
    result.append(el('p',(c.id === picked?.id ? tr('AIの選択 · ','AI selection · ') : '') +
      (c.id === 'small' ? tr('小さい候補 ','Smaller size ') : tr('上限候補 ','Upper size ')) +
      c.quantity + tr(' · 元本 ',' · Notional ') + c.notional + tr(' · 手数料 ',' · Fees ') + c.fees +
      tr(' · 保有費用 ',' · Carry ') + c.carry + tr(' · 保有分込みの損失 ',' · Loss including holding ') + c.loss +
      tr(' · 損切り後の残枠 ',' · Budget after stop ') + c.remaining + ' USD'));
  }
  const [small, large] = report.candidates;
  if (large) {
    const difference = textAmount(decimal(large.loss) - decimal(small.loss));
    result.append(el('p',tr('上限候補で増える損失（小さい候補との差） ', 'Extra loss at the upper size vs. the smaller size ') + difference + ' USD'));
  }
  if (picked?.quantity) {
    const reason = !large ? tr('刻みを満たす候補はこの1件です。','Only one size meets the lot constraint.') :
      picked.id === 'small' ? tr('小さい候補は損切り時に残せる枠が大きくなります。','The smaller size preserves more of the budget at the stop.') :
      report.reason === 'liquidity' ? tr('往復可能な板の範囲で追加数量を最大にする候補です。','This maximizes added size within the stated two-way depth.') :
      tr('保有費用と手数料を含む損失枠で追加数量を最大にする候補です。','This maximizes added size within the loss budget after carry and fees.');
    result.append(el('p',reason + tr(' 損切り後の残枠 ', ' Budget after stop ') + picked.remaining + ' USD'));
  }
  result.append(el('small',tr('手数料と滑りは片道、保有費用は指定時間分を計上。板の変化、価格の飛び、費用の変動で損失が増える場合があります。',
    'Includes one-way fees and slippage and carry for the selected duration. Depth changes, gaps and variable costs can increase losses.')));
  return result;
}
export function mountSizeView({container, context, changed}) {
  const box=el('details'), grid=el('div'), controls={}, output=el('div'), info=el('p');
  box.id='size-candidates'; box.className='ai-comparison'; grid.className='lab-grid';
  box.append(el('summary',tr('損失枠から追加数量を比較','Compare sizes within a loss budget')),info,grid);
  for (const [key,name] of Object.entries(labels)) {
    const label=el('label',tr(...name)), field=controls[key]=el('input');
    field.inputMode='decimal'; field.autocomplete='off'; field.maxLength=62; field.name=key;
    label.append(field); grid.append(label);
  }
  const submit=el('button',tr('端末で候補を計算','Calculate candidates on device'));
  submit.type='button'; output.setAttribute('role','status');
  box.append(submit,output); container.after(box);
  let snapshot, lastScope;
  function reset() { snapshot=null; output.replaceChildren(); changed(); }
  function sync() {
    const c=context();
    const scope=c && JSON.stringify([c.market,c.side,c.mode,c.owner?.account]);
    if (scope !== lastScope) {
      for (const field of Object.values(controls)) field.value='';
      lastScope=scope;
    }
    if (snapshot && snapshot.key !== JSON.stringify(c)) reset();
    submit.disabled=!c;
    info.textContent=c ? c.market+' · '+c.side+tr(' · 基準 ', ' · Reference ')+(c.entry ?? '—')+tr(' · 損切 ', ' · Stop ')+c.stop+
      tr(' · 手数料 / 滑り ', ' · Fee / slippage ')+c.feeBps+' / '+c.slippageBps+' bps · '+
      tr('保有費用 ', 'Carry ')+c.carryBpsPerHour+tr(' bp/時 × ', ' bps/hour × ')+c.holdMinutes+tr(' 分 · ', ' min · ')+
      tr('現在の入力を使う線形USDの仮定です。AIを使う場合は類似取引の口座を選択し、追加AI設定でサイズを確認してください。',
        'Linear USD scenario using your assumptions. For AI, select a similar-trades account and review Size in the additional AI settings.') :
      tr('先に有効な試算を選んでください。','Choose a valid estimate first.');
  }
  function inputs() { return Object.fromEntries(Object.entries(controls).map(([k,v])=>[k,v.value.trim()])); }
  grid.oninput=reset;
  box.ontoggle=()=>{if(box.open) sync();else reset();};
  submit.onclick=e=>{
    if (!e.isTrusted) return;
    sync();
    const c=context();
    if (!c) return;
    const data=inputs(), report=sizeCandidates({...c,...data});
    snapshot={key:JSON.stringify(c),data:JSON.stringify(data),report};
    output.replaceChildren(sizeResult(report)); changed();
  };
  return {sync, clear() { for (const field of Object.values(controls)) field.value=''; reset(); }, evidence() {
    const c=context();
    if (!box.open || !snapshot || !c?.owner || JSON.stringify(c)!==snapshot.key || JSON.stringify(inputs())!==snapshot.data) return null;
    const report=snapshot.report, values=sizeEvidence(report,c.feeBps);
    if (!values) return null;
    return { owner:c.owner, revision:JSON.stringify([snapshot.key,snapshot.data]), report, values };
  }};
}
