import { readFile } from 'node:fs/promises';
import { pathToFileURL } from 'node:url';

export const venues = ['BULK', 'Pacifica', 'Jupiter', 'Phoenix', 'GMTrade'];
export const stages = ['invitedAt', 'installedAt', 'importedAt', 'comparedAt'];
export const feedbackCodes = [
  'install-blocked', 'permission-blocked', 'history-unavailable', 'import-blocked',
  'comparison-unavailable', 'comparison-unclear', 'warning-unnecessary',
  'sizing-helpful', 'skip-helpful', 'other-blocker',
];

export function requireStudy(condition, message) {
  if (!condition) throw new Error(message);
}

export function fields(record, allowed) {
  requireStudy(record && typeof record === 'object' && !Array.isArray(record)
    && Object.keys(record).every(key => allowed.includes(key)), 'Unexpected field or record shape');
}

export function instant(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN;
  requireStudy(Number.isFinite(time) && new Date(time).toISOString() === value, 'Use an ISO UTC timestamp with milliseconds');
  return time;
}

export function observedInstant(value, now) {
  const time = instant(value);
  requireStudy(time <= now, 'Observation is later than the current time');
  return time;
}

const stageReasons = {
  installedAt:['install-blocked','permission-blocked','not-yet-tried','other-blocker'],
  importedAt:['history-unavailable','import-blocked','permission-blocked','not-yet-tried','other-blocker'],
  comparedAt:['comparison-unavailable','comparison-unclear','not-yet-tried','other-blocker'],
};

function validateVenue(row, consent, expires, now) {
  fields(row, ['venue', ...stages, 'feedbackAt', 'feedback', 'blockers']);
  requireStudy(venues.includes(row.venue), 'Unknown venue');
  const invited = observedInstant(row.invitedAt, now);
  requireStudy(invited < expires, 'Invitation after retention deadline');
  let previous = Math.max(invited, consent);
  for (const stage of stages.slice(1)) {
    if (row[stage] === undefined) {
      previous = Infinity;
      continue;
    }
    const time = observedInstant(row[stage], now);
    requireStudy(time >= previous && time < expires, 'Milestone missing consent, prior stage or valid time');
    previous = time;
  }
  if (row.feedbackAt !== undefined || row.feedback !== undefined) {
    const time = observedInstant(row.feedbackAt, now);
    requireStudy(time >= Math.max(invited, consent) && time < expires, 'Feedback outside consent period');
    requireStudy(Array.isArray(row.feedback) && row.feedback.length > 0
      && row.feedback.every(code => feedbackCodes.includes(code))
      && new Set(row.feedback).size === row.feedback.length, 'Use distinct predefined feedback categories');
  }
  if (row.blockers === undefined) return;
  requireStudy(Array.isArray(row.blockers), 'Expected stage-specific observations');
  const seen = new Set();
  for (const item of row.blockers) {
    fields(item, ['stage','reportedAt','reason']);
    requireStudy(Object.hasOwn(stageReasons,item.stage) &&
      (item.reason === null || stageReasons[item.stage].includes(item.reason)), 'Unknown stage or blocking reason');
    const at = observedInstant(item.reportedAt, now);
    const previous = row[stages[stages.indexOf(item.stage)-1]];
    requireStudy(previous && at >= Math.max(instant(previous),consent) && at < expires &&
      (!row[item.stage] || at < instant(row[item.stage])), 'Blocking reason outside the unresolved stage and consent period');
    const key = item.stage+'/'+at;
    requireStudy(!seen.has(key),'Ambiguous stage observations at identical times');
    seen.add(key);
  }
}

export const actions = ['changed','kept','skipped'];
export const reasons = ['downside','fees','similar-history','uncertain-data','own-plan','other','undisclosed'];
export const warnings = ['none','daily-loss','cooldown','quantity','data-gap','other'];

