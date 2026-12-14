import { confirmAction } from './confirm-action.js';
import { tr } from './i18n.js';
import { el, table, button, choice } from './review-elements.js';
import { accountWrite, readAccountFence } from './account-erasure.js';
import { changeFeedback, entryKey, feedbackKey, feedbackStats, hypothesisFor, reentryObservations, streakChanges } from './reentry.js';

const sources = new WeakMap();
const notify = () => window.dispatchEvent(new Event('perp-behavior-changed'));
const date = t => new Date(t).toISOString().slice(0,19).replace('T',' ');
const duration = n => (n/60000).toFixed(2) + tr('分', ' min');
const ratio = r => Number(r).toFixed(2) + '×';
export function readBehaviorEvidence() {
  const nodes = document.querySelectorAll('details[data-reentry][open]');
  if (nodes.length!==1 || nodes[0].closest('[hidden]')) return null;
  return sources.get(nodes[0]) ?? null;
}
async function digest(value) {
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
}

export function behaviorReview({positions,sample,selected,demo,revision,planned,missing=false,feedbackPositions=()=>positions}) {
  const root=el('details',null,'review-help');
  root.dataset.reentry='';
  root.append(el('summary',tr('再注文の間隔と増額を振り返る','Review re-entry timing and larger trades')));
  let rendered=false;
  root.addEventListener('toggle',()=>{
    if (root.open && !rendered) { rendered=true; build(); }
    notify();
  });
  function build() {
    const {observations,excluded}=reentryObservations({positions,sample,planned,missing});
    const flags=observations.filter(r=>r.flag);
    const count = Object.values(excluded).reduce((a,b)=>a+b,0);
    root.append(el('p',tr('観測事実 · 同一口座・市場の決済から次の初回約定までを比較。発注時刻は推定しません。',
      'Observations · Time from close to the next opening fill on the same account and market. Order placement times are unknown.')),
      el('p',tr('比較可能 ','Comparable ')+observations.length+tr(' · 確認候補 ',' · Prompts ')+flags.length+
      tr(' · 保留（履歴不足・同時刻・分割など） ',' · Unresolved (short history, ties, splits) ')+count));
    if (!observations.length) {
      root.append(el('small',tr('連続した決済履歴と比較用の再注文が5件以上必要です。','Requires ordered settlements and at least five prior comparable re-entries.')));
      return;
    }
    const entries=flags.length ? flags : observations;
    const initial=entries.find(r=>r.position.id===selected) ?? entries[0];
    const key=feedbackKey(initial.position);
    const scope={venue:initial.position.venue,account:initial.position.account};
    const local=!demo && globalThis.chrome?.storage?.local;
    const body=el('div'), controls=el('div',null,'review-tools'), status=el('p','','review-status');
    status.setAttribute('role','status');
    let current=initial, version=0, group, generation, hypotheses;
    // The account rate must not change when selecting another prompt or filtering the table.
    async function accountHypotheses() {
      const {observations}=reentryObservations({positions:feedbackPositions(),planned});
      return new Map(await Promise.all(observations.filter(r=>r.flag).map(async r=>
        [await digest(entryKey(r.position)),hypothesisFor(r)])));
    }
    root.append(el('small',tr('通常値は直前最大20件の中央値。直前を上回り通常の1.5倍以上の元本で、損失後は間隔も通常の半分以下の場合のみ確認します。取引の休止には使いません。',
      'Typical values are medians of up to 20 previous entries. Prompts require a larger amount than the last entry and at least 1.5× typical size. After a loss, the interval must also be at most half the usual wait. This never pauses orders.')));
    controls.append(choice(tr('比較する入口（UTC）','Entry to review (UTC)'),
      entries.map((r,i)=>[String(i),date(r.position.openedAt)+' · '+r.position.symbol+' · '+r.position.side]),
      String(entries.indexOf(initial)),value=>{current=entries[Number(value)];void show();}));
    root.append(controls,body,status);
    const fence=local ? readAccountFence(scope).then(value=>({value}),()=>null) : null;
    async function show() {
      const own=++version;
      sources.delete(root); notify();
      status.textContent='';
      const r=current, p=r.position;
      body.replaceChildren(el('p',tr('比較対象の入口から直前決済まで ','Comparison window ')+
        date(r.start)+' – '+date(r.end)+' UTC · n='+r.count),
        table([tr('観測項目','Observation'),tr('今回','Entry'),tr('通常','Typical')],[
          [tr('再注文間隔','Re-entry interval'),duration(r.wait),duration(r.usualWait)],
          [tr('初回元本（USD）','Opening amount (USD)'),r.size+' · '+ratio(r.ratio),r.usualSize],
        ]),el('p',tr('直近の同一市場の連続決済 ','Prior consecutive results on this market ')+
          (r.win ? tr('利益 ','wins ') : tr('損失 ','losses '))+r.streak));
      body.append(table([tr('この市場・連続2回以上','Same market · 2+ in a row'),tr('対象数','Count'),
        tr('通常との平均間隔差','Mean interval change'),tr('通常元本比の平均','Mean size ratio')],
        streakChanges(observations,p).map(g=>[
          g.win?tr('連勝後','After wins'):tr('連敗後','After losses'),g.count,
          g.count ? duration(g.waitChange) : '—',g.count ? ratio(g.relativeSize) : '—',
        ])));
      if (!r.flag) {
        body.append(el('p',tr('確認条件に達していません。','No prompt threshold was met.')));
        return;
      }
      body.append(el('strong',r.win ?
        tr('仮説 · 利益の直後に、予定外にサイズを増やしましたか？','Hypothesis · Did you increase size beyond plan after a win?') :
        tr('仮説 · 損失を取り戻そうと再注文を急ぎましたか？','Hypothesis · Did you re-enter early to recover a loss?')),
        el('p',tr('動機は推定できません。回答は端末内にのみ、取引所・口座ごとに最新100件まで保持します。',
          'Only you can confirm your motive. The latest 100 answers per exchange account stay on this device.')));
      const entry=entryKey(p);
      const [id,evidenceRevision]=await Promise.all([
        digest(entry),
        digest(JSON.stringify([entry,p.openedAt,r.start,r.end,r.count,r.wait,r.usualWait,r.size,r.usualSize,r.win,r.streak])),
      ]);
      if (own!==version || !root.isConnected) return;
      if (!demo && revision) sources.set(root,{values:r.values,revision:evidenceRevision,behavior:{win:r.win,ratio:r.ratio,wait:r.wait,usualWait:r.usualWait},owner:{...scope,revision}});
      notify();
      if (!local) {
        status.textContent=tr('体験版または保存機能なし · 回答は保存しません。','Demo or unavailable storage · answers are not saved.');
        return;
      }
      try {
        const [snapshot, saved] = await Promise.all([fence,local.get(key)]);
        if (own!==version || !root.isConnected) return;
        if (!snapshot) throw Error();
        generation=snapshot.value;
        group=saved[key] ?? {records:[],revision:null};
        const prompts=group.records.length ? await (hypotheses ??= accountHypotheses()) : new Map();
        if (own!==version || !root.isConnected) return;
        drawAnswers(id,hypothesisFor(r),prompts);
      } catch { if (own===version) fail(); }
    }
    function fail() {
      status.textContent=tr('回答を読み書きできません。レビューを開き直してください。','Could not access answers. Reopen Trade review.');
    }
    function drawAnswers(id,hypothesis,prompts) {
      const {records}=group, saved=records.find(r=>r.id===id);
      const changed=saved && saved.hypothesis!==hypothesis;
      const answer=changed ? null : saved?.answer;
      const stats=feedbackStats(records,prompts);
      if (changed) body.append(el('p',tr(
        '以前の回答は別の仮説に対するため、集計から除いています。回答すると以前の回答を置き換えます。',
        'The earlier answer was for a different hypothesis. It is excluded from the totals. Answering replaces it.')));
      const tools=el('div',null,'review-tools');
      const own=version, expected=group.revision;
      async function save(value) {
        if (own!==version || !root.isConnected) return;
        tools.querySelectorAll('button').forEach(b=>b.disabled=true);
        try {
          await accountWrite(scope,generation,()=>navigator.locks.request(key,async()=>{
            const actual=(await local.get(key))[key]?.revision ?? null;
            if (actual!==expected || own!==version || !root.isConnected) throw Error();
            const next=value==='clear' ? [] : changeFeedback(records,id,value,hypothesis);
            if (next.length) await local.set({[key]:{records:next,revision:crypto.randomUUID()}});
            else await local.remove(key);
          }));
          if (own===version) await show();
        } catch { if (own===version) fail(); }
      }
      for (const [value,label] of [['yes',tr('該当','Applies')],['no',tr('違う','Does not apply')],['skip',tr('回答しない','Prefer not to answer')]]) {
        const b=button(label,event=>{ if(event.isTrusted) void save(value); });
        b.setAttribute('aria-pressed',String(value===answer));
        tools.append(b);
      }
      if (saved) tools.append(button(changed ? tr('以前の回答を削除','Delete previous answer') :
        tr('この回答を削除','Delete this answer'),e=>{if(e.isTrusted) void save(null);}));
      if (records.length) tools.append(button(tr('この口座の回答を全削除','Clear this account’s answers'),async e=>{
        if(e.isTrusted && await confirmAction(tr('この取引所・口座の全回答を削除しますか？','Delete all answers for this exchange account?'))) void save('clear');
      }));
      body.append(tools, el('p',tr('この口座の自己評価 · 誤警告率（違う／該当または違う） ',
        'Self-reported false alerts on this account (no / yes or no) ')+stats.no+'/'+(stats.yes+stats.no)+' · '+
        (stats.rate==null?'—':(stats.rate*100).toFixed(1)+'%')+tr(' · 回答しない ',' · Skipped ')+stats.skip));
    }
    void show();
  }
  return root;
}
