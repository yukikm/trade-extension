import assert from 'node:assert/strict';
import test from 'node:test';
import {createGuardSettings} from '../extension/guard-settings.js';

const account = '11111111111111111111111111111111';
const other = '11111111111111111111111111111112';
const input = {operation:'save', account, dailyLimit:'100', lossThreshold:'25.50', cooldownMs:1800000,
  timeZone:'Asia/Tokyo', expectedRevision:null};
function storage() {
  const data = new Map();
  return {
    getKeys: async () => [...data.keys()],
    get: async ids => Object.fromEntries((Array.isArray(ids) ? ids : [ids]).filter(id=>data.has(id)).map(id=>[id, data.get(id)])),
    set: async entry => Object.entries(entry).forEach(([id,v])=>data.set(id, structuredClone(v))),
    remove: async id => data.delete(id),
  };
}
test('guard settings persist on the device, separate scopes and reject old rule evidence', async () => {
  const area = storage(), service = createGuardSettings(() => area);
  assert.deepEqual(await service.list('phoenix'), []);
  const saved = await service.write('phoenix', {...input, pdaIndex:1, subaccount:5});
  assert.equal(saved.version, 1);
  const resumed = createGuardSettings(() => area);
  assert.equal((await resumed.read('phoenix', {...input, pdaIndex:1, subaccount:5})).revision, saved.revision);
  for (const [venue,config] of [['bulk',input], ['phoenix',input], ['phoenix',{...saved.config, account:other}],
    ['phoenix',{...saved.config, pdaIndex:0}], ['phoenix',{...saved.config, subaccount:4}]])
    assert.equal(await resumed.read(venue,config), null);
  assert.deepEqual(await resumed.list('bulk'), []);
  assert.equal((await resumed.current('phoenix', {...saved.config, ruleRevision:saved.revision})).matches, true);
  assert.equal((await resumed.current('phoenix', {...saved.config, cooldownMs:60000, ruleRevision:saved.revision})).matches, false);
  assert.equal((await resumed.current('phoenix', saved.config)).matches, false);
  assert.equal((await resumed.current('bulk', input)).matches, true);
});

test('overwrites and removal require explicit confirmation of the current revision', async () => {
  const area = storage(), store = createGuardSettings(() => area);
  const initial = await store.write('bulk', input);
  const change = {...input, lossThreshold:'', dailyLimit:'', expectedRevision:initial.revision, confirmed:true};
  await assert.rejects(store.write('bulk', {...change, confirmed:false}), /確認/);
  await assert.rejects(store.write('bulk', {...change, expectedRevision:null}), /別のタブ/);
  const [a,b] = await Promise.allSettled([store.write('bulk', change), store.write('bulk', change)]);
  assert.deepEqual([a.status,b.status], ['fulfilled','rejected']);
  const latest = a.value;
  assert.equal(latest.version, 2);
  assert.notEqual(latest.revision, initial.revision);
  assert.equal(latest.config.cooldownMs, 0);
  assert.equal((await store.current('bulk', {...initial.config, ruleRevision:initial.revision})).matches, false);
  const remove = {operation:'delete', account, expectedRevision:latest.revision};
  await assert.rejects(store.write('bulk',remove), /確認/);
  await store.write('bulk',{...remove, confirmed:true});
  assert.deepEqual(await area.getKeys(), []);
  const again = await store.write('bulk', input);
  assert.notEqual(again.revision, initial.revision);
  await assert.rejects(store.write('bulk',change), /別のタブ/);
});

test('invalid settings never overwrite a scope', async () => {
  const area = storage(), store = createGuardSettings(() => area);
  for (const extra of [{account:'truncated…'}, {pdaIndex:1}, {dailyLimit:'-1'}, {lossThreshold:'2e3'},
    {cooldownMs:1}, {cooldownMs:60001}, {timeZone:'Unknown/City'}]) {
    await assert.rejects(async()=>store.write('bulk',{...input,...extra}));
  }
  assert.deepEqual(await store.list('bulk'), []);
});

test('cooldown-only tabs can use a legacy rule without rewriting its daily limit or accepting stale evidence', async () => {
  const area = storage(), store = createGuardSettings(() => area);
  for (const venue of ['phoenix', 'gmtrade', 'bulk']) {
    const legacy = await store.write(venue, input);
    const message = {...legacy.config, dailyLimit:'', ruleRevision:legacy.revision};
    assert.equal((await store.current(venue, message)).matches, venue !== 'bulk');
    assert.equal((await store.current(venue, {...message, ruleRevision:null})).matches, false);
    assert.equal((await store.current(venue, {...message, lossThreshold:'12'})).matches, false);
    assert.deepEqual(await store.read(venue, input), legacy);
  }
});

test('final-close basis is versioned and cannot be confused with a legacy or cashflow limit', async () => {
  const store = createGuardSettings(() => storageArea);
  const storageArea = storage();
  const daily = {...input, dailyBasis:'closed-positions'};
  await assert.rejects(store.write('bulk', daily));
  for (const venue of ['phoenix','gmtrade']) {
    const saved = await store.write(venue, daily);
    const message = {...saved.config, ruleRevision:saved.revision};
    assert.equal(saved.config.dailyBasis, daily.dailyBasis);
    assert.equal((await store.current(venue, message)).matches,true);
    assert.equal((await store.current(venue, {...message, dailyBasis:undefined})).matches,false);
    assert.equal((await store.current(venue, {...message, dailyBasis:undefined, dailyLimit:''})).matches,false);
  }
});

test('the posting-day limit has its own revision and survives reloading on each venue', async () => {
  for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) {
    const area = storage();
    const service = createGuardSettings(() => area);
    const original = await service.write(venue, input);
    const posted = await service.write(venue, {...input, dailyBasis:'posted-cashflows', confirmed:true,
      expectedRevision:original.revision});
    assert.equal(posted.version, 2);
    const reloaded = createGuardSettings(() => area);
    assert.equal((await reloaded.read(venue, input)).config.dailyBasis, 'posted-cashflows');
    assert.equal((await reloaded.current(venue, {...posted.config, ruleRevision:posted.revision})).matches, true);
    assert.equal((await reloaded.current(venue, {...original.config, ruleRevision:posted.revision})).matches, false);
    assert.equal((await reloaded.current(venue, {...posted.config, ruleRevision:original.revision})).matches, false);
  }
});
