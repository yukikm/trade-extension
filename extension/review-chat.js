// A journal question is scoped to one selected, closed position and one
// verified exit scenario. Never reuse personal trade counts as public evidence.
import {tr} from './i18n.js';
import {decimal,numeric} from './decimal.js';
import {reproducePlan} from './plan-evidence.js';
import {getPlan} from './storage.js';
import {planForDisplay} from './plan-labels.js';
import {historyRevisionKey,journalBaseline,storedHistory} from './review-history.js';
import {mountEvidenceChat} from './evidence-chat-ui.js';
import {choice,el} from './review-elements.js';

const sources = new WeakMap(), sessions = new WeakMap();

// The same report and DOM nodes are used both for the original table and
// for the question. A plan with a pending allocation has no eligible rows.
export function registerReviewChat(section,plan,report,actual,table,archive) {
  if (report.reason || report.allocation?.pending?.length || plan.example || plan.mode!=='live') return;
  const items=sources.get(section) ?? [];
  for (const [i,row] of report.scenarios.entries()) {
    const {planned,actual:net,delta}=row.net;
    if (![planned,net,delta].every(numeric) || decimal(net)-decimal(planned)!==decimal(delta)) continue;
    const cell=table.querySelector('tbody')?.rows[i]?.cells[5];
    if (!cell) continue;
    items.push({plan,row,targets:{plan_delta:cell,history_net:actual,sample_count:archive}});
  }
  sources.set(section,items);
}

export function readReviewChat(container) {
  return sessions.get(container)?.read() ?? null;
}
export function closeReviewChat(container) {
  sessions.get(container)?.close();
}

export function mountReviewChat(container,{detail,position,file,asOf,current,preview}) {
  closeReviewChat(container);
  const section=detail?.querySelector('.review-comparison');
  if (!section || !Number.isSafeInteger(position.closedAt) || position.closedAt>asOf) return;
  const {venue,account,openedAt,closedAt,symbol}=position;
  const baseline=journalBaseline(file,venue,account);
  const choices=(sources.get(section) ?? []).filter(({plan})=>
    plan.venue===venue && plan.account===account && (plan.subaccount??null)===(position.subaccount??null) &&
    plan.side===position.side && plan.symbol===symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/,'') &&
    Number.isSafeInteger(plan.time) && plan.time<=closedAt && !position.cashHold);
  const root=el('div',null,'review-chat');
  const note=el('p');
  note.setAttribute('role','status');
  const host=el('div');
  const entries=[['',tr('照合した計画を選択','Choose a matched plan')]];
  for (const [i,{plan,row}] of choices.entries()) entries.push([String(i),
    new Date(plan.time).toISOString()+' · '+(row.key==='takeProfit'?tr('利確','Take profit'):tr('損切','Stop loss'))+' · '+(i+1)]);
  const select=choice(tr('質問する計画と出口','Plan and exit for questions'),entries,'',choose);
  select.hidden=!choices.length;
  root.append(select,note,host);
  section.append(root);
  let selected=null, source=null, generation=0, eligible=false;
  const lifetime=new AbortController();
  const missing=tr('同じ口座で照合済みの計画と確定純損益が必要です。','A matched plan and settled P&L from the same account are required.');
  const scope={market:venue+' / '+symbol,from:openedAt,to:closedAt,asOf};
  const linked=()=>{
    try {
      return !!baseline && root.isConnected && !root.closest('[hidden]') && current() &&
        localStorage.getItem(historyRevisionKey)===JSON.stringify(file.revision) &&
        journalBaseline(storedHistory(),venue,account)===baseline;
    } catch { return false; }
  };
  function read() {
    if (!linked()) return null;
    return source ?? {...scope,matched:false,values:{}};
  }
  function open(key) {
    const target=selected?.targets[key];
    if (!source || !linked() || !target?.isConnected) return false;
    if (key==='sample_count') target.open=true;
    target.tabIndex=-1;
    target.focus({preventScroll:true});
    target.scrollIntoView({block:'center',inline:'nearest'});
    return true;
  }
  const dispose=mountEvidenceChat(host,{read,open,preview,setEligible:value=>{eligible=value;}});
  const session={
    read() {
      return eligible && source?.values.sample_count>0 && host.querySelector('details')?.open && linked() ? source : null;
    },
    close() {
      generation++; selected=source=null;
      lifetime.abort(); dispose(); root.remove();
      if (sessions.get(container)===session) sessions.delete(container);
    },
  };
  sessions.set(container,session);
  for(const name of ['perp-plans-changed','perp-account-erasing','pagehide'])
    window.addEventListener(name,session.close,{signal:lifetime.signal});
  note.textContent=choices.length && baseline ? tr('計画と出口を選ぶと、保存した比較を検算します。','Select an exit to recheck the saved comparison.') : missing;
  async function choose(index) {
    const ticket=++generation;
    selected=source=null;
    eligible=false;
    const box=host.querySelector('details');
    if (box) box.open=false;
    const entry=index==='' ? null : choices[Number(index)];
    if (!entry || !linked()) {note.textContent=missing;return;}
    note.textContent=tr('保存記録を照合中…','Checking stored evidence…');
    const {plan,row}=entry;
    try {
      const saved=await getPlan(plan.id);
      // Re-read the immutable plan. Do not join a stale view to a changed ID,
      // account or price assumption just because the summary still looks alike.
      if (!saved || JSON.stringify(planForDisplay(saved))!==JSON.stringify(plan)) throw Error('stale');
      const result=await reproducePlan(saved);
      if (ticket!==generation || !linked()) return;
      const n=result.original?.evaluated;
      const checked=result.state==='matched' && result.market?.mode==='live' && result.market.exchange===venue &&
        result.market.symbol===plan.symbol && Number.isSafeInteger(saved.reproduction.asOf) && saved.reproduction.asOf<=plan.time &&
        Number.isSafeInteger(n) && n>0 && n===result.original?.cases?.length;
      selected=entry;
      source={...scope,owner:{venue,account,revision:baseline},
        revision:JSON.stringify([file.revision,position.id,plan.id,row.key,saved.reproduction?.result?.sha256]),
        openEvidence:key=>ticket===generation && selected===entry && !!session.read() && open(key),
        values:{plan_delta:row.net.delta,history_net:row.net.actual,sample_count:checked?n:null}};
      note.textContent=checked ? tr('保存時の公開標本と決済実績を照合しました。','Saved public sample and settlement verified.') :
        tr('公開標本は再現できません。計画差と決済実績は端末で確認できます。','Public sample unavailable. Plan difference and settlement remain local.');
    } catch {
      if (ticket===generation && linked()) note.textContent=missing;
    }
  }
}
