import { test } from 'node:test';
import assert from 'node:assert/strict';
import { retentionReport } from '../scripts/beta-retention.mjs';
import { onboardingReport, venues } from '../scripts/beta-onboarding.mjs';

const start = Date.UTC(2030,0,1), day = 86400000;
const at = (days,offset=0) => new Date(start + day * days + offset).toISOString();
const person = (n, venue = 'BULK', first = 0) => ({
  code:`208fe410-73ce-4ab2-9976-${String(n).padStart(12,'0')}`,
  participationAt:at(0),dataUseAt:at(0),followupConsentAt:at(0),
  venues:[{venue,invitedAt:at(0),installedAt:at(0)}],firstUse:{at:at(first),reportedAt:at(first),venue},
});
const study = (...people) => ({
  schema:'perp-atlas-consented-beta-v1',deleteBy:at(30), participants:people, withdrawals:[],
});
const result = (input,cutoff=at(8)) => retentionReport(input,cutoff,start+day*20);

test('exact seven-day boundary, consent, withdrawals, missing reports, unique people across venues', () => {
  const people = venues.map((v,i) => person(i+1,v,i===4 ? 3 : 0));
  people[0].venues.push({venue:'GMTrade',invitedAt:at(1),installedAt:at(1)});
  people[0].followups = [{reportedAt:at(7),voluntaryAt:at(7),action:'changed',reason:'fees',warning:'none'}];
  people[1].followups = [{reportedAt:at(7),noReturnThrough:at(7)}];
  people[3].followups = [{reportedAt:at(8),voluntaryAt:at(2)}];
  const declined = person(6), notStarted = person(7);
  delete declined.followupConsentAt;
  delete declined.firstUse;
  Object.assign(declined.venues[0], {importedAt:at(2),comparedAt:at(3)});
  delete notStarted.firstUse;
  const data = study(...people,declined,notStarted);
  data.withdrawals.push({at:at(5),count:1});
  const before = result(data,at(7,-1)), exact = result(data,at(7));
  assert.equal(before.overall.eligible,0);
  assert.equal(before.overall.withinWeekRate,null);
  assert.equal(before.overall.observing,5);
  assert.deepEqual(exact.overall,{
    firstUses:5, observing:1, eligible:4,returnedWithinWeek:1,confirmedNoReturnWithinWeek:1,
    missingWeekOutcome:2,returnedAsOf:1,returnedOnOrAfterDaySeven:1,withinWeekRate:0.25,asOfRate:0.25,
  });
  assert.equal(exact.byFirstVenue.GMTrade.eligible,0);
  assert.equal(exact.withoutFollowupConsent,1);
  assert.equal(exact.noConfirmedFirstUse,1);
  assert.equal(exact.withdrawnPeople,1);
  assert.deepEqual(exact.elapsedDaysToFirstReportedReturn,{7:1});
  assert.equal(result(data).overall.withinWeekRate,0.5);
  assert.equal(onboardingReport(data,at(8),start+day*20).uniquePeople.installedAt,7);
});

test('a response about a decision is distinct from a voluntary visit and weekly non-use', () => {
  const a = person(1), b = person(2);
  a.followups = [
    {reportedAt:at(3),action:'kept',reason:'own-plan',warning:'quantity'},
    {reportedAt:at(6),action:'kept',reason:'own-plan',warning:'quantity'},
  ];
  b.followups = [
    {reportedAt:at(8),voluntaryAt:at(8),noReturnThrough:at(7),action:'skipped',reason:'downside',warning:'daily-loss'},
    {reportedAt:at(9),voluntaryAt:at(9)},
  ];
  const out = result(study(a,b),at(9));
  assert.equal(out.overall.returnedAsOf,1);
  assert.equal(out.overall.returnedWithinWeek,0);
  assert.equal(out.overall.confirmedNoReturnWithinWeek,1);
  assert.equal(out.overall.missingWeekOutcome,1);
  assert.equal(out.overall.returnedOnOrAfterDaySeven,1);
  assert.equal(out.decisions.kept['own-plan'],1);
  assert.equal(out.decisions.skipped.downside,1);
  assert.equal(out.warningPeople.quantity,1);
  assert.deepEqual(out.elapsedDaysToFirstReportedReturn,{8:1});
  assert.ok(!JSON.stringify(out).includes(a.code));
});

test('invalid evidence, unavailable consent, unknown fields, and expired roster are rejected', () => {
  for (const change of [
    a => { a.followups = [{reportedAt:at(3),voluntaryAt:at(0)}]; },
    a => { a.followups = [{reportedAt:at(3),voluntaryAt:at(4)}]; },
    a => { a.followups = [{reportedAt:at(3),voluntaryAt:at(2),noReturnThrough:at(2)}]; },
    a => { a.followups = [{reportedAt:at(3),action:'changed',reason:'free text'}]; },
    a => { a.followups = [{reportedAt:at(3),promptedAt:at(3)}]; },
    a => { a.firstUse.venue = 'Phoenix'; },
    a => { a.followups = [{reportedAt:at(3),warning:'none'}]; delete a.followupConsentAt; },
  ]) {
    const a = person(1);
    change(a);
    assert.throws(() => result(study(a)));
  }
  assert.throws(() => retentionReport(study(person(1)),at(7),start+day*30));
});

test('optional first-use statements require extra permission and never backdate knowledge of use',()=>{
  const p=person(1);
  p.followupConsentAt=at(11);
  p.firstUse.reportedAt=at(13);
  const data=study(p);
  assert.equal(result(data,at(8)).withoutFollowupConsent,1);
  assert.equal(result(data,at(8)).overall.eligible,0);
  assert.equal(result(data,at(12)).noConfirmedFirstUse,1);
  assert.equal(result(data,at(12)).overall.eligible,0);
  assert.equal(result(data,at(13)).overall.eligible,1);
  assert.equal(result(data,at(13)).overall.missingWeekOutcome,1);
  for(const edit of [
    x=>{delete x.followupConsentAt;},x=>{delete x.firstUse.reportedAt;},x=>{x.firstUse.reportedAt=at(10);},
    x=>{x.firstUse.at=at(14);},x=>{x.followupConsentAt=at(21);},x=>{x.firstUse.reportedAt=at(21);},
    x=>{x.followups=[{reportedAt:at(12),warning:'none'}];},
    x=>{x.followups=[{reportedAt:at(21),voluntaryAt:at(20)}];}
  ]) {
    const copy=structuredClone(p);edit(copy);assert.throws(()=>result(study(copy),at(13)));
  }
  const baseline=person(2);
  delete baseline.firstUse;delete baseline.followupConsentAt;
  Object.assign(baseline.venues[0],{importedAt:at(1),comparedAt:at(2)});
  assert.equal(onboardingReport(study(baseline),at(8),start+20*day).uniquePeople.comparedAt,1);
  assert.equal(result(study(baseline)).overall.firstUses,0);
  assert.equal(result(study(baseline)).withoutFollowupConsent,1);
});
