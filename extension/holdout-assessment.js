// Evaluate a declared, frozen rule against independent, time-stamped evidence.
// Unfilled orders have a net only when their terminal quantity and costs agree.
import { decimal, numeric, textAmount, UNIT } from './decimal.js';
import { parseOrderWindows, orderWindowOutcome } from './execution-orders.js';
import { database } from './storage.js';
import { tr } from './i18n.js';
import { isMarketSymbol } from './markets.js';
import { knownSpotSeries, validSpotMarket } from './spot-series.js';

const BAR = 300_000, HOUR = 3_600_000, OFFSET = 4 * BAR;
export const maxAssessmentBytes = 8 * 1024 * 1024;
const instant = x => Number.isSafeInteger(x) && x >= 0 && x <= 8.64e15;
const label = x => typeof x === 'string' && x.trim() === x && x.length > 0 && x.length <= 120 &&
  !/[<>\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(x);
const value = x => typeof x === 'string' && /^\d{1,32}(?:\.\d{1,30})?$/.test(x) && decimal(x,{exact:true}) != null;
const pair = x => Array.isArray(x) && x.length === 2 && x.every(value);
function requireValue(x) {
  if (!x) throw Error(tr('固定ルールの版・対象・期間・基準と時点別資料を確認してください。','Check the frozen rule version, scope, periods, thresholds and evidence.'));
}
function fields(o,keys) {
  requireValue(o && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length &&
    keys.every(k=>Object.hasOwn(o,k)));
}

const ruleKeys = ['id','source','venue','symbol','side','notionals','thresholdPct','holdMinutes','trainingFrom','frozenAt',
  'evaluationFrom','evaluationSplit','evaluationTo','validUntil','minCount','maxMissingPct','maxGapUsd'];
// Canonicalize fields before comparing an independently uploaded registration
// and evidence file. The series ID identifies the USD series, not the native
// USDC counter-token of the registered pool.
function seriesTerms(s, symbol) {
  const keys=['symbol','market','network','pool','base','counter','priceKind','quote','intervalMs','seriesId','version'];
  fields(s,keys);
  const expected=knownSpotSeries[symbol];
  requireValue(s.symbol===symbol && validSpotMarket(symbol,s.market) && s.priceKind==='spot' &&
    s.quote==='USD' && s.intervalMs===BAR && s.seriesId===s.market+':spot:usd:5m' && s.version==='1');
  if (expected) requireValue(s.network===expected.network && s.pool===expected.pool &&
    s.base===expected.token && s.counter===expected.counter);
  else {
    // A discovered pool has to be frozen with both token identities before
    // the evaluation. The uploaded evidence must match those exact terms.
    requireValue([s.network,s.pool,s.base,s.counter].every(label) && !s.network.includes(':') &&
      s.market==='gt:'+symbol+':'+s.network+':'+s.pool && s.base!==s.counter &&
      [s.base,s.counter].every(id=>/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,119}$/.test(id)));
  }
  return Object.fromEntries(keys.map(k=>[k,s[k]]));
}
function readRule(r,version) {
  const keys=version===2?[...ruleKeys,'spotSeries','orderSource','settlementSource']:ruleKeys;
  fields(r,keys);
  requireValue([r.id,r.source].every(label) && isMarketSymbol(r.symbol) &&
    ['bulk','pacifica','phoenix'].includes(r.venue) && ['long','short'].includes(r.side) &&
    pair(r.notionals) && r.notionals.every(x=>decimal(x)>0n) && (version===1 || decimal(r.notionals[0])!==decimal(r.notionals[1])) && pair(r.maxGapUsd) &&
    value(r.thresholdPct) && decimal(r.thresholdPct) <= 100n*UNIT &&
    Number.isSafeInteger(r.holdMinutes) && r.holdMinutes >= 5 && r.holdMinutes % 5 === 0 && r.holdMinutes <= 1440 &&
    [r.trainingFrom,r.frozenAt,r.evaluationFrom,r.evaluationSplit,r.evaluationTo,r.validUntil].every(instant) &&
    r.trainingFrom < r.frozenAt && r.frozenAt <= r.evaluationFrom && r.evaluationFrom < r.evaluationSplit &&
    r.evaluationSplit < r.evaluationTo && r.evaluationTo < r.validUntil && r.evaluationTo-r.trainingFrom <= 10000*HOUR &&
    Number.isSafeInteger(r.minCount) && r.minCount >= 2 && r.minCount <= 10000 &&
    value(r.maxMissingPct) && decimal(r.maxMissingPct) <= 100n*UNIT);
  const rule=Object.fromEntries(keys.map(k=>[k,r[k]]));
  if (version===2) {
    requireValue(label(r.orderSource) && label(r.settlementSource));
    rule.spotSeries=seriesTerms(r.spotSeries,r.symbol);
  }
  return rule;
}
function readJson(text) {
  requireValue(typeof text === 'string' && text.length <= maxAssessmentBytes && new TextEncoder().encode(text).length <= maxAssessmentBytes);
  return JSON.parse(text);
}
export function parseAssessmentBundle(text) {
  const raw=readJson(text), current=raw.version===2;
  requireValue(current || raw.version===1);
  fields(raw,['version','dataset','spotSource','rule','spot','orders',...(current?['settlements']:[])]);
  const rule=readRule(raw.rule,raw.version), r=rule, importedAt=Date.now();
  requireValue(label(raw.dataset) && Array.isArray(raw.spot) && raw.spot.length<=120000);
  if (current) requireValue(JSON.stringify(seriesTerms(raw.spotSource,r.symbol))===JSON.stringify(r.spotSeries) &&
    raw.orders.source===r.orderSource);
  else requireValue(label(raw.spotSource));
  const orders = parseOrderWindows(raw.orders,r.venue,r.symbol);
  requireValue(orders.side === r.side);
  if (current) for (const window of orders.windows.values())
    for (const order of window.orders.values()) requireValue(order.knownAt<=importedAt);
  const closes=new Map(), revisions=new Map();
  // Process by availability so a later contradiction of an immutable revision
  // cannot change the price an earlier decision was permitted to use.
  for (const bar of raw.spot.toSorted((a,b)=>a?.availableAt-b?.availableAt)) {
    fields(bar,['time','availableAt','basis','close',...(current?['seriesId','version','revision','endAt','observedAt','publishedAt']:[])]);
    if (current) requireValue(bar.seriesId===r.spotSeries.seriesId && bar.version===r.spotSeries.version &&
      label(bar.revision) && bar.endAt===bar.time+BAR && instant(bar.observedAt) && bar.observedAt>=bar.availableAt && bar.observedAt<=importedAt &&
      (bar.basis==='observed' ? bar.observedAt===bar.availableAt && bar.publishedAt===null :
        instant(bar.publishedAt) && bar.publishedAt===bar.availableAt));
    requireValue(instant(bar.time) && bar.time % BAR === 0 && instant(bar.availableAt) && bar.availableAt >= bar.time+BAR &&
      ['observed','published'].includes(bar.basis) && value(bar.close) && decimal(bar.close)>0n);
    if (!closes.has(bar.time)) closes.set(bar.time,new Map());
    const versions = closes.get(bar.time), amount = decimal(bar.close);
    let close=amount;
    if (current) {
      const key=bar.time+'/'+bar.revision;
      if (revisions.has(key) && revisions.get(key)!==amount) close=null;
      revisions.set(key,close);
    }
    if (versions.has(bar.availableAt) && versions.get(bar.availableAt)!==close) close=null;
    versions.set(bar.availableAt,close);
  }
  const settlements=new Map();
  if (current) {
    requireValue(Array.isArray(raw.settlements) && raw.settlements.length<=20000);
    const ids=new Set();
    for (const receipt of raw.settlements) {
      fields(receipt,['positionRef','venue','symbol','side','entryTime','notionalUsd','source','knownAt','fills']);
      requireValue(label(receipt.positionRef) && !ids.has(receipt.positionRef) && receipt.venue===r.venue &&
        receipt.symbol===r.symbol && receipt.side===r.side && receipt.source===r.settlementSource &&
        instant(receipt.entryTime) && receipt.entryTime%BAR===0 && instant(receipt.knownAt) &&
        value(receipt.notionalUsd) && receipt.knownAt<=importedAt && Array.isArray(receipt.fills));
      const key=receipt.entryTime+'/'+decimal(receipt.notionalUsd);
      requireValue(!settlements.has(key));
      ids.add(receipt.positionRef);
      for (const fill of receipt.fills) {
        fields(fill,['phase','at','price','quantity','quoteUsd','before','after','sequence']);
        requireValue(['entry','exit','liquidation'].includes(fill.phase) && instant(fill.at) &&
          fill.at<=receipt.knownAt && instant(fill.sequence) && [fill.price,fill.quantity,fill.before,fill.after].every(value) &&
          decimal(fill.price)>0n && decimal(fill.quantity)>0n && (fill.quoteUsd===null || value(fill.quoteUsd) && decimal(fill.quoteUsd)>0n));
      }
      settlements.set(key,receipt);
    }
  }
  return {rule,dataset:raw.dataset,spotSource:current?r.spotSeries.seriesId+' v'+r.spotSeries.version:raw.spotSource,
    orders,closes,settlements,version:raw.version};
}

