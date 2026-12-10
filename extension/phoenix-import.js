import { ExchangeRequestError, phoenixTrades, publicKey } from './account.js';
import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { comparePhoenixTradeKeys, verifyPhoenixFills } from './native-position-review.js';
import { checkPhoenixOverlap } from './phoenix-overlap.js';
import { parseHistory, reconstructPositions } from './review.js';
import { historyDigest, syncFailed } from './history-sync.js';

// Bind both the settlement summary and the exact verified leg sequence.
// Localized labels are intentionally omitted. Older imports without a digest
// always require a fresh trade request.
function fingerprint({ title, lines, ...summary }, { phoenixSummaryHash, ...position }) {
  return historyDigest(['phoenix-v2', summary, position]);
}

const positionKey = row => JSON.stringify(['native', 'phoenix', row.account,
  `PDA ${row.traderPdaIndex} / ${row.subaccount}`, row.id]);

// The user selects a newest-first list. Always re-check the newest stored
// close in each subaccount, even when its summary appears unchanged.
function previousRows(rows, saved, account, index, limited) {
  const stored = new Map();
  const returned = new Map(rows.map(row => [row.id, `PDA ${index} / ${row.subaccount}`]));
  const oldest = limited && rows.at(-1);
  for (const p of saved) {
    if (!p.native || p.venue !== 'phoenix' || p.account !== account ||
        !p.subaccount.startsWith(`PDA ${index} / `)) continue;
    if (returned.has(p.nativeId)) {
      if (returned.get(p.nativeId) !== p.subaccount) syncFailed();
      stored.set(p.id, p);
      continue;
    }
    // Only a truncated selection can legitimately omit an older close.
    // Use the same sub-ms and chain ordering as the summary list.
    if (!oldest || p.closedAt > oldest.closedAt) syncFailed();
    if (p.closedAt === oldest.closedAt) {
      const last = p.events.at(-1);
      const [slot, slotIndex, eventIndex] = last.id.split('/').map(Number);
      const subMs = last.subMs ?? '';
      if (subMs > oldest.closedSubMs || (subMs === oldest.closedSubMs &&
          comparePhoenixTradeKeys({ slot, slotIndex, eventIndex }, oldest.closeKey) >= 0)) syncFailed();
    }
  }
  const seen = new Set();
  return rows.map(row => {
    const previous = stored.get(positionKey(row));
    if (!previous) return null;
    if (!row.complete) syncFailed();
    const overlap = !seen.has(row.subaccount);
    seen.add(row.subaccount);
    return { previous, overlap };
  });
}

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
  for (const [index, event] of closed[0].events.entries()) {
    const source = records[index];
    event.symbol = symbol;
    if (source.realizedPnl != null) event.reportedRealizedPnl = source.realizedPnl;
    if (source.funding != null) event.intervalFunding = source.funding;
  }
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

// A failed request invalidates an import. Only a live cooldown can still use
// another independently verified loss. Never ignore a conflicting response.
export async function phoenixImport(input, index, rows, {
  signal, onProgress, fetcher, saved, limited = false, liveCooldown = false, scan,
} = {}) {
  signal?.throwIfAborted();
  const account = publicKey(input);
  if (!Number.isInteger(index) || index < 0 || index > 255 ||
      rows.some(row => row.account !== account || row.traderPdaIndex !== index) ||
      new Set(rows.map(row => row.id)).size !== rows.length)
    throw new Error(tr('Phoenixの口座と建玉を照合できません。', 'Could not verify the Phoenix account and positions.'));
  const candidates = saved && previousRows(rows, saved, account, index, limited);
  const results = new Array(rows.length);
  const controller = new AbortController();
  const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
  let cursor = 0, done = 0, count = 0, reused = 0;
  async function worker() {
    while (cursor < rows.length) {
      active.throwIfAborted();
      const i = cursor++, row = rows[i];
      if (row.complete) {
        const candidate = candidates?.[i];
        const previous = candidate?.previous;
        let position;
        if (previous?.phoenixSummaryHash && !candidate.overlap &&
            previous.phoenixSummaryHash === await fingerprint(row, previous)) {
          position = previous;
          reused++;
        } else {
          active.throwIfAborted();
          const trades = await phoenixTrades(account, index, row.id, { fetcher, signal: active, position: row, scan })
            .catch(error => {
              if (!liveCooldown || saved || !(error instanceof ExchangeRequestError) || error.phoenixUserMissing)
                throw error;
              return [];
            });
          active.throwIfAborted();
          position = closedPosition(row, trades);
          if (previous && !position) syncFailed();
          if (position) position.phoenixSummaryHash = await fingerprint(row, position);
        }
        if (position) {
          count += position.events.length;
          if (!scan && count > 30_000) throw new Error(tr('履歴が取込上限を超えています。', 'History exceeds the import limit.'));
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
  return { positions, excluded: rows.length - positions.length, ...(saved && { reused }) };
}
