import assert from 'node:assert/strict';
import test from 'node:test';
import { withGuardHistoryRead, withGuardHistoryUpdate } from '../extension/guard-history-update.js';
import { createGuardService } from '../extension/guard-evidence.js';

const account = '11111111111111111111111111111111';
const other = 'Fpa3oVuL3UzjNANAMZZdmrn6D1Zhk83GmBuJpuAWG51F';
const scope = { venue: 'pacifica', account };

// Node 22 does not expose navigator.locks. Exercise the browser lock protocol
// with an in-process exclusive holder so the package's supported engines agree.
function lockManager() {
  const held = new Set();
  return { async request(name, options, cb) {
    if (typeof options === 'function') {
      assert.ok(!held.has(name));
      held.add(name);
      try { return await options({ name, mode: 'exclusive' }); }
      finally { held.delete(name); }
    }
    assert.deepEqual(options, { mode: 'shared', ifAvailable: true });
    return cb(held.has(name) ? null : { name, mode: 'shared' });
  } };
}

test('recomputation prevents reads only in the affected scope and starts after invalidation', async () => {
  const locks = lockManager(), steps = [];
  const read = (venue, owner) => withGuardHistoryRead(venue, owner, () => 'fresh', locks);
  await withGuardHistoryUpdate([scope, scope], async () => {
    steps.push('recompute');
    await assert.rejects(read('pacifica', account));
    assert.equal(await read('phoenix', account), 'fresh');
    assert.equal(await read('pacifica', other), 'fresh');
  }, { installed: true, locks, notify: async accounts => {
    assert.deepEqual(accounts, [scope]);
    steps.push('invalidate'); return { ok: true };
  } });
  assert.deepEqual(steps, ['invalidate', 'recompute']);
  assert.equal(await read('pacifica', account), 'fresh');
});

test('a failed invalidation leaves the writer unpublished and releases the read lock', async () => {
  const locks = lockManager();
  await assert.rejects(withGuardHistoryUpdate([scope], () => assert.fail(), {
    installed: true, locks, notify: async () => ({ ok: false }),
  }));
  assert.equal(await withGuardHistoryRead('pacifica', account, () => 'allowed', locks), 'allowed');
});

test('an account revision invalidates every subaccount evidence cache without expiring peer accounts', async () => {
  let calls = 0;
  const guard = createGuardService({ clock: () => Date.UTC(2026, 11, 10),
    readHistory: async () => { calls++; return { closes: [], closesComplete: true }; }, readPosition: async () => '0' });
  const req = { timeZone: 'UTC', lossThreshold: '1', cooldownMs: 60000 };
  async function checkAll() {
    for (const [owner, subaccount] of [[account, 0], [account, 1], [other, 0]])
      await guard('phoenix', { ...req, account: owner, subaccount });
  }
  await checkAll();
  await checkAll();
  assert.equal(calls, 3);
  guard.invalidateAccount('phoenix', account);
  await checkAll();
  assert.equal(calls, 5);
});
