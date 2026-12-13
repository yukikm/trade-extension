import test from 'node:test';
import assert from 'node:assert/strict';
import { listInterventions, writeIntervention } from '../extension/interventions.js';

const account = '1'.repeat(32), other = '1'.repeat(31) + '2';
const now = Date.UTC(2026, 11, 10, 12);
function area() {
  const data = new Map();
  return {
    getKeys: async () => [...data.keys()],
    get: async keys => Object.fromEntries((Array.isArray(keys) ? keys : [keys])
      .filter(k => data.has(k)).map(k => [k, structuredClone(data.get(k))])),
    set: async entries => Object.entries(entries).forEach(([k, v]) => data.set(k, structuredClone(v))),
    remove: async key => data.delete(key),
  };
}
function fixture() {
  const pending = new Map();
  const locks = { request(key, update) {
    const save = (pending.get(key) ?? Promise.resolve()).then(update);
    pending.set(key, save.catch(() => {}));
    return save;
  } };
  const options = { locks, clock:() => now, local:area(), session:area() };
  const write = (input, venue = 'bulk') => writeIntervention(venue, { account, ...input }, options);
  const list = (venue = 'bulk') => listInterventions(venue, options.local);
  return { write, list, options };
}
const pause = {
  operation:'pause', side:'long', quantity:'1.000000000000000001', at:now, dailyUntil:now + 600000,
  cooldownUntil:now + 1500000, ruleVersion:2,
};
test('pause records keep the original market across symbols and reject malformed tickers', async () => {
  const { write, list } = fixture();
  const { token } = await write({ operation:'start' });
  for (const symbol of ['SOL','BTC','ETH','DOGE','1000PEPE']) await write({ ...pause, token, symbol });
  await assert.rejects(write({ ...pause, token, symbol:'DOGE/USDT' }));
  const [group] = await list();
  assert.deepEqual(group.records.map(row => row.symbol), ['1000PEPE','DOGE','ETH','BTC','SOL']);
});

test('journal only persists paused actions with prior tab consent and a minimal, language-independent record', async () => {
  const { write, list } = fixture();
  await assert.rejects(write(pause));
  const { token } = await write({ operation:'start' });
  assert.deepEqual(await list(), []);
  const saved = await write({ ...pause, token, identityChannel:'unwanted', rawHistory:'unwanted', outcome:'continued' });
  const [group] = await list();
  assert.equal(group.account, account);
  assert.equal(group.venue, 'bulk');
  assert.deepEqual(group.records, [{
    ...saved, at:now, quantity:pause.quantity, dailyUntil:pause.dailyUntil, cooldownUntil:pause.cooldownUntil,
    ruleVersion:2, side:'long', outcome:'unanswered',
  }]);
  assert.equal(JSON.stringify(group).includes(token), false);
  assert.equal(JSON.stringify(group).includes('unwanted'), false);
});

test('daily tracking, invalid scope, non-positive sizes and stale or inactive evidence cannot produce a pause record', async () => {
  const { write, list } = fixture();
  const { token } = await write({ operation:'start' });
  for (const extra of [
    { dailyOnly:true }, { account:'abcd' }, { account:other }, { subaccount:1 }, { pdaIndex:1 },
    { at:now - 60001 }, { at:now + 1 }, { quantity:'1e10' }, { quantity:'0' }, { quantity:'-1' },
    { side:'sell' }, { dailyUntil:null, cooldownUntil:null }, { cooldownUntil:now }, { ruleVersion:-1 },
  ]) await assert.rejects(write({ ...pause, token, ...extra }));
  await assert.rejects(write({ ...pause, token }, 'jupiter'));
  await assert.rejects(write({ operation:'start' }, 'unknown'));
  assert.deepEqual(await list(), []);
});

