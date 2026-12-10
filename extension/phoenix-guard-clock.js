// The guard needs evidence that two full PDA responses at one chain coordinate
// agree, including markets other than the one selected. Keep only digests in
// browser-session storage. Nothing here grants a tab permission to observe.
import { erasureKey } from './storage.js';
import { decimal, textAmount } from './decimal.js';

export async function phoenixClockKey(account) {
  const [, hash] = await erasureKey({ venue: 'phoenix', account });
  return 'perp-atlas/phoenix-guard-clock/' + hash;
}
export async function digest(value) {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const sum = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(sum), b => b.toString(16).padStart(2, '0')).join('');
}
const occupancy = value => Array.isArray(value) ? Boolean(value.length) : null;
const ordered = (rows, project) => Array.isArray(rows) ? rows.map(row => JSON.stringify(project(row))).sort() : null;
const size = value => ['number','string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value))
  ? textAmount(decimal(value)) : value == null ? null : 'invalid';

export function phoenixStateDigest(state, pdaIndex) {
  const subaccounts = ordered(state.subaccounts, sub => [
    sub?.subaccountIndex, sub?.traderPdaIndex ?? pdaIndex, ...['orders','splines','triggers'].map(k => occupancy(sub?.[k])),
    ordered(sub?.positions, leg => [
      leg?.symbol, leg?.traderPdaIndex ?? pdaIndex, leg?.subaccountIndex ?? sub?.subaccountIndex,
      leg && /^-?\d{1,20}$/.test(leg.basePositionLots) &&
        (typeof leg.basePositionLots === 'string' || Number.isSafeInteger(leg.basePositionLots))
        ? String(BigInt(leg.basePositionLots)) : 'invalid',
      size(leg?.basePositionUnits), ...['takeProfitTriggers','stopLossTriggers','conditionalTakeProfitTriggers',
        'conditionalStopLossTriggers'].map(k => occupancy(leg?.[k])),
    ]),
  ]);
  return digest([state.capabilities?.state, subaccounts]);
}

export function createPhoenixClock(session) {
  const memory = new Map(); // Standalone guard services without an extension storage area.
  async function change(account, operation) {
    if (session === undefined) {
      const saved = memory.get(account) || {};
      const result = operation(saved);
      if (result) memory.set(account, saved);
      else memory.delete(account);
      return result;
    }
    if (!session) throw Error('Phoenix guard session storage is unavailable');
    const key = await phoenixClockKey(account);
    return navigator.locks.request(key, async () => {
      const saved = (await session.get(key))[key] ?? {};
      const before = JSON.stringify(saved);
      const result = operation(saved);
      if (!result) await session.remove(key);
      else if (JSON.stringify(saved) !== before) await session.set({[key]:saved});
      return result;
    });
  }
  return { change, forget:account => change(account, () => null) };
}