// A position-linked receipt independently corroborates every entry and exit
// actually taken from the simulated liquidity. Its consecutive position-event
// sequence and balances must span a flat-to-flat lifecycle for this order.
function confirmedSettlement(receipt, fills, cutoff) {
  if (!receipt || receipt.knownAt>cutoff || receipt.fills.length!==fills.length || !fills.length) return false;
  let balance=0n;
  for (const [i,expected] of fills.entries()) {
    const f=receipt.fills[i];
    if (f.phase!==expected.phase || f.at!==expected.at || decimal(f.price)!==expected.price ||
        decimal(f.quantity)!==expected.quantity || (f.quoteUsd===null?null:decimal(f.quoteUsd))!==expected.quoteUsd ||
        decimal(f.before)!==balance || (i && f.sequence!==receipt.fills[i-1].sequence+1)) return false;
    balance+=f.phase==='entry'?expected.quantity:-expected.quantity;
    if (balance<0n || decimal(f.after)!==balance || (!balance && i<fills.length-1)) return false;
  }
  return balance===0n;
}

export function assessmentReason(key) {
  const reasons = {
    registration:['事前登録を確認できないため参考成績','Historical reference only · no verified advance registration'],
    settlement:['保有から実決済までの照合不足','Position continuity or actual settlement unverified'],
    scope:['固定ルールの適用範囲外','Outside the frozen rule scope'], period:['独立評価期間が未完了または適用期限外','Evaluation incomplete or rule expired'],
    training:['調整期間の共通件数なし','No verified training sample'], sample:['独立評価の共通件数不足','Insufficient matched evaluation sample'],
    coverage:['欠損率が基準を超過','Missing share exceeds limit'], split:['評価区間の共通件数なし','Empty evaluation interval'],
    gap:['評価区間の平均差が基準を超過','Mean spread across evaluation intervals exceeds limit'],
    spot:['判定時点の現物足なし','Missing spot evidence at decision'], order_missing:['注文・サイズの資料不足','Missing order or size evidence'],
    boundary:['区間末に結果または費用が未確定','Outcome or fees unresolved at interval end'], order_fees:['費用不明','Unknown fees'],
    order_fx:['時点換算不明','Unknown conversion'], order_exit:['決済流動性不足','Insufficient exit liquidity'],
    order_budget:['成立代金が指定元本を超過','Fill exceeds budget'], order_terminal:['成立数量未確定','Unverified terminal fill'],
    order_reference:['出口条件未確定','Unverified exit rule'], order_type:['注文条件の不一致','Order terms differ'],
    range:['表示可能な金額の範囲外','Amount outside display range'],
  };
  return reasons[key] ? tr(...reasons[key]) : key;
}

