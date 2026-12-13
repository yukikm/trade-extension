import { spotReferenceAsset } from './review-markets.js';
import { isOrderAsset } from './markets.js';
import { journalBaseline } from './review-history.js';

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
      owner: { venue, account, subaccount: subaccount ?? null, positionId, phase,
        revision: journalBaseline(file, venue, account), history: file.revision } };
  }
  const context = make('open', openedAt, openedSubMs, position.openedAfterMs);
  if (!Number.isSafeInteger(closedAt)) return { context };
  const closedSubMs = position.closedSubMs ?? tail(position.events?.at(-1), closedAt);
  return { context, closeContext: {
    ...make('close', closedAt, closedSubMs, position.closedAfterMs), openedAt, openedSubMs,
  } };
}
