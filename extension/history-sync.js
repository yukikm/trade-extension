import { tr } from './i18n.js';
import { parseHistory, sourceEventKey } from './review.js';

// A checkpoint belongs to one complete, direct import. Never infer provenance
// from a matching public address, order ID or a user-supplied JSON file.
export const sameSource = (a, b) => a.venue === b.venue && a.account === b.account && a.importSource !== 'file' && b.importSource !== 'file';
const normalized = events => parseHistory({ version: 1, startsFlat: true, events }, { allowSettlements: true }).events;
const slotOf = e => Number(e.id.split(':')[0]);
const validSlot = value => Number.isSafeInteger(value) && value >= 0;
export const historyDigest = async value => {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
  return Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
};

// HTTP 206 or Content-Range invalidates a complete-looking JSON envelope.
// Track responses even on endpoints where malformed snapshots are caught.
export function watchCoverage(fetcher) {
  let partial = false;
  return {
    get partial() { return partial; },
    async read(...args) {
      const response = await fetcher(...args);
      partial ||= response.status === 206 || response.headers?.has('Content-Range') === true;
      return response;
    },
  };
}

export function syncFailed() {
  throw Error(tr('差分の連続性を確認できません。保存済みの履歴は変更していません。「履歴を取得」から再照合してください。',
    'Could not verify continuity. Saved history is unchanged. Use Load history to recheck all records.'));
}

export function syncPoint(file, venue, account) {
  const points = file?.syncPoints;
  if (!Array.isArray(points)) return null;
  const matches = points.filter(p => p?.version === 1 && p.venue === venue && p.account === account);
  if (matches.length !== 1) return null;
  const [p] = matches;
  if (!['bulk', 'pacifica'].includes(venue) || !Number.isSafeInteger(p.checkedAt) || p.checkedAt <= 0 ||
      p.checkedAt > 8.64e15 || !validSlot(p.from) || !validSlot(p.through) || p.from > p.through ||
      (venue === 'pacifica' && p.through > 8.64e15) ||
      (p.verifiedFrom != null && (venue !== 'bulk' || !validSlot(p.verifiedFrom) || p.verifiedFrom > p.from)) ||
      !Number.isSafeInteger(p.count) || p.count <= 0 || !/^[a-f0-9]{64}$/.test(p.hash) ||
      !Array.isArray(p.blocked) || !p.blocked.every(id => typeof id === 'string')) return null;
  return p;
}

function checkpointDigest({ version, venue, account, from, through, checkedAt, blocked, verifiedFrom }, events) {
  // Include negative order evidence. A corrupted checkpoint must never restore
  // eligibility to an order that the exchange had disqualified.
  return historyDigest([version, venue, account, from, through, checkedAt, blocked, events, ...(verifiedFrom != null ? [verifiedFrom] : [])]);
}

export async function createSyncPoint(venue, account, input, { through, from, blocked = [], checkedAt = Date.now(), previous } = {}) {
  const events = normalized(input);
  if (!events.length || events.some(e => !sameSource(e, { venue, account }) || e.planId)) return null;
  if (venue === 'bulk') {
    if (!validSlot(through) || !validSlot(from) || from > through ||
        events.some(e => !/^\d+:\d+$/.test(e.id) || !validSlot(slotOf(e)) || slotOf(e) > through)) return null;
  } else if (venue === 'pacifica') {
    if (events.some(e => e.subaccount != null || !/^\d+$/.test(e.id))) return null;
    through = events.at(-1).time;
    from ??= events[0].time;
  } else return null;
  const point = { version: 1, venue, account, from, through, checkedAt, count: events.length, blocked };
  // Retain earlier verified slots when the new window touches the verified
  // prefix. Legacy checkpoints can only attest to their stored lower bound.
  const prior = venue === 'bulk' && syncPoint({ syncPoints: [previous] }, venue, account);
  if (prior && from <= prior.through + 1 && through >= (prior.verifiedFrom ?? prior.from) - 1) {
    const earliest = Math.min(from, prior.verifiedFrom ?? prior.from);
    if (earliest < from) point.verifiedFrom = earliest;
  }
  return { ...point, hash: await checkpointDigest(point, events) };
}