function validateFollowups(person, expires, now) {
  const consent = person.followupConsentAt === undefined ? Infinity : observedInstant(person.followupConsentAt,now);
  if (consent !== Infinity) {
    requireStudy(person.participationAt && person.dataUseAt && consent >= Math.max(instant(person.participationAt),instant(person.dataUseAt)) && consent < expires, 'Follow-up consent requires prior study consent');
  }
  if (person.firstUse === undefined && person.followups === undefined) return;
  requireStudy(consent !== Infinity, 'Optional first use and follow-ups require separate consent');
  fields(person.firstUse, ['venue','at','reportedAt']);
  const first = observedInstant(person.firstUse.at,now), received = observedInstant(person.firstUse.reportedAt,now);
  requireStudy(received >= Math.max(first,consent) && received < expires, 'First-use report outside consent or observation period');
  const row = person.venues.find(item => item.venue === person.firstUse.venue);
  requireStudy(row?.installedAt && first >= instant(row.installedAt) && first < expires, 'First use requires installation with consent at the stated venue');
  requireStudy(person.venues.every(item => !item.importedAt || first <= instant(item.importedAt)), 'First use is later than confirmed history use');
  if (person.followups === undefined) return;
  requireStudy(Array.isArray(person.followups), 'Expected follow-up observations');
  let firstReturn = Infinity, negativeThrough = -Infinity;
  for (const followup of person.followups) {
    fields(followup, ['reportedAt','voluntaryAt','noReturnThrough','action','reason','warning']);
    const reported = observedInstant(followup.reportedAt,now);
    requireStudy(reported >= received && reported < expires, 'Follow-up outside consent period');
    if (followup.voluntaryAt !== undefined) {
      const time = observedInstant(followup.voluntaryAt,now);
      requireStudy(time > first && time <= reported, 'Voluntary reopening must follow first use and precede the report');
      firstReturn = Math.min(firstReturn,time);
    }
    if (followup.noReturnThrough !== undefined) {
      const time = observedInstant(followup.noReturnThrough,now);
      requireStudy(time >= first && time <= reported, 'Invalid end of confirmed non-use');
      negativeThrough = Math.max(negativeThrough,time);
    }
    if (followup.action !== undefined || followup.reason !== undefined) {
      requireStudy(actions.includes(followup.action) && reasons.includes(followup.reason), 'Expected a decision and its reason');
    }
    if (followup.warning !== undefined) requireStudy(warnings.includes(followup.warning), 'Unknown warning category');
    requireStudy(Object.keys(followup).length > 1, 'Empty follow-up');
  }
  requireStudy(negativeThrough < firstReturn, 'Reported non-use overlaps a confirmed voluntary visit');
}

export function validateStudy(study, asOf, now = Date.now()) {
  fields(study, ['schema','deleteBy','participants','withdrawals']);
  requireStudy(study.schema === 'perp-atlas-consented-beta-v1', 'Expected the private participant study format');
  const cutoff = instant(asOf);
  const expires = instant(study.deleteBy);
  requireStudy(cutoff <= now && cutoff < expires && now < expires, 'Future cutoff or expired study');
  requireStudy(Array.isArray(study.participants) && Array.isArray(study.withdrawals), 'Missing participation or withdrawal records');
  const seen = new Set();
  for (const person of study.participants) {
    fields(person, ['code','participationAt','dataUseAt','venues','firstUse','followupConsentAt','followups']);
    requireStudy(typeof person.code === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(person.code)
      && !seen.has(person.code), 'Expected one private random study code per person');
    seen.add(person.code);
    requireStudy(Array.isArray(person.venues) && person.venues.length > 0, 'At least one invitation required');
    const consentTimes = ['participationAt','dataUseAt'].map(key => person[key] === undefined ? Infinity : observedInstant(person[key], now));
    const consent = Math.max(...consentTimes);
    for (const row of person.venues) validateVenue(row, consent, expires, now);
    requireStudy(new Set(person.venues.map(row => row.venue)).size === person.venues.length, 'Duplicate venue for participant');
    validateFollowups(person, expires, now);
    const firstInvite = Math.min(...person.venues.map(row => instant(row.invitedAt)));
    requireStudy(consentTimes.every(time => time === Infinity || (time >= firstInvite && time < expires)), 'Consent outside invitation period');
  }
  for (const withdrawal of study.withdrawals) {
    fields(withdrawal, ['at','count']);
    requireStudy(observedInstant(withdrawal.at, now) < expires && Number.isSafeInteger(withdrawal.count) && withdrawal.count > 0, 'Invalid anonymous withdrawal count');
  }
  return cutoff;
}

