import { mkdirSync, chmodSync } from 'node:fs';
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
  let closed = false;
  return { ...collection, close() {
    if (closed) return;
    closed = true;
    collection.stop();
    db.close();
  } };
}

export function startFundamentalsCollection(env, path = ':memory:', options = {}) {
  const off = { close() {}, search() { throw new ApiError(503, 'fundamentals_disabled'); } };
  if (!readFundamentalsLicense(env, 'local', options.now?.() ?? Date.now())) return off;
  return openLocalCollection(env, path, options);
}
