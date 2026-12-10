import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';

// Guard reads page to exhaustion without publishing private history or a
// resumable cursor. The venue adapter checks every response and cursor.
export const guardPages = {
  async read(stream, cursor, load, inspect) {
    const page = await load();
    await inspect(page);
    return page;
  },
};

const exactUsd = value => typeof value === 'string' && /^-?\d{1,38}(?:\.\d{1,30})?$/.test(value);
const stamp = (time, subMs) => JSON.stringify([time, subMs ?? '']);
export const uncertainCash = () => tr('全市場の受払の計上時刻・受領・USD換算を確認できない区間があります。',
  'Some account receipts have an unverified posting time, receipt or USD conversion.');

// The caller separately verifies account-wide pagination and continuity. Within
// that coverage, put an unknown at its earliest possible posting instant; a
// later gap cannot erase a crossing already proved by the complete prefix.
export function postingDayEvidence(postings, start, now, { sources: includeSources = false } = {}) {
  const times = new Map();
  let incomplete = false;
  for (const r of postings) {
    let time = r.postedAt, subMs = r.subMs ?? '';
    let known = !r.reason && exactUsd(r.usdAmount);
    if (time == null) {
      if ((r.intervalEnd != null && r.intervalEnd < start) || r.intervalStart > now) continue;
      const verifiedZero = exactUsd(r.usdAmount) && decimal(r.usdAmount) === 0n;
      if (verifiedZero && (known || r.singleReceipt === true && r.reason === 'posting_time_unknown')) continue;
      time = Math.max(start, r.intervalStart ?? start);
      subMs = '';
      known = false;
    }
    if (!Number.isSafeInteger(time) || typeof subMs !== 'string' || !/^\d*$/.test(subMs))
      return { dailyComplete: false, cashflows: [], dailyReason: uncertainCash() };
    subMs = subMs.replace(/0+$/, '');
    if (time < start || time > now || time === now && subMs) continue;
    if (!known) incomplete = true;
    const when = stamp(time, subMs);
    if (!times.has(when)) times.set(when, new Map());
    const sources = times.get(when);
    const key = JSON.stringify([r.symbol, r.sourceType, r.idScope, r.sourceId]);
    const row = sources.get(key) ?? { time, subMs, symbol: r.symbol, sourceType: r.sourceType, sourceId: r.sourceId,
      idScope: r.idScope, amount: 0n, orderByHistoryId: r.orderByHistoryId, accountSequence: r.accountSequence, sourceOrder: r.sourceOrder };
    if (row.accountSequence !== r.accountSequence) row.accountSequence = null;
    if (row.sourceOrder !== r.sourceOrder) row.sourceOrder = null;
    if (!r.orderByHistoryId) row.orderByHistoryId = false;
    row.amount = known && row.amount != null ? row.amount + decimal(r.usdAmount) : null;
    sources.set(key, row);
  }
  const cashflows = [];
  for (const sources of times.values()) {
    const rows = [...sources.values()];
    const singleMarket = rows.every(r => r.symbol === rows[0].symbol);
    // Direct Pacifica history IDs order receipts within one market and
    // endpoint only. Their native values can exceed Number.MAX_SAFE_INTEGER.
    if (singleMarket && rows.every(r => r.orderByHistoryId && r.sourceType === rows[0].sourceType) &&
        new Set(rows.map(r => r.sourceId)).size === rows.length) {
      rows.sort((a,b) => BigInt(a.sourceId) < BigInt(b.sourceId) ? -1 : 1);
      rows.forEach((row,i) => { row.sourceOrder = i; });
    }
    const sequenceKey = rows.every(r => Number.isSafeInteger(r.accountSequence)) ? 'accountSequence' :
      singleMarket && rows.every(r => Number.isSafeInteger(r.sourceOrder)) ? 'sourceOrder' : null;
    for (const r of rows) cashflows.push({ time: r.time, ...(r.subMs && { subMs: r.subMs }),
      amount: r.amount == null ? null : textAmount(r.amount), ...(sequenceKey && { sequence: r[sequenceKey] }),
      ...(includeSources && { symbol: r.symbol, sourceId: r.sourceId, sourceType: r.sourceType, idScope: r.idScope,
        accountSequence: r.accountSequence, sourceOrder: r.sourceOrder }) });
  }
  return { dailyComplete: true, cashflows, ...(incomplete && { dailyReason: uncertainCash() }) };
}
