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