test('concurrent tabs preserve both pauses, isolate scopes, and cannot overwrite another response with stale state', async () => {
  const { write, list } = fixture();
  const { token } = await write({ operation:'start' });
  const peer = await write({ operation:'start' });
  assert.equal(peer.token, token);
  const [a, b] = await Promise.all([write({ ...pause, token }), write({ ...pause, token, side:'short' })]);
  const { token:otherToken } = await write({ operation:'start', account:other });
  await write({ ...pause, token:otherToken, account:other });
  const { token:pacifica } = await write({ operation:'start' }, 'pacifica');
  await write({ ...pause, token:pacifica }, 'pacifica');
  const answer = ({ id, revision }, outcome) => ({ operation:'answer', id, expectedRevision:revision, outcome });
  await assert.rejects(write({ ...answer(a, 'skipped'), account:other }));
  await assert.rejects(write(answer(a, 'skipped'), 'pacifica'));
  await assert.rejects(write(answer(a, 'confirmed-fill')));
  const first = await write(answer(a, 'skipped'));
  await assert.rejects(write(answer(a, 'continued')));
  await write(answer(first, 'reduced'));
  await write(answer(b, 'continued'));
  assert.deepEqual((await list()).find(g => g.account === account).records.map(row => row.outcome).sort(),
    ['continued', 'reduced']);
  assert.equal((await list()).find(g => g.account === other).records[0].outcome, 'unanswered');
  assert.equal((await list('pacifica'))[0].records[0].outcome, 'unanswered');
});

test('confirmed removal rejects stale views, fences pending appends and answers even after fresh consent, preserves other accounts', async () => {
  const { write, list, options } = fixture();
  const { token } = await write({ operation:'start' });
  const first = await write({ ...pause, token });
  const before = (await list())[0];
  await write({ ...pause, token, side:'short' });
  const deletion = { operation:'delete', expectedRevision:before.revision, confirmed:true };
  await assert.rejects(write(deletion));
  deletion.expectedRevision = (await list())[0].revision;
  await assert.rejects(write({ ...deletion, confirmed:false }));
  const { token:otherToken } = await write({ operation:'start', account:other });
  await write({ ...pause, token:otherToken, account:other });
  await write(deletion);
  assert.equal((await options.session.getKeys()).some(k => k.endsWith(account)), false);
  assert.equal((await options.local.getKeys()).some(k => k.endsWith(account)), false);
  const renewed = await write({ operation:'start' });
  await assert.rejects(write({ ...pause, token }));
  await assert.rejects(write({ operation:'answer', id:first.id, expectedRevision:first.revision, outcome:'continued' }));
  assert.deepEqual((await list()).map(group => group.account), [other]);
  await write({ ...pause, token:renewed.token });
  assert.equal((await list()).find(g => g.account === account).records.length, 1);
});

test('retention uses the newest 100 pauses per account and late answers cannot restore expired rows', async () => {
  const { write, list } = fixture();
  const { token } = await write({ operation:'start' });
  const first = await write({ ...pause, token, at:now - 200 });
  for (let i = 0; i < 100; i++) await write({ ...pause, token, at:now - i });
  const [group] = await list();
  assert.equal(group.records.length, 100);
  assert.equal(group.records.at(-1).at, now - 99);
  await assert.rejects(write({ operation:'answer', id:first.id, expectedRevision:first.revision, outcome:'skipped' }));
});


test('Phoenix and GMTrade journals accept scoped cooldowns and reject unverified daily triggers', async () => {
  const { write, list } = fixture();
  for (const venue of ['phoenix', 'gmtrade']) {
    const { token } = await write({ operation:'start' }, venue);
    await assert.rejects(write({ ...pause, token }, venue));
    await assert.rejects(write({ ...pause, token, dailyUntil:null, subaccount:1 }, venue));
    await write({ ...pause, token, dailyUntil:null }, venue);
    assert.equal((await list(venue))[0].records.length, 1);
    await write({ ...pause, token, dailyBasis:'closed-positions' }, venue);
    assert.equal((await list(venue))[0].records[0].dailyBasis, 'closed-positions');
  }
});
