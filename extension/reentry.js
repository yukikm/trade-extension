// Re-entry means a new position's first execution, not a submitted order.
// Only compare closed, strictly ordered lifecycles of the same instrument.
import { decimal, textAmount, numeric, positive, UNIT } from './decimal.js';
import { accountKey } from './similar-trades.js';
import { gmtradeBehavior, gmtradeBehaviorScope } from './gmtrade-behavior.js';

const nativeGM = p => p.native && p.venue === 'gmtrade';
const scope = p => JSON.stringify([accountKey(p), p.symbol, p.market ?? null,
  nativeGM(p) ? gmtradeBehaviorScope(p) : null]);
// The opening receipt identifies the entry even if the ledger later corrects its amounts.
export const entryKey = p => JSON.stringify([scope(p),p.id]);
const instant = t => Number.isSafeInteger(t) && t >= 0 && t <= 8.64e15;
function value(p, gm) {
  const first = p.events?.[0];
  if (first?.time !== p.openedAt || first.action !== '新規' || p.reversedFrom != null || p.previousOrderClose != null ||
      p.events.some(e => e.action === '増玉') || first.planId) return null;
  if (nativeGM(p)) return gm?.size && !gm.reason ? decimal(gm.size) * UNIT : null;
  if (p.native && p.venue === 'jupiter' && first.type === 'usdFill' && positive(first.sizeUsd))
    return decimal(first.sizeUsd)*UNIT;
  if (first.type !== 'fill' || !positive(first.quantity) || !positive(first.price)) return null;
  return decimal(first.quantity)*decimal(first.price);
}
const median2 = values => {
  const sorted = values.slice().sort((a,b)=>a<b?-1:a>b?1:0);
  return sorted[Math.floor((sorted.length-1)/2)] + sorted[Math.floor(sorted.length/2)];
};
const maxPrior = 21;
function observe(history,i) {
  const block = history.slice(Math.max(0,i-maxPrior),i+1);
  const current = block.at(-1), prior = block.at(-2);
  if (!current.size) return {reason:'split'};
  if (block.some((r,j) => r.ambiguous || (j && r.p.openedAt <= block[j-1].p.closedAt))) return {reason:'tie'};
  if (block.length < 7) return {reason:'short'};
  if (!prior.size || prior.net == null || prior.net === 0n) return {reason:'unknown'};
  const base = block.slice(1,-1).filter(r=>r.size && r.wait != null);
  if (base.length < 5) return {reason:'short'};
  const usual = median2(base.map(r=>r.size));
  const usualWait = median2(base.map(r=>BigInt(r.wait)));
  const ratio = 2n*current.size*UNIT / usual;
  const wait = current.wait;
  const win = prior.net > 0n;
  // Fixed amounts, planned splits and routine quick entries alone do not
  // trigger a prompt. Thresholds are descriptive, never a diagnosis.
  const larger = current.size > prior.size && current.size*4n >= usual*3n;
  const fast = BigInt(wait)*4n <= usualWait;
  const flag = larger && (win || fast);
  return {reason:null, flag, win, streak:prior.streak, wait, ratio:textAmount(ratio),
    usualWait:Number(usualWait)/2, count:base.length,
    start:base[0].p.openedAt, end:prior.p.closedAt,
    size:textAmount(current.size,60), usualSize:textAmount(usual*5n,61),
    values:{waiting_delta:textAmount((BigInt(wait)*2n-usualWait)*UNIT/2n),
      size_delta:textAmount(ratio-UNIT), closed_count:base.length}};
}

export function reentryObservations({positions,sample=positions,missing=false,planned=()=>false}) {
  const wanted = new Set(sample.map(entryKey));
  const observations = [], excluded={};
  for (const list of Map.groupBy(positions,scope).values()) {
    if (!list.some(p=>wanted.has(entryKey(p)))) continue;
    const gm = new Map();
    if (nativeGM(list[0])) {
      const groups = gmtradeBehavior({positions:list}).behavior;
      for (const {rows} of Object.values(groups))
        for (const {current} of rows) gm.set(current.position.id,current);
    }
    const history = list.map(p => {
      const net = nativeGM(p) ? gm.get(p.id)?.net : p.netExact;
      return {p,net:numeric(net) ? decimal(net) : null,size:planned(p) ? null : value(p,gm.get(p.id))};
    }).sort((a,b)=>a.p.openedAt-b.p.openedAt);
    const counts = new Map(), orders = new Map();
    for (const {p} of history) {
      counts.set(p.closedAt,(counts.get(p.closedAt)??0)+1);
      const key=p.events?.[0]?.orderId;
      if (key) orders.set(key,(orders.get(key)??0)+1);
    }
    for (const [i,r] of history.entries()) {
      const {p}=r, previous=history[i-1];
      r.ambiguous=!instant(p.openedAt) || !instant(p.closedAt) || p.closedAt<=p.openedAt ||
        counts.get(p.closedAt)>1 || !p.account || !p.venue || !p.symbol;
      if (orders.get(p.events?.[0]?.orderId)>1) r.size=null;
      r.wait=previous ? p.openedAt-previous.p.closedAt : null;
      // Streaks extend beyond the median window, stopping at unknown or unordered results.
      r.streak=0;
      if (!r.ambiguous && r.net != null && r.net!==0n) {
        const continues=previous?.streak && r.wait>0 && (previous.net>0n)===(r.net>0n);
        r.streak=continues ? previous.streak+1 : 1;
      }
      if (!wanted.has(entryKey(p))) continue;
      const review=missing ? {reason:'gap'} : observe(history,i);
      if (review.reason) excluded[review.reason]=(excluded[review.reason]??0)+1;
      else observations.push({...review,position:p});
    }
  }
  observations.sort((a,b)=>b.position.openedAt-a.position.openedAt);
  return {observations,excluded};
}

// Aggregate only observations already in the selected review sample and
// instrument. Rows with a single prior win/loss do not count as a streak.
export function streakChanges(observations,position) {
  const reference=scope(position);
  const same=observations.filter(r=>r.streak>=2 && scope(r.position)===reference);
  return [false,true].map(win=>{
    const rows=same.filter(r=>r.win===win);
    if (!rows.length) return {win,count:0};
    const n=BigInt(rows.length);
    const delta=rows.reduce((sum,r)=>sum+decimal(r.values.waiting_delta),0n);
    const ratio=rows.reduce((sum,r)=>sum+decimal(r.ratio),0n);
    return {win,count:rows.length,waitChange:Number(textAmount(delta/n)),relativeSize:textAmount(ratio/n)};
  });
}

export const hypothesisFor = r => r.win ? 'afterWin' : 'afterLoss';
export function feedbackStats(records, hypotheses) {
  const valid = records.filter(r=>hypotheses.has(r.id) && hypotheses.get(r.id)===r.hypothesis);
  const yes = valid.filter(r=>r.answer==='yes').length;
  const no = valid.filter(r=>r.answer==='no').length;
  return {yes,no,skip:valid.filter(r=>r.answer==='skip').length,rate:yes+no ? no/(yes+no) : null};
}

export const feedbackKey = ({venue,account}) => 'perp-atlas/reentry/' + JSON.stringify([venue,account]);
export function changeFeedback(records, id, answer, hypothesis) {
  if (!['yes','no','skip',null].includes(answer) || !/^[0-9a-f]{64}$/.test(id) ||
      (answer!==null && !['afterWin','afterLoss'].includes(hypothesis))) throw Error('invalid_feedback');
  const other = records.filter(r=>r.id!==id);
  return answer===null ? other : [{id,answer,hypothesis},...other].slice(0,100);
}
