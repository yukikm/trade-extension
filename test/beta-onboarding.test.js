import { test } from 'node:test';
import assert from 'node:assert/strict';
import { onboardingReport } from '../scripts/beta-onboarding.mjs';

const at = day => new Date(Date.UTC(2030,0,day)).toISOString();
const code = index => `208fe410-73ce-4ab2-9976-${String(index).padStart(12,'0')}`;
const fixture = () => ({
  schema: 'perp-atlas-consented-beta-v1', deleteBy: at(30),
  withdrawals:[{at:at(4),count:2}],
  participants:[
    {code:code(1),participationAt:at(1),dataUseAt:at(2),venues:[
      {venue:'BULK',invitedAt:at(1),installedAt:at(2),importedAt:at(3),comparedAt:at(4),feedbackAt:at(3),feedback:['comparison-unclear']},
      {venue:'Pacifica',invitedAt:at(2),installedAt:at(2),feedbackAt:at(3),feedback:['comparison-unclear','permission-blocked']},
    ]},
    {code:code(2),venues:[{venue:'Jupiter',invitedAt:at(3)}]},
    {code:code(3),venues:[{venue:'Phoenix',invitedAt:at(4)}]},
    {code:code(4),venues:[{venue:'GMTrade',invitedAt:at(5)}]},
  ],
});
const report = (study, day=3) => onboardingReport(study, at(day), Date.parse(at(10)));

test('five venues, prior cutoff, deduplicated people and category counts', () => {
  const result = report(fixture());
  assert.deepEqual(result.uniquePeople,{invitedAt:2,installedAt:1,importedAt:1,comparedAt:0});
  assert.equal(result.byVenue.BULK.installedAt,1);
  assert.equal(result.byVenue.Pacifica.installedAt,1);
  assert.equal(result.byVenue.Jupiter.invitedAt,1);
  assert.equal(result.byVenue.Phoenix.invitedAt,0);
  assert.equal(result.byVenue.GMTrade.invitedAt,0);
  assert.equal(result.feedbackPeople['comparison-unclear'],1);
  assert.equal(result.withdrawnPeople,0);
  assert.equal(report(fixture(),5).withdrawnPeople,2);
  assert.equal(report(fixture(),5).uniquePeople.comparedAt,1);
  assert.ok(!JSON.stringify(result).includes(code(1)));
});

test('unconsented history, broken milestone order and unrestricted text are rejected', () => {
  for (const alter of [
    study => delete study.participants[0].participationAt,
    study => delete study.participants[0].dataUseAt,
    study => delete study.participants[0].venues[0].installedAt,
    study => { study.participants[0].venues[0].feedback = ['private wording']; },
    study => { study.participants[0].venues[0].address = 'private'; },
    study => { study.participants[1].code = code(1); },
    study => { study.participants[0].venues[1].venue = 'BULK'; },
    study => { study.schema = 'beta-load'; },
  ]) {
    const study = fixture();
    alter(study);
    assert.throws(() => report(study));
  }
});

test('withdrawal leaves only anonymous totals, deadlines also apply to historical cutoffs', () => {
  const study = fixture();
  study.participants.shift();
  study.withdrawals = [{at:at(5),count:1}];
  assert.equal(report(study,5).withdrawnPeople,1);
  assert.equal(report(study,5).uniquePeople.importedAt,0);
  assert.equal(report(study,3).uniquePeople.importedAt,0);
  assert.throws(() => onboardingReport(study,at(3),Date.parse(at(30))));
  assert.throws(() => report(study,11));
  assert.throws(() => onboardingReport(study,'2030-02-30T00:00:00.000Z',Date.parse(at(10))));
});

test('future evidence fails even for a past cutoff; observations already received after the cutoff stay outside it',()=>{
  for (const change of [
    x=>{x.participants[3].venues[0].invitedAt=at(11);},
    x=>{x.participants[2].participationAt=at(11);},
    x=>{x.participants[2].dataUseAt=at(11);},
    x=>{x.participants[0].venues[1].installedAt=at(11);delete x.participants[0].venues[1].feedbackAt;delete x.participants[0].venues[1].feedback;},
    x=>{x.participants[0].venues[0].comparedAt=at(11);},
    x=>{x.participants[0].venues[0].feedbackAt=at(11);},
    x=>{x.participants[0].venues[1].blockers=[{stage:'importedAt',reportedAt:at(11),reason:null}];},
    x=>{x.withdrawals[0].at=at(11);},
  ]) {
    const s=fixture();change(s);assert.throws(()=>report(s,3),/later than the current time/);
  }
  const s=fixture();s.participants[0].venues[0].comparedAt=at(10);
  assert.equal(report(s,3).byVenue.BULK.comparedAt,0);
  assert.equal(report(s,10).byVenue.BULK.comparedAt,1);
});

test('the next missing stage uses the current response per venue, and per person across active venues',()=>{
  const s=fixture(), [bulk,pacifica]=s.participants[0].venues;
  bulk.blockers=[{stage:'comparedAt',reportedAt:at(3),reason:'comparison-unclear'}];
  pacifica.blockers=[
    {stage:'importedAt',reportedAt:at(2),reason:'history-unavailable'},
    {stage:'importedAt',reportedAt:at(4),reason:'permission-blocked'},
    {stage:'importedAt',reportedAt:at(5),reason:null},
  ];
  let out=report(s,3);
  assert.equal(out.unmetByVenue.BULK.comparedAt.reasons['comparison-unclear'],1);
  assert.equal(out.unmetByVenue.Pacifica.importedAt.reasons['history-unavailable'],1);
  assert.equal(out.unmetByVenue.Pacifica.comparedAt.awaitingPriorStage,1);
  assert.equal(out.unmetByVenue.Jupiter.installedAt.unanswered,1);
  assert.equal(out.unmetByVenue.Phoenix.installedAt.notReached,0);
  assert.equal(out.unmetPeople.comparedAt.notReached,2);
  assert.equal(out.unmetPeople.comparedAt.withReason,1);
  out=report(s,4);
  assert.equal(out.unmetByVenue.BULK.comparedAt.notReached,0);
  assert.equal(out.unmetByVenue.Pacifica.importedAt.reasons['permission-blocked'],1);
  assert.equal(out.unmetByVenue.Pacifica.importedAt.reasons['history-unavailable'],0);
  assert.equal(out.feedbackPeople['comparison-unclear'],1);
  assert.equal(out.unmetPeople.comparedAt.withReason,0);
  assert.equal(report(s,5).unmetByVenue.Pacifica.importedAt.unanswered,1);
  for (const group of [out.unmetPeople,...Object.values(out.unmetByVenue)]) for (const v of Object.values(group))
    assert.equal(v.notReached,v.withReason+v.unanswered+v.awaitingPriorStage);
  for (const invalid of [
    [{stage:'installedAt',reportedAt:at(3),reason:'install-blocked'}],
    [{stage:'importedAt',reportedAt:at(2),reason:'sizing-helpful'}],
    [{stage:'comparedAt',reportedAt:at(3),reason:'other-blocker'}],
    [{stage:'importedAt',reportedAt:at(3),reason:null},{stage:'importedAt',reportedAt:at(3),reason:'other-blocker'}],
  ]) {pacifica.blockers=invalid;assert.throws(()=>report(s));}
});
