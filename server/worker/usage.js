import { createHash } from 'node:crypto';
import { ApiError } from '../market-data.js';

const day = 86_400_000;
// Longer than the 15s upstream timeout. If the object is restarted mid-flight,
// release the lock after this interval but keep the full cost reservation.
const lease = 30_000;

// Public reviews and invitees have separate Durable Objects. Keep all checks
// and the insert in the same synchronous turn before calling the model.
export function createWorkerUsage({ sql, now = Date.now, budgetMicros = 10_000_000, publicReviews = false }) {
  if (!Number.isSafeInteger(budgetMicros) || budgetMicros < 0) throw Error('Invalid usage budget');
  sql.exec(`CREATE TABLE IF NOT EXISTS explanation_usage (
    user_id TEXT NOT NULL, request_hash TEXT NOT NULL, at_ms INTEGER NOT NULL,
    tier TEXT NOT NULL CHECK (tier IN ('standard', 'detail')),
    cost INTEGER NOT NULL CHECK (cost >= 0), pending INTEGER NOT NULL,
    PRIMARY KEY (user_id, request_hash)
  )`);
  sql.exec('CREATE INDEX IF NOT EXISTS usage_by_user ON explanation_usage(user_id, at_ms)');
  sql.exec('CREATE INDEX IF NOT EXISTS usage_by_time ON explanation_usage(at_ms)');

  function dailyRemaining(user, at) {
    const start = Math.floor(at / day) * day;
    const left = { standard: 10, detail: 2 };
    for (const row of sql.exec(`SELECT tier, count(*) AS used FROM explanation_usage
      WHERE user_id = ? AND at_ms >= ? AND at_ms < ? GROUP BY tier`, user, start, start + day))
      left[row.tier] -= row.used;
    return left;
  }

  function remaining(user, at = now()) {
    // Published betas require a positive integer for the next single-use
    // review. This compatibility value never controls spending or admission.
    if (publicReviews) return { standard: 1, standardDailyLimit: null, detail: 2 };
    return dailyRemaining(user, at);
  }

  function reserve(user, requestId, tier, cost) {
    const at = now();
    const hash = createHash('sha256').update(requestId.toLowerCase()).digest('hex');
    sql.exec('DELETE FROM explanation_usage WHERE at_ms <= ?', at - 7 * day);
    if (sql.exec('SELECT 1 FROM explanation_usage WHERE user_id = ? AND request_hash = ?', user, hash).toArray().length)
      throw new ApiError(409, 'duplicate_request');
    if (sql.exec(`SELECT 1 FROM explanation_usage WHERE user_id = ? AND at_ms > ?
      AND pending = 1 LIMIT 1`, user, at - lease).toArray().length) throw new ApiError(429, 'busy');
    if (!(publicReviews && tier === 'standard') && dailyRemaining(user, at)[tier] <= 0)
      throw new ApiError(429, 'quota_exceeded');
    const [{ spent }] = sql.exec('SELECT coalesce(sum(cost), 0) AS spent FROM explanation_usage').toArray();
    if (spent + cost > budgetMicros) throw new ApiError(429, 'budget_exceeded');
    sql.exec(`INSERT INTO explanation_usage (user_id, request_hash, at_ms, tier, cost, pending)
      VALUES (?, ?, ?, ?, ?, 1)`, user, hash, at, tier, cost);
    return actual => {
      const charged = Number.isSafeInteger(actual) && actual >= 0 ? actual : cost;
      sql.exec(`UPDATE explanation_usage SET pending = 0, cost = ?
        WHERE user_id = ? AND request_hash = ? AND at_ms = ? AND pending = 1`, charged, user, hash, at);
    };
  }
  return { remaining, reserve };
}
