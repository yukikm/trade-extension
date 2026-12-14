import { spotReferenceAsset } from './review-markets.js';
import { isOrderAsset } from './markets.js';
import { journalBaseline } from './review-history.js';
import { scopeKey } from './derived-history.js';

// Only the selected phase is posted to the extension worker. In particular,
// the opening context has no close time, outcome, side, quantity or events.
export function positionContexts(position, file) {
  const asset = spotReferenceAsset(position);
  if (!isOrderAsset(asset) || !Number.isSafeInteger(position.openedAt)) return null;
  const { venue, account, subaccount, id: positionId, openedAt, closedAt } = position;
  const tail = (event, time) => event?.time === time ? event.subMs ?? '' : '';
  const openedSubMs = position.openedSubMs ?? tail(position.events?.[0], openedAt);
  function make(phase, time, subMs, afterMs) {
    const end = time - time % 300_000;
    return { kind: 'position', venue, asset, phase, time, subMs, afterMs: !!afterMs,
      start: end - 300_000, end, minutes: 5, mode: 'live',
      owner: { venue, account, subaccount: subaccount ?? null, positionId, phase, scope: scopeKey(position),
        revision: journalBaseline(file, venue, account), history: file.revision } };
  }
  const context = make('open', openedAt, openedSubMs, position.openedAfterMs);
  if (!Number.isSafeInteger(closedAt)) return { context };
  const closedSubMs = position.closedSubMs ?? tail(position.events?.at(-1), closedAt);
  return { context, closeContext: {
    ...make('close', closedAt, closedSubMs, position.closedAfterMs), openedAt, openedSubMs,
    openedAfterMs: context.afterMs,
  } };
}

// The worker reads a single derived position. Compare only the selected
// phase: neither the outcome nor a later close belongs to the opening view.
export function matchesPosition(target, position, file) {
  if (!position || (target.review && target.review.side !== (position.side ?? null))) return false;
  const pair = positionContexts(position, file);
  const saved = target.phase === 'open' ? pair?.context : pair?.closeContext;
  return !!saved && ['asset', 'venue', 'phase', 'time', 'subMs', 'afterMs', 'openedAt', 'openedSubMs', 'openedAfterMs']
    .every(k => saved[k] === target[k]) &&
    JSON.stringify(saved.owner.scope) === JSON.stringify(target.owner?.scope) &&
    ['account', 'subaccount', 'venue', 'phase', 'positionId', 'revision', 'history']
      .every(k => saved.owner[k] === target.owner[k]);
}