const mean = amounts => amounts.length ? textAmount(amounts.reduce((sum,x)=>sum+x,0n)/BigInt(amounts.length)) : null;
function summary(rows,index,notional) {
  const amounts = rows.map(row=>decimal(row.net[index])).sort((a,b)=>a<b ? -1 : a>b ? 1 : 0);
  const wins = amounts.filter(n=>n>0n), losses = amounts.filter(n=>n<0n), bottom = amounts.slice(0,Math.ceil(rows.length/10));
  return {notional,count:rows.length,wins:wins.length,losses:losses.length,bottomCount:bottom.length,
    mean:mean(amounts),winMean:mean(wins),lossMean:mean(losses),bottomMean:mean(bottom),gapUsd:null};
}
function closeAt(bundle,time,decision) {
  let newest=-1, close=null;
  for (const [at,x] of bundle.closes.get(time) ?? []) {
    if (at <= decision && at > newest) { newest=at; close=x; }
  }
  return close;
}
function sample(bundle,from,to,asOf) {
  const {rule:r,orders} = bundle, rows=[], exclusions={};
  let unknown=0, signals=0;
  const sizes=r.notionals.map(n=>decimal(n)), sign=r.side==='long'?1n:-1n;
  const limit=Math.min(to-1,asOf);
  for (let time=Math.ceil((from-OFFSET)/HOUR)*HOUR+OFFSET; time<to && time<=asOf; time+=HOUR) {
    const closes=Array.from({length:4},(_,i)=>closeAt(bundle,time-(i+1)*BAR,time));
    if (closes.some(x=>x==null)) { unknown++; exclusions.spot=(exclusions.spot??0)+1; continue; }
    if (sign*(closes[0]-closes[3])*100n*UNIT < decimal(r.thresholdPct)*closes[3]) continue;
    signals++;
    const entryTime=time+BAR, exitTime=entryTime+r.holdMinutes*60_000;
    const window=orders.windows.get(entryTime);
    const results=sizes.map(size=>{
      const order=window?.orders.get(size);
      if (order && order.type!=='market') return {error:'order_type'};
      const fills=[];
      const result=orderWindowOutcome(orders,{entryTime,exitTime},size,sign>0n,limit,fill=>fills.push(fill));
      if (!result.error && bundle.version===2) {
        const receipt=bundle.settlements.get(entryTime+'/'+size);
        if (receipt && receipt.knownAt>limit) return {error:'boundary'};
        if (fills.length ? !confirmedSettlement(receipt,fills,limit) : receipt?.fills.length)
          return {error:'settlement'};
      }
      if (result.error) return result;
      // feeCashUsd is complete by knownAt. A later confirmation is an upper
      // bound on posting time, so it cannot prove a same-day receipt earlier.
      const rates = new Map();
      for (const fill of fills) if (fill.phase === 'exit' && orders.quote !== 'USD')
        rates.set(fill.at + '/' + fill.quoteUsd,[fill.at,textAmount(fill.quoteUsd)]);
      return {...result,cashBy:Math.max(result.settledAt,order.knownAt),cash:{
        currency:orders.quote,gross:result.detail.grossNative,grossUsd:result.detail.grossUsd,feeUsd:result.detail.feeCashUsd,
        state:result.detail.state,fx:orders.quote === 'USD' ? 'reported-usd' : 'settlement',rates:[...rates.values()]}};
    });
    const reasons=results.map(x=>x.error==='order_pending'?'boundary':x.error??null);
    if (reasons.some(Boolean)) {
      for (const reason of new Set(reasons.filter(Boolean))) exclusions[reason]=(exclusions[reason]??0)+1;
      rows.push({time,entryTime,exitTime,reasons,net:results.map(x=>x.error?null:textAmount(x.net))});
    } else rows.push({time,entryTime,exitTime,net:results.map(x=>textAmount(x.net)),
      cashBy:results.map(x=>x.cashBy),cash:results.map(x=>x.cash)});
  }
  const matched=rows.filter(x=>!x.reasons);
  return {from,to,unknown,signals,universe:unknown+signals,count:matched.length,exclusions,rows,
    sizes:sizes.map((_,i)=>summary(matched,i,r.notionals[i]))};
}

