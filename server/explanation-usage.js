import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { ApiError } from './market-data.js';

const day = 86_400_000;
const limits = { standard: 10, detail: 2 };

function readLedger(path) {
  if (!path) return [];
  try {
    const rows = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(rows) || rows.some(row =>
      !Number.isSafeInteger(row.at) || !Number.isSafeInteger(row.cost) || row.cost < 0 ||
      !Object.hasOwn(limits, row.tier) || typeof row.user !== 'string' || typeof row.id !== 'string'
    )) throw Error('Invalid usage ledger');
    return rows;
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
}

// Single local server. Reserve synchronously before the first upstream await.
// A crash or an ambiguous network result leaves the full reservation in place.
export function createUsage({ now, usageFile, budgetMicros = 10_000_000 }) {
  let rows = readLedger(usageFile);
  const busy = new Set();
  function save(next) {
    if (usageFile) {
      mkdirSync(dirname(usageFile), { recursive: true, mode: 0o700 });
      const temporary = usageFile + '.' + randomUUID();
      writeFileSync(temporary, JSON.stringify(next), { mode: 0o600, flag: 'wx', flush: true });
      renameSync(temporary, usageFile);
    }
    rows = next;
  }

  function remaining(user, at = now()) {
    const left = { ...limits };
    for (const row of rows) {
      if (row.user === user && Math.floor(row.at / day) === Math.floor(at / day)) left[row.tier]--;
    }
    return left;
  }

  function reserve(user, requestId, tier, cost) {
    const at = now();
    const recent = rows.filter(row => row.at > at - 7 * day);
    const id = createHash('sha256').update(requestId.toLowerCase()).digest('hex');
    if (recent.some(row => row.user === user && row.id === id)) throw new ApiError(409, 'duplicate_request');
    if (busy.has(user)) throw new ApiError(429, 'busy');
    if (remaining(user, at)[tier] <= 0) throw new ApiError(429, 'quota_exceeded');
    if (recent.reduce((total, row) => total + row.cost, cost) > budgetMicros)
      throw new ApiError(429, 'budget_exceeded');
    const entry = { user, id, at, tier, cost };
    save([...recent, entry]);
    busy.add(user);
    return (actual) => {
      busy.delete(user);
      if (Number.isSafeInteger(actual) && actual >= 0)
        save(rows.map(row => row === entry ? { ...entry, cost: actual } : row));
    };
  }
  return { remaining, reserve };
}
