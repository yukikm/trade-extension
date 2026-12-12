// Offline consistency check. Do not print paths, file contents or parse errors.
import { readFileSync, statSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const routes = new Map(Object.entries({bulk:'fullAccount', pacifica:'positions_orders',
  phoenix:'trader_state', jupiter:'jlp_trades', gmtrade:'trade_events'}));
const time = value => Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
const duration = (a,b) => time(a) && time(b) && a <= b ? b-a : null;
const check = ok => { if (!ok) throw Error('Invalid timing report'); };
function fields(value,names) {
  const keys = names.split(' ');
  check(value && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value,key)));
}
function source(row, previous, directional) {
  fields(row,'sourceAt verified order startedAt receivedAt durationMs sourceAgeMs ahead');
  for (const at of [row.sourceAt,row.startedAt,row.receivedAt]) check(at === null || time(at));
  check(typeof row.verified === 'boolean' && (!row.verified || row.sourceAt !== null));
  // An absent coordinate resets the next known one to "first". A marker
  // or invalidation does not reset either of the two sequence comparisons.
  if (row.order !== 'unknown') {
    if (!previous || previous === 'unknown') check(row.order === 'first');
    else check(['same','changed'].includes(row.order) ||
      (directional && ['advanced','regressed'].includes(row.order)));
  }
  check(row.durationMs === duration(row.startedAt,row.receivedAt));
  check(row.sourceAgeMs === duration(row.sourceAt,row.receivedAt));
  check(row.ahead === (time(row.sourceAt) && time(row.receivedAt) && row.sourceAt > row.receivedAt));
}
export function verify(report) {
  fields(report,'schema venue route startedAt endedAt endReason entries');
  const actions = report.schema === 'guard-observation-v2';
  check((actions || report.schema === 'guard-observation-v1') && routes.has(report.venue) && routes.get(report.venue) === report.route);
  check(time(report.startedAt) && time(report.endedAt) && Array.isArray(report.entries) && report.entries.length <= 120);
  check(['scope_changed','rules_changed','disabled','limit','manual'].includes(report.endReason));
  check((report.endReason === 'limit') === (report.entries.length === 120));
  const shared = ['jupiter','gmtrade'].includes(report.venue);
  const counts = {samples:0, reused:0, expired:0, invalidations:0, clockIssues:0,
    missingOrUnverifiedSource:0, unknownSequence:0, maxRoundTripMs:null};
  if (actions) counts.orderEvents = {};
  let deadline, previous = report.startedAt, historyOrder, stateOrder;
  for (const row of report.entries) {
    check(time(row.at));
    if (row.at < previous) counts.clockIssues++;
    previous = row.at;
    if (row.event === 'expired') {
      fields(row,'event at deadlineAt kind');
      check(deadline && deadline.kind === row.kind && deadline.at === row.deadlineAt && row.at >= row.deadlineAt);
      counts.expired++;
      deadline = null;
      continue;
    }
    // The recorder checks the previous deadline before every marker,
    // invalidation and new response. Only a timely new sample may replace it.
    check(!deadline || row.at < deadline.at);
    if (row.event === 'action') {
      fields(row,'event at kind activation');
      check(actions && ['ticket','confirm','replace','close','cancel','dialog_opener'].includes(row.kind) &&
        ['click','enter-click','submit','submit-after-click'].includes(row.activation));
      const pair = row.kind + '/' + row.activation;
      counts.orderEvents[pair] = (counts.orderEvents[pair] ?? 0) + 1;
      continue;
    }
    if (row.event !== 'sample') {
      fields(row,'event at');
      check(['marker','invalidated','peer_change','history_changed','state_changed','source_regressed',
        'disconnected','offline','online','lookup_failed','scope_mismatch','suspended','resumed'].includes(row.event));
      if (row.event !== 'marker') { counts.invalidations++; deadline = null; }
      continue;
    }
    fields(row,'event at tabStartedAt elapsedMs workerStartedAt workerReceivedAt durationMs clockOK history reused state stateFromHistory policy ttlMs reason observationUntil validUntil');
    const h = row.history, s = row.state;
    source(h,historyOrder,report.venue === 'phoenix');
    source(s,stateOrder,report.venue === 'phoenix' || report.venue === 'pacifica');
    historyOrder = h.order;
    stateOrder = s.order;
    check(time(row.tabStartedAt) && Number.isSafeInteger(row.elapsedMs) && row.elapsedMs >= 0);
    check(row.policy === null || row.policy === 'guard-freshness-v1');
    for (const t of [row.workerStartedAt,row.workerReceivedAt,row.observationUntil,row.validUntil,row.ttlMs])
      check(t === null || time(t));
    check(row.reason === null ? !!row.validUntil :
      ['unknown','unmeasured_policy','missing_source_clock','clock_changed','future_source','awaiting_new_source',
        'source_regressed','expired','invalidated'].includes(row.reason) && row.validUntil === null);
    if (row.reason === 'unmeasured_policy') check(row.ttlMs === null);
    if (row.observationUntil !== null)
      check(row.reason === 'unmeasured_policy' && time(row.workerStartedAt) &&
        row.observationUntil > Math.max(report.startedAt,row.workerStartedAt) && row.observationUntil <= row.workerStartedAt + 5000);
    if (row.validUntil !== null)
      check(time(row.ttlMs) && h.verified && s.verified && time(row.workerStartedAt) && time(row.workerReceivedAt) &&
        row.validUntil > Math.max(report.startedAt,row.workerStartedAt,row.workerReceivedAt) &&
        row.validUntil <= Math.min(row.workerStartedAt + 5000,
          h.startedAt + row.ttlMs,h.sourceAt + row.ttlMs,s.sourceAt + row.ttlMs));
    check(row.stateFromHistory === shared && (!shared || h.startedAt === s.startedAt && h.receivedAt === s.receivedAt));
    check(row.durationMs === duration(row.workerStartedAt,row.workerReceivedAt));
    check(row.reused === (time(h.startedAt) && time(row.workerStartedAt) && h.startedAt < row.workerStartedAt));
    const ordered = [row.tabStartedAt,row.workerStartedAt,row.workerReceivedAt,row.at,h.startedAt,h.receivedAt,
      s.startedAt,s.receivedAt].every(time) && row.tabStartedAt <= row.workerStartedAt &&
      row.workerStartedAt <= row.workerReceivedAt && row.workerReceivedAt <= row.at &&
      h.startedAt <= row.workerStartedAt && h.durationMs !== null && s.durationMs !== null &&
      (shared || Math.max(h.receivedAt,row.workerStartedAt) <= s.startedAt) && s.receivedAt <= row.workerReceivedAt;
    check(row.clockOK === ordered);
    if (!ordered || h.ahead || s.ahead) counts.clockIssues++;
    if (!s.verified || !h.verified) counts.missingOrUnverifiedSource++;
    if (h.order === 'unknown' || s.order === 'unknown') counts.unknownSequence++;
    if (row.reused) counts.reused++;
    counts.samples++;
    counts.maxRoundTripMs = Math.max(counts.maxRoundTripMs ?? 0,row.elapsedMs);
    deadline = row.validUntil ? {at:row.validUntil,kind:'guard'} :
      row.observationUntil ? {at:row.observationUntil,kind:'observation'} : null;
  }
  // The last available slot may itself be a response whose observation
  // window was already exhausted when it reached the tab.
  const last = report.entries.at(-1);
  check(!deadline || report.endedAt < deadline.at ||
    (report.endReason === 'limit' && last?.event === 'sample' && last.at === report.endedAt && last.at >= deadline.at));
  if (report.endedAt < previous) counts.clockIssues++;
  return counts;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  try {
    const file = process.argv[2];
    check(process.argv.length === 3 && file);
    const info = statSync(file);
    check(info.isFile() && info.size <= 512 * 1024);
    console.log(verify(JSON.parse(readFileSync(file,'utf8'))));
    console.log('Local consistency only. No production freshness limit is established.');
  } catch {
    console.error('Cannot verify this timing file. Use an unmodified local timing JSON.');
    process.exitCode = 1;
  }
}
