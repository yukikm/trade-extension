import { phoenixTrades, publicKey } from './account.js';
import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { verifyPhoenixFills } from './native-position-review.js';
import { checkPhoenixOverlap } from './phoenix-overlap.js';
import { parseHistory, reconstructPositions } from './review.js';

// Phoenix allocates reversing trades and their fees between two positions.
// Rebuild each lifecycle independently, preserving its reported settlement.
// Funding belongs to the interval *after* a fill, not to its timestamp.
function closedPosition(row, trades) {
  const { records, settlement } = verifyPhoenixFills(row, trades);
  if (!records) return null;
  const venue = 'phoenix', { account, symbol } = row;
  const subaccount = `PDA ${row.traderPdaIndex} / ${row.subaccount}`;
  const events = [];
  for (const t of records) {
    const adding = t.action === 'open' || t.action === 'increase';
    const buy = adding === (row.side === 'long');
    events.push({
      type: 'fill', venue, account, subaccount, symbol,
      id: [t.slot, t.slotIndex, t.eventIndex].join('/'),
      time: t.time, subMs: t.subMs, side: buy ? 'buy' : 'sell',
      quantity: t.quantity, price: t.price, fee: t.fee,
    });
  }
  const history = parseHistory({ version: 1, startsFlat: true, events });
  const { closed, open } = reconstructPositions(history);
  if (closed.length !== 1 || open.length || symbol.trim() !== symbol) return null;
  // The normalized ledger uppercases tickers. Preserve venue identifiers
  // verbatim to avoid combining distinct markets in native history.
  for (const event of closed[0].events) event.symbol = symbol;
  const fundingExact = textAmount(-decimal(row.funding));
  return {
    ...closed[0], symbol, id: JSON.stringify(['native', venue, account, subaccount, row.id]),
    native: true, nativeId: row.id, settlementSource: 'Phoenix closed positions',
    grossExact: row.gross, gross: Number(row.gross),
    fundingExact, funding: Number(fundingExact),
    ...(row.reversedFrom !== undefined && { reversedFrom: row.reversedFrom }),
    ...(row.reversedInto !== undefined && { reversedInto: row.reversedInto }),
    ...settlement, cost: Number(settlement.costExact), net: Number(settlement.netExact),
  };
}

// A failed request invalidates the batch. A complete response with totals
// that cannot be reconciled excludes only that position. Preserve close order
// regardless of the order in which the per-position requests finish.
export async function phoenixImport(input, index, rows, { signal, onProgress, fetcher } = {}) {
  signal?.throwIfAborted();
  const account = publicKey(input);
  if (!Number.isInteger(index) || index < 0 || index > 255 ||
      rows.some(row => row.account !== account || row.traderPdaIndex !== index) ||
      new Set(rows.map(row => row.id)).size !== rows.length)
    throw new Error(tr('Phoenixの口座と建玉を照合できません。', 'Could not verify the Phoenix account and positions.'));
  const results = new Array(rows.length);
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let cursor = 0, done = 0, count = 0;
  async function worker() {
    while (cursor < rows.length) {
      active.throwIfAborted();
      const i = cursor++, row = rows[i];
      if (row.complete) {
        const trades = await phoenixTrades(account, index, row.id, { fetcher, signal: active, position: row });
        active.throwIfAborted();
        const position = closedPosition(row, trades);
        if (position) {
          count += position.events.length;
          if (count > 30_000) throw new Error(tr('履歴が取込上限を超えています。', 'History exceeds the import limit.'));
          results[i] = position;
        }
      }
      onProgress?.(++done, rows.length);
    }
  }
  try {
    await Promise.all([worker(), worker()]);
    active.throwIfAborted();
  } catch (error) {
    controller.abort();
    signal?.throwIfAborted();
    throw error;
  }
  const positions = checkPhoenixOverlap(results.filter(Boolean));
  return { positions, excluded: rows.length - positions.length };
}
