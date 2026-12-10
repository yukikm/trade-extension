import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { createWorkerUsage } from '../server/worker/usage.js';

const day = 86_400_000;

function storage(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  // Match the synchronous iterable cursor returned by Durable Object SQL.
  return { exec(query, ...params) {
    const rows = db.prepare(query).all(...params);
    return { toArray: () => rows, [Symbol.iterator]: () => rows[Symbol.iterator]() };
  } };
}

test('Worker counts both tiers by user and UTC day, including unsettled reservations', t => {
  let at = day - 1;
  const usage = createWorkerUsage({ sql: storage(t), now: () => at });
  for (const [tier, count] of [['standard', 10], ['detail', 2]]) {
    for (let i = 0; i < count; i++) usage.reserve('a', randomUUID(), tier, 100)(50);
    assert.throws(() => usage.reserve('a', randomUUID(), tier, 100), { status: 429, code: 'quota_exceeded' });
  }
  assert.deepEqual(usage.remaining('a'), { standard: 0, detail: 0 });
  assert.deepEqual(usage.remaining('b'), { standard: 10, detail: 2 });
  const finish = usage.reserve('b', randomUUID(), 'detail', 100);
  assert.deepEqual(usage.remaining('b'), { standard: 10, detail: 1 });
  at = day;
  assert.deepEqual(usage.remaining('a'), { standard: 10, detail: 2 });
  assert.deepEqual(usage.remaining('b'), { standard: 10, detail: 2 });
  assert.throws(() => usage.reserve('b', randomUUID(), 'standard', 100), { code: 'busy' });
  finish(50);
  usage.reserve('b', randomUUID(), 'standard', 100)(50);
});

test('Worker shares reservations across users, settles once, and retains unknown costs', t => {
  const sql = storage(t);
  const usage = createWorkerUsage({ sql, budgetMicros: 100 });
  const id = randomUUID();
  const settleA = usage.reserve('a', id, 'standard', 60);
  assert.throws(() => usage.reserve('a', id.toUpperCase(), 'detail', 1), { status: 409, code: 'duplicate_request' });
  assert.throws(() => usage.reserve('a', randomUUID(), 'detail', 1), { status: 429, code: 'busy' });
  assert.throws(() => usage.reserve('b', id, 'detail', 41), { status: 429, code: 'budget_exceeded' });
  const settleB = usage.reserve('b', id, 'detail', 40);
  settleA(10);
  settleA(0);
  settleB();
  usage.reserve('b', randomUUID(), 'standard', 50)(NaN);
  assert.throws(() => usage.reserve('c', randomUUID(), 'detail', 1), { code: 'budget_exceeded' });
  const rows = sql.exec('SELECT request_hash FROM explanation_usage').toArray();
  assert.equal(rows.length, 3);
  assert.ok(rows.every(row => /^[a-f0-9]{64}$/.test(row.request_hash)));
});

test('Worker restart preserves the lease, UTC counts, seven-day spend and request hashes', t => {
  const sql = storage(t);
  let at = 1234567;
  const start = at;
  const restart = () => createWorkerUsage({ sql, now: () => at, budgetMicros: 100 });
  const id = randomUUID();
  const late = restart().reserve('a', id, 'standard', 80);
  const usage = restart();
  assert.deepEqual(usage.remaining('a'), { standard: 9, detail: 2 });
  at += 29_999;
  assert.throws(() => usage.reserve('a', randomUUID(), 'detail', 1), { code: 'busy' });
  at++;
  usage.reserve('a', randomUUID(), 'detail', 20)(20);
  at = start + 7 * day - 1;
  assert.throws(() => usage.reserve('b', randomUUID(), 'standard', 1), { code: 'budget_exceeded' });
  assert.throws(() => usage.reserve('a', id, 'standard', 1), { code: 'duplicate_request' });
  at++;
  const next = usage.reserve('a', id, 'standard', 80);
  // A late completion must never release a newer request using the same ID.
  late(0);
  assert.throws(() => usage.reserve('a', randomUUID(), 'standard', 1), { code: 'busy' });
  next(80);
  assert.throws(() => usage.reserve('b', randomUUID(), 'standard', 1), { code: 'budget_exceeded' });
  at += 30_000;
  usage.reserve('b', randomUUID(), 'standard', 20)(20);
});
