// Keep derived associations out of the imported snapshots. In particular,
// Phoenix hashes the original events when it decides whether to reuse them.
import { positivePrice, decimal, numeric } from './decimal.js';
import { gmtradeSymbol } from './gmtrade-settlement.js';

function canLink(p, e) {
  if (typeof e.id !== 'string' || !e.id || !['新規', '増玉'].includes(e.action)) return false;
  if (p.venue === 'phoenix') return e.type === 'fill' && positivePrice(e.price) && positivePrice(e.quantity) &&
    numeric(e.fee) && e.side === (p.side === 'long' ? 'buy' : 'sell') &&
    !(e.action === '新規' && p.reversedFrom);
  if (p.venue === 'jupiter') return e.type === 'usdFill' && positivePrice(e.sizeUsd) && positivePrice(e.price) &&
    numeric(e.fee) && numeric(e.borrow);
  // A local transaction file is not independently verified by the exchange.
  return p.venue === 'gmtrade' && e.type === 'gmtrade' && ['indexer','rpc'].includes(p.historySource) &&
    p.symbol === gmtradeSymbol(p.market) && e.market === p.market && e.side === p.side && e.order &&
    numeric(e.beforeUsd) && numeric(e.afterUsd) && decimal(e.afterUsd) > decimal(e.beforeUsd);
}

export function withNativeReferences(positions) {
  // Older snapshots do not carry reversal metadata. An identical key
  // on an exit and a new entry is still an ambiguous split reversal.
  const key = (p,e) => JSON.stringify([p.account, p.subaccount, p.symbol, e.id]);
  const exits = new Set(positions.closed.filter(p => p.native && p.venue === 'phoenix')
    .map(p => key(p, p.events.at(-1))));
  return { ...positions, closed: positions.closed.map(p => {
    if (!p.native) return p;
    const events = p.events.map(e => {
      const copy = { ...e };
      delete copy.nativeEntryId;
      delete copy.verifiedReference;
      if (canLink(p, e) && !(p.venue === 'phoenix' && exits.has(key(p,e)))) copy.nativeEntryId = e.id;
      return copy;
    });
    return { ...p, events };
  }) };
}

// Event IDs are not order IDs. Bind the specific entry economics as well as
// the venue key. A correction must be reviewed before the user links it again.
export const referenceId = event => event.nativeEntryId ?? event.orderId;
export const entryProof = (p, e) => JSON.stringify([
  p.side, p.market, p.historySource, e.type, e.action, e.subMs, e.quantity, e.price, e.fee,
  e.sizeUsd, e.borrow, e.order, e.beforeUsd, e.afterUsd, e.deltaAtoms, e.executionPerAtom,
]);
