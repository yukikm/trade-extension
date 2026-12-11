import { pathToFileURL } from 'node:url';
import { actions, instant, reasons, reportCli, validateStudy, venues, warnings, withdrawalCount } from './beta-onboarding.mjs';

const week = 7 * 24 * 60 * 60 * 1000;
const counts = keys => Object.fromEntries(keys.map(key => [key,0]));

function cohort() {
  return {
    firstUses:0, observing:0, eligible:0, returnedWithinWeek:0,
    confirmedNoReturnWithinWeek:0, missingWeekOutcome:0, returnedAsOf:0,
    returnedOnOrAfterDaySeven:0, withinWeekRate:null, asOfRate:null,
  };
}

function finish(counts) {
  if (counts.eligible > 0) {
    counts.withinWeekRate = counts.returnedWithinWeek / counts.eligible;
    counts.asOfRate = counts.returnedAsOf / counts.eligible;
  }
}

export function retentionReport(study, asOf, now = Date.now()) {
  const cutoff = validateStudy(study, asOf, now);
  const overall = cohort();
  const byFirstVenue = Object.fromEntries(venues.map(venue => [venue,cohort()]));
  const decisions = Object.fromEntries(actions.map(action => [action,counts(reasons)]));
  const warningPeople = counts(warnings);
  const elapsedDaysToFirstReportedReturn = {};
  let noConfirmedFirstUse = 0, withoutFollowupConsent = 0;
  for (const person of study.participants) {
    if (!person.venues.some(row => instant(row.invitedAt) <= cutoff)) continue;
    if (!person.participationAt || !person.dataUseAt ||
        instant(person.participationAt)>cutoff || instant(person.dataUseAt)>cutoff) continue;
    if (!person.followupConsentAt || instant(person.followupConsentAt) > cutoff) {
      withoutFollowupConsent++;
      continue;
    }
    // The earlier event time starts the seven-day window only after the
    // separate permission and the first-use statement were actually observed.
    if (!person.firstUse || instant(person.firstUse.reportedAt)>cutoff) {
      noConfirmedFirstUse++;
      continue;
    }
    const first = instant(person.firstUse.at);
    const end = first + week;
    const records = (person.followups || []).filter(row => instant(row.reportedAt) <= cutoff);
    const visits = records.filter(row => row.voluntaryAt).map(row => instant(row.voluntaryAt));
    if (visits.length) {
      const days = Math.floor((Math.min(...visits) - first) / (week / 7));
      elapsedDaysToFirstReportedReturn[days] = (elapsedDaysToFirstReportedReturn[days] || 0) + 1;
    }
    const eligible = end <= cutoff;
    for (const group of [overall,byFirstVenue[person.firstUse.venue]]) {
      group.firstUses++;
      if (!eligible) { group.observing++; continue; }
      group.eligible++;
      if (visits.length) group.returnedAsOf++;
      if (visits.some(time => time >= end)) group.returnedOnOrAfterDaySeven++;
      if (visits.some(time => time <= end)) group.returnedWithinWeek++;
      else if (records.some(row => row.noReturnThrough && instant(row.noReturnThrough) >= end)) group.confirmedNoReturnWithinWeek++;
      else group.missingWeekOutcome++;
    }
    // Count each respondent once for a given decision/reason or warning.
    for (const action of actions) {
      const selected = records.filter(row => row.action === action).map(row => row.reason);
      for (const reason of new Set(selected)) decisions[action][reason]++;
    }
    for (const warning of new Set(records.map(row => row.warning).filter(Boolean))) warningPeople[warning]++;
  }
  for (const group of [overall,...Object.values(byFirstVenue)]) finish(group);
  return {asOf, overall, byFirstVenue, noConfirmedFirstUse, withoutFollowupConsent, elapsedDaysToFirstReportedReturn, withdrawnPeople:withdrawalCount(study, cutoff), decisions, warningPeople};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  reportCli(retentionReport).catch(error => { console.error(error.message); process.exitCode = 1; });
}
