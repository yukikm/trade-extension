import { readJournal } from './journal-db.js';
import { database, accountGeneration } from './storage.js';
import { reviewPositions } from './review-history.js';
import { reviewSpotCache } from './review-spot.js';
import { matchesSpotRegime,hasSpotRegime } from './spot-regime.js';
import { spotContext } from './review.js';
import { accountKey, similarTrades, summarizeTrades } from './similar-trades.js';

export function similarEvidence(snapshot,group,closed,cache,data,cutoff) {
  const tradeOnly = closed.some(p=>p.venue === 'gmtrade' && p.native && accountKey(p) === group);
  const rows = snapshot.rows.map(p => ({id:p.id,openedAt:p.openedAt,closedAt:p.closedAt,
    netExact:(tradeOnly ? p.tradeNetExact : p.netExact) ?? null, costExact:(tradeOnly ? p.tradeCostExact : p.costExact) ?? null}));
  const stats = tradeOnly ? summarizeTrades(rows) : snapshot.stats;
  return { stats, coverage:{...snapshot.coverage,incomplete:rows.length-stats.count}, matchedRows:rows,
    ...(cache && {originalSpot:cache.evidence(data.spot,data.symbol,[cutoff,...snapshot.eligibleRows.map(p=>p.openedAt)],data.spotSource),
      candidates:snapshot.eligibleRows.map(p=>({id:p.id,openedAt:p.openedAt}))}),
    ...(tradeOnly && {tradeOnly:true}) };
}
export function replaySimilarEvidence(saved) {
  const {originalSpot:spot,candidates}=saved;
  if (spot?.version!==1 || !Array.isArray(candidates)) return 'legacy';
  if (spot.asset!==saved.symbol) return 'mismatch';
  const context=spotContext([...spot.backfill,...spot.chart],spot.asset);
  const reference=context({symbol:spot.asset,openedAt:saved.cutoff});
  const entries=candidates.map(p=>context({symbol:spot.asset,openedAt:p.openedAt}));
  const matches=candidates.filter((_,i)=>matchesSpotRegime(reference,entries[i]));
  return JSON.stringify(reference)===JSON.stringify(saved.reference) &&
    candidates.length===saved.coverage.eligible && entries.filter(hasSpotRegime).length===saved.coverage.available &&
    JSON.stringify(matches.map(p=>p.id))===JSON.stringify(saved.matchedRows.map(p=>p.id)) &&
    JSON.stringify(summarizeTrades(saved.matchedRows))===JSON.stringify(saved.stats) ? 'matched':'mismatch';
}
export async function readPlanSimilar({venue,symbol,side,cutoff,data,account}) {
  if (!globalThis.indexedDB) return {similarEvidenceState:'unavailable'};
  try {
    const file = await readJournal();
    if (!file) return {similarEvidenceState:'unavailable'};
    const matching = r => r.venue === venue && (!account || r.account === account);
    const events = file.events.filter(matching), nativePositions = (file.nativePositions ?? []).filter(matching);
    const groups = new Set([...events,...nativePositions].map(accountKey));
    if (groups.size !== 1) return {similarEvidenceState:groups.size ? 'ambiguous':'unavailable'};
    const [group] = groups, owner = JSON.parse(group)[1];
    const scope = {venue,account:owner}, generation = await accountGeneration(scope);
    // Read the fence first and confirm the ledger revision second. An erasure
    // between the original read and this check cannot bless the old snapshot.
    const db = await database();
    const revision = await new Promise((resolve,reject)=>{
      const req = db.transaction('journalMeta').objectStore('journalMeta').get('revision');
      req.onsuccess = ()=>resolve(req.result); req.onerror = ()=>reject(req.error);
    });
    if (revision !== file.revision) return {similarEvidenceState:'changed'};
    const closed = reviewPositions({events,nativePositions}).closed;
    const cache=reviewSpotCache(symbol);
    cache.setSource(data.spot);
    const candidates=similarTrades({closed,group,selection:{cutoff,side,symbol},context:()=>null}).eligibleRows;
    await cache.restore(symbol,[cutoff,...candidates.map(p=>p.openedAt)]);
    const context = cache.context(data.spot);
    const reference = context({symbol,openedAt:cutoff});
    const evidence = similarTrades({closed,group,selection:{cutoff,side,symbol,reference},context,range:'100'});
    if (!evidence.coverage.referenceReady) return {similarEvidenceState:'unavailable'};
    return {referenceAccount:owner,referenceGeneration:generation,similarSnapshot:{demo:false,symbol,cutoff,side,
      range:'100',reference,ledgerRevision:revision,...similarEvidence(evidence,group,closed,cache,{...data,symbol},cutoff)}};
  } catch { return {similarEvidenceState:'unavailable'}; }
}