export function assessBundle(bundle,context) {
  const {rule:r}=bundle, {asOf}=context;
  const reasons=[], result={version:1,rule:r,dataset:bundle.dataset,spotSource:bundle.spotSource,orderSource:bundle.orders.source,
    digest:bundle.digest??null,asOf,status:'held',reasons,count:0,universe:0,exclusions:{},sizes:[],periods:[]};
  if (context.mode!=='live' || !instant(asOf) || context.venue!==r.venue || context.symbol!==r.symbol || context.side!==r.side ||
      (context.orderType??'market')!=='market' || (context.signalMode??'threshold')!=='threshold' || (context.exitMode??'time')!=='time' ||
      context.holdMinutes!==r.holdMinutes || !numeric(context.thresholdPct) || decimal(context.thresholdPct)!==decimal(r.thresholdPct) ||
      ![context.notional,context.compareNotional].every((n,i)=>numeric(n) && decimal(n,{exact:true})===decimal(r.notionals[i]))) {
    reasons.push('scope'); return result;
  }
  const registration=bundle.registration;
  const verified=bundle.version===2 && instant(registration?.registeredAt) &&
    registration.registeredAt<r.evaluationFrom && registration.terms===JSON.stringify(r) && registration.registeredAt<=asOf;
  result.registeredAt=verified?registration.registeredAt:null;
  if (!verified) reasons.push('registration');
  if (asOf<r.evaluationTo || asOf>=r.validUntil) reasons.push('period');
  const training=sample(bundle,r.trainingFrom,r.frozenAt,asOf);
  // Training is evaluated at freeze time. Later receipts and later revisions
  // cannot supply a completed training outcome.
  result.training={from:training.from,to:training.to,count:training.count,universe:training.universe,
    exclusions:training.exclusions,sizes:training.sizes};
  if (!training.count) reasons.push('training');
  const periods=[sample(bundle,r.evaluationFrom,r.evaluationSplit,asOf),sample(bundle,r.evaluationSplit,r.evaluationTo,asOf)];
  result.periods=periods;
  for (const p of periods) {
    result.count+=p.count; result.universe+=p.universe;
    for (const [key,n] of Object.entries(p.exclusions)) result.exclusions[key]=(result.exclusions[key]??0)+n;
  }
  if (result.count<r.minCount) reasons.push('sample');
  if (!result.universe || BigInt(result.universe-result.count)*100n*UNIT > BigInt(result.universe)*decimal(r.maxMissingPct)) reasons.push('coverage');
  if (periods.some(p=>!p.count)) reasons.push('split');
  const rows=periods.flatMap(p=>p.rows.filter(row=>!row.reasons));
  result.sizes=r.notionals.map((size,i)=>{
    const s=summary(rows,i,size);
    if (periods.every(p=>p.count)) {
      const totals=periods.map(p=>p.rows.reduce((sum,row)=>row.reasons?sum:sum+decimal(row.net[i]),0n));
      const n=periods.map(p=>BigInt(p.count)), v=totals[0]*n[1]-totals[1]*n[0], distance=v<0n?-v:v;
      s.gapUsd=textAmount(distance/(n[0]*n[1]));
      if (distance>decimal(r.maxGapUsd[i])*n[0]*n[1] && !reasons.includes('gap')) reasons.push('gap');
    }
    if ([s.mean,s.bottomMean,s.winMean,s.lossMean,s.gapUsd].some(v=>v!=null && !numeric(v)) && !reasons.includes('range')) reasons.push('range');
    return s;
  });
  if (!reasons.length) result.status='eligible';
  return result;
}

