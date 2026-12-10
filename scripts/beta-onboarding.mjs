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

function validateVenue(row, consent, expires) {
  fields(row, ['venue', ...stages, 'feedbackAt', 'feedback']);
  requireStudy(venues.includes(row.venue), 'Unknown venue');
  const invited = instant(row.invitedAt);
  requireStudy(invited < expires, 'Invitation after retention deadline');
  let previous = Math.max(invited, consent);
  for (const stage of stages.slice(1)) {
    if (row[stage] === undefined) {
      previous = Infinity;
      continue;
    }
    const time = instant(row[stage]);
    requireStudy(time >= previous && time < expires, 'Milestone missing consent, prior stage or valid time');
    previous = time;
  }
  if (row.feedbackAt !== undefined || row.feedback !== undefined) {
    const time = instant(row.feedbackAt);
    requireStudy(time >= Math.max(invited, consent) && time < expires, 'Feedback outside consent period');
    requireStudy(Array.isArray(row.feedback) && row.feedback.length > 0
      && row.feedback.every(code => feedbackCodes.includes(code))
      && new Set(row.feedback).size === row.feedback.length, 'Use distinct predefined feedback categories');
  }
}

export const actions = ['changed','kept','skipped'];
export const reasons = ['downside','fees','similar-history','uncertain-data','own-plan','other','undisclosed'];
export const warnings = ['none','daily-loss','cooldown','quantity','data-gap','other'];

function validateFollowups(person, expires) {
  const consent = person.followupConsentAt === undefined ? Infinity : instant(person.followupConsentAt);
  if (consent !== Infinity) {
    requireStudy(person.participationAt && person.dataUseAt && consent >= Math.max(instant(person.participationAt),instant(person.dataUseAt)) && consent < expires, 'Follow-up consent requires prior study consent');
  }
  if (person.firstUse === undefined && person.followups === undefined) return;
  fields(person.firstUse, ['venue','at']);
  const first = instant(person.firstUse.at);
  const row = person.venues.find(item => item.venue === person.firstUse.venue);
  requireStudy(row?.installedAt && first >= instant(row.installedAt) && first < expires, 'First use requires installation with consent at the stated venue');
  requireStudy(person.venues.every(item => !item.importedAt || first <= instant(item.importedAt)), 'First use is later than confirmed history use');
  if (person.followups === undefined) return;
  requireStudy(Array.isArray(person.followups), 'Expected follow-up observations');
  let firstReturn = Infinity, negativeThrough = -Infinity;
  for (const followup of person.followups) {
    fields(followup, ['reportedAt','voluntaryAt','noReturnThrough','action','reason','warning']);
    const reported = instant(followup.reportedAt);
    requireStudy(reported >= Math.max(first,consent) && reported < expires, 'Follow-up outside consent period');
    if (followup.voluntaryAt !== undefined) {
      const time = instant(followup.voluntaryAt);
      requireStudy(time > first && time <= reported, 'Voluntary reopening must follow first use and precede the report');
      firstReturn = Math.min(firstReturn,time);
    }
    if (followup.noReturnThrough !== undefined) {
      const time = instant(followup.noReturnThrough);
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
    const consentTimes = ['participationAt','dataUseAt'].map(key => person[key] === undefined ? Infinity : instant(person[key]));
    const consent = Math.max(...consentTimes);
    for (const row of person.venues) validateVenue(row, consent, expires);
    requireStudy(new Set(person.venues.map(row => row.venue)).size === person.venues.length, 'Duplicate venue for participant');
    validateFollowups(person, expires);
    const firstInvite = Math.min(...person.venues.map(row => instant(row.invitedAt)));
    requireStudy(consentTimes.every(time => time === Infinity || (time >= firstInvite && time < expires)), 'Consent outside invitation period');
  }
  for (const withdrawal of study.withdrawals) {
    fields(withdrawal, ['at','count']);
    requireStudy(instant(withdrawal.at) < expires && Number.isSafeInteger(withdrawal.count) && withdrawal.count > 0, 'Invalid anonymous withdrawal count');
  }
  return cutoff;
}

export function withdrawalCount(study, cutoff) {
  return study.withdrawals.reduce((count, row) => count + (instant(row.at) <= cutoff ? row.count : 0), 0);
}

export function onboardingReport(study, asOf, now = Date.now()) {
  const cutoff = validateStudy(study, asOf, now);
  const counts = () => Object.fromEntries(stages.map(stage => [stage,0]));
  const uniquePeople = counts();
  const byVenue = Object.fromEntries(venues.map(venue => [venue, counts()]));
  const feedbackPeople = Object.fromEntries(feedbackCodes.map(code => [code,0]));
  for (const person of study.participants) {
    const reached = new Set(), feedback = new Set();
    for (const row of person.venues) {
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
  return { asOf, uniquePeople, byVenue, feedbackPeople, withdrawnPeople: withdrawalCount(study, cutoff) };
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
