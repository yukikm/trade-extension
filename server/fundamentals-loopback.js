import { createFundamentalsGate, credentials, digest, unavailable } from './fundamentals-api.js';
import { sqliteAdapter, startFundamentalsCollection } from './fundamentals-local.js';
import { parseUniqueJson } from './explanation-model.js';
import { ApiError } from './market-data.js';

export function localFundamentals(config, explanations) {
  const { now, fetcher, modelKey, fundamentalsEnv: env = {} } = config;
  // Only request/cost counters persist. Embedded servers use memory unless
  // explicitly given a budget database; no process starts a news poller.
  const collector = config.fundamentalsCollector ??
    startFundamentalsCollection(env, config.fundamentalsFile, { now, fetcher });
  const timers = new Set(), pending = new Map();
  let db, gate;
  function init() {
    const { DatabaseSync } = process.getBuiltinModule('node:sqlite');
    db = new DatabaseSync(':memory:');
    db.exec('PRAGMA foreign_keys = ON');
    return createFundamentalsGate({
      env, scope: 'local', now, fetcher, modelKey, pending,
      usage: explanations.usage, authenticate: explanations.authenticate,
      search: (input, signal) => collector.search(input, signal),
      invites() {
        const code = env.FUNDAMENTALS_PAIRING_CODE;
        if (typeof code !== 'string' || !/^[A-Za-z0-9_-]{32,128}$/.test(code) ||
            code === config.pairingCode) throw unavailable();
        return new Map([[digest(code), 'local']]);
      },
      ...sqliteAdapter(db),
      schedule(expiresAt) {
        const timer = setTimeout(() => {
          timers.delete(timer);
          gate.clean();
        }, Math.max(1, expiresAt - now()));
        timers.add(timer.unref());
      },
    });
  }

  function check(req) {
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress) ||
        !req.headers.origin || req.headers.origin !== env.FUNDAMENTALS_EXTENSION_ORIGIN)
      throw new ApiError(403, 'forbidden');
    if (!['POST', 'OPTIONS'].includes(req.method)) throw new ApiError(405, 'method_not_allowed');
  }

  async function handle(req, action, readBody, signal) {
    const input = await readBody(req, parseUniqueJson, action === 'unpair');
    const id = credentials(action, input, req.headers.authorization);
    if (!collector) throw unavailable();
    gate ??= init();
    return gate.handle({ action, id, source: 'local', input, origin: req.headers.origin,
      requestId: req.headers['x-request-id'], signal });
  }

  function close() {
    for (const timer of timers) clearTimeout(timer);
    for (const controller of pending.values()) controller.abort();
    db?.close();
    collector?.close();
  }
  return { check, handle, close };
}