const activeKey=(venue,symbol)=>['activeAssessment',venue,symbol];
function recordRule(db,rule,active) {
  const terms=JSON.stringify(rule);
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('journalMeta','readwrite'), store=tx.objectStore('journalMeta');
    const key=['assessmentRule',rule.venue,rule.symbol,rule.id], read=store.get(key);
    let failure, registration=null;
    read.onsuccess=()=>{
      const old=read.result, previous=typeof old==='string'?old:old?.terms;
      const now=Date.now();
      if (previous && previous!==terms)
        failure=Error(tr('このルール版の固定条件と一致しません。','The frozen terms differ for this rule version.'));
      else if (!active && now>=rule.evaluationFrom)
        failure=Error(tr('独立評価開始前に登録してください。過去の資料は参考成績として読み込めます。',
          'Register before evaluation begins. Historical evidence can be loaded as a reference.'));
      if (failure) { tx.abort(); return; }
      // Legacy string records did not timestamp registration. Importing a
      // backdated bundle is never equivalent to registering before evaluation.
      const registeredAt=old?.registeredAt ?? (active ? null : now);
      const record={terms,registeredAt};
      store.put(record,key);
      if (registeredAt!==null) registration=record;
      if (active) store.put({...active,registration},activeKey(rule.venue,rule.symbol));
    };
    tx.oncomplete=()=>resolve(registration);
    tx.onabort=()=>reject(failure??tx.error);
  });
}
export async function registerAssessmentRule(text,scope) {
  const raw=readJson(text);
  fields(raw,['version','rule']);
  requireValue(raw.version===2);
  const rule=readRule(raw.rule,2);
  requireValue(rule.venue===scope.venue && rule.symbol===scope.symbol);
  return recordRule(await database(),rule,null);
}
export async function installAssessment(text) {
  const bundle=parseAssessmentBundle(text);
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(text));
  const digest=Array.from(new Uint8Array(bytes),b=>b.toString(16).padStart(2,'0')).join('');
  const registration=await recordRule(await database(),bundle.rule,{text,digest});
  return {...bundle,digest,registration};
}
export async function readAssessment(venue,symbol) {
  const db=await database();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('journalMeta'), req=tx.objectStore('journalMeta').get(activeKey(venue,symbol));
    tx.oncomplete=()=>resolve(req.result??null);
    tx.onabort=()=>reject(tx.error);
  });
}
export async function removeAssessment(venue,symbol) {
  const db=await database();
  return new Promise((resolve,reject)=>{
    const tx=db.transaction('journalMeta','readwrite');
    tx.objectStore('journalMeta').delete(activeKey(venue,symbol));
    tx.oncomplete=resolve; tx.onabort=()=>reject(tx.error);
  });
}
export async function activeAssessment(context) {
  if (context.mode!=='live' || !['bulk','pacifica','phoenix'].includes(context.venue)) return null;
  const saved=await readAssessment(context.venue,context.symbol);
  return saved?assessBundle({...parseAssessmentBundle(saved.text),digest:saved.digest,registration:saved.registration},context):null;
}