export function withdrawalCount(study, cutoff) {
  return study.withdrawals.reduce((count, row) => count + (instant(row.at) <= cutoff ? row.count : 0), 0);
}

function unmetStages() {
  return Object.fromEntries(Object.entries(stageReasons).map(([stage,reasons]) => [stage,{
    notReached:0, awaitingPriorStage:0, withReason:0, unanswered:0,
    reasons:Object.fromEntries(reasons.map(reason=>[reason,0])),
  }]));
}

function countUnmet(result, rows, cutoff) {
  if (!rows.length) return;
  const reached = (row,stage) => row[stage] && instant(row[stage]) <= cutoff;
  for (let i=1; i<stages.length; i++) {
    const stage=stages[i], total=result[stage];
    if (rows.some(row=>reached(row,stage))) continue;
    total.notReached++;
    const eligible=rows.filter(row=>reached(row,stages[i-1]));
    if (!eligible.length) { total.awaitingPriorStage++; continue; }
    const reasons=new Set();
    for (const row of eligible) {
      let current;
      for (const entry of row.blockers ?? []) {
        if (entry.stage===stage && instant(entry.reportedAt)<=cutoff &&
            (!current || instant(entry.reportedAt)>instant(current.reportedAt))) current=entry;
      }
      if (current?.reason) reasons.add(current.reason);
    }
    if (!reasons.size) { total.unanswered++; continue; }
    total.withReason++;
    for (const reason of reasons) total.reasons[reason]++;
  }
}

export function onboardingReport(study, asOf, now = Date.now()) {
  const cutoff = validateStudy(study, asOf, now);
  const counts = () => Object.fromEntries(stages.map(stage => [stage,0]));
  const uniquePeople = counts();
  const byVenue = Object.fromEntries(venues.map(venue => [venue, counts()]));
  const unmetByVenue = Object.fromEntries(venues.map(venue=>[venue,unmetStages()]));
  const unmetPeople = unmetStages();
  const feedbackPeople = Object.fromEntries(feedbackCodes.map(code => [code,0]));
  for (const person of study.participants) {
    const reached = new Set(), feedback = new Set();
    const invited = person.venues.filter(row=>instant(row.invitedAt)<=cutoff);
    countUnmet(unmetPeople,invited,cutoff);
    for (const row of invited) {
      countUnmet(unmetByVenue[row.venue],[row],cutoff);
      for (const stage of stages) {
        if (!row[stage] || instant(row[stage]) > cutoff) continue;
        byVenue[row.venue][stage]++;
        reached.add(stage);
      }
      if (row.feedbackAt && instant(row.feedbackAt) <= cutoff) {
        for (const code of row.feedback) feedback.add(code);
      }
    }
    for (const stage of reached) uniquePeople[stage]++;
    for (const code of feedback) feedbackPeople[code]++;
  }
  return { asOf, uniquePeople, byVenue, unmetPeople, unmetByVenue, feedbackPeople, withdrawnPeople: withdrawalCount(study, cutoff) };
}

export async function reportCli(makeReport) {
  const [file, asOf, ...extra] = process.argv.slice(2);
  requireStudy(file && asOf && !extra.length, 'Supply the private JSON input path and ISO UTC cutoff');
  let study;
  try {
    study = JSON.parse(await readFile(file, 'utf8'));
  } catch {
    throw new Error('Could not read a valid private study JSON file');
  }
  process.stdout.write(JSON.stringify(makeReport(study, asOf), null, 2) + '\n');
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  reportCli(onboardingReport).catch(error => { console.error(error.message); process.exitCode = 1; });
}