export async function prepareSync(file, venue, account) {
  const point = syncPoint(file, venue, account);
  if (!point) syncFailed();
  const events = file.events.filter(e => sameSource(e, point));
  if (events.length !== point.count || await checkpointDigest(point, normalized(events)) !== point.hash) syncFailed();
  // Re-read a trailing slice (up to one Pacifica page), including every row
  // sharing the boundary. No guessed cursor, no timestamp-derived BULK ID.
  const marks = venue === 'bulk' ? events.map(slotOf) : events.filter(e => e.type === 'fill').map(e => e.time);
  marks.sort((a, b) => b - a);
  const boundary = marks[Math.min(200, Math.ceil(marks.length / 10)) - 1];
  if (!validSlot(boundary) || boundary > point.through) syncFailed();
  return { point, events, boundary, revision: file.revision };
}

// A late row is allowed if replay and venue totals agree. A missing or
// changed row needs a fresh full lookup, never silent deletion or correction.
const eventKey = sourceEventKey;
export function reconciliationMismatch(events, message) {
  let oldest = Infinity, newest = -Infinity;
  for (const row of events) { oldest = Math.min(oldest, row.time); newest = Math.max(newest, row.time); }
  const error = Error(message);
  error.reconciliation = { count: events.length, oldest, newest };
  return error;
}

export function checkFullHistory(previous, incoming, source, range) {
  const ids = new Set(incoming.map(eventKey));
  const missing = previous.filter(row => sameSource(row, source) && !ids.has(eventKey(row)) &&
    (!range || (range.from <= slotOf(row) && slotOf(row) <= range.through)));
  if (missing.length) throw reconciliationMismatch(missing,
    tr(`全件照合で保存済みの明細${missing.length}件を再確認できません。元の履歴を維持しました。`,
      `Full reconciliation could not confirm ${missing.length} previously saved records. Saved history is unchanged.`));
}

export function verifyRetained(previous, input) {
  const next = new Map(normalized(input).map(e => [eventKey(e), JSON.stringify(e)]));
  const changed = normalized(previous).filter(event => next.get(eventKey(event)) !== JSON.stringify(event));
  if (changed.length) throw reconciliationMismatch(changed, tr(
    '差分の連続性を確認できません。保存済みの履歴を維持しました。全件を再照合してください。',
    'Could not verify continuity. Saved history is unchanged. Recheck all records.'));
}

export function nextSyncPoints(old, combined, imported, source, mode) {
  // Source metadata is provided by the account form only. A normal JSON
  // replacement invalidates every checkpoint it touches, including ISO lanes.
  const touched = new Set(imported.events.filter(e => e.importSource !== 'file').map(e => JSON.stringify([e.venue, e.account])));
  if (source?.venue === 'pacifica' && syncPoint(old, source.venue, source.account)) {
    // Even a full manual load can return a truncated but balanced ledger. A
    // full check may update an amount, but cannot erase a known event ID.
    checkFullHistory(old.events, imported.events, source);
  }
  const points = (old.syncPoints ?? []).filter(p => p && !touched.has(JSON.stringify([p.venue, p.account])));
  if (source && combined.events.filter(e => sameSource(e, source)).length === source.count) {
    const previous = mode && syncPoint(old, source.venue, source.account);
    if (!previous) points.push(mode ? { ...source, mode } : source);
    else {
      const saved = new Map(normalized(old.events.filter(e => sameSource(e, source)))
        .map(e => [eventKey(e), JSON.stringify(e)]));
      let corrected = 0, late = 0;
      for (const event of normalized(imported.events.filter(e => sameSource(e, source)))) {
        const prior = saved.get(eventKey(event));
        if (prior != null && prior !== JSON.stringify(event)) corrected++;
        const at = source.venue === 'bulk' ? slotOf(event) : event.time;
        const inPriorRange = at <= previous.through && (source.venue !== 'bulk' || at >= (previous.verifiedFrom ?? previous.from));
        if (prior == null && inPriorRange) late++;
      }
      points.push({ ...source, mode, reconciliation: { previousMode: previous.mode ?? null,
        previousCheckedAt: previous.checkedAt, corrected, late } });
    }
  }
  return points;
}
