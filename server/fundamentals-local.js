import { existsSync, mkdirSync, chmodSync } from 'node:fs';
import { dirname } from 'node:path';
import { createFundamentalsCollection, readFundamentalsLicense } from './fundamentals-collection.js';
import { ApiError } from './market-data.js';

// Use the same synchronous SQL interface as Durable Object SQLite.
export function sqliteAdapter(db) {
  return {
    sql: { exec(query, ...params) {
      const result = db.prepare(query).all(...params);
      return { toArray: () => result };
    } },
    transaction(action) {
      db.exec('BEGIN IMMEDIATE');
      try {
        const result = action();
        db.exec('COMMIT');
        return result;
      }
      catch (error) { db.exec('ROLLBACK'); throw error; }
    },
  };
}

export function openLocalCollection(env, path, options = {}) {
  const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') chmodSync(path, 0o600);
  db.exec('PRAGMA secure_delete = ON');
  const collection = createFundamentalsCollection({
    ...options, env, scope: 'local',
    ...sqliteAdapter(db),
  });
  return { ...collection, close: () => db.close() };
}

export function startFundamentalsCollection(env, path) {
  const off = { close() {}, search() { throw new ApiError(503, 'fundamentals_disabled'); } };
  const enabled = readFundamentalsLicense(env, 'local');
  if (!enabled && !existsSync(path)) return off;
  const collection = openLocalCollection(env, path);
  collection.maintain();
  if (!enabled) {
    collection.close();
    return off;
  }
  let polling;
  const run = () => {
    if (polling) return;
    // A failed round stays a gap. Do not log untrusted upstream content.
    polling = collection.poll().catch(() => false).finally(() => { polling = null; });
  };
  run();
  const timer = setInterval(run, 60_000).unref();
  return { search: collection.search, close() {
    clearInterval(timer);
    collection.stop();
    if (polling) polling.finally(collection.close);
    else collection.close();
  } };
}
