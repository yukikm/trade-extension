import { publicKey } from './account.js';
import { textAmount } from './decimal.js';
import { isOrderAsset } from './markets.js';
import { amount, check, completePage, readJson, snapshotFailure } from './account-snapshot-read.js';

const source = 'Pacifica /api/v1/positions + /orders + /orders/twap';
const fields = new Set(['amount', 'entry_price', 'initial_amount', 'filled_amount', 'cancelled_amount']);
const orderTypes = new Set(['limit', 'market', 'stop_limit', 'stop_market',
  'take_profit_limit', 'stop_loss_limit', 'take_profit_market', 'stop_loss_market']);

function nonce(value) {
  check((typeof value === 'string' || Number.isSafeInteger(value)) && /^\d{1,20}$/.test(String(value)));
  return String(value);
}

// pacifica-fi/pacifica-mcp fbbea196 src/tools/orders.ts documents the three
// complete lists. The TWAP endpoint doesn't identify every live child order.
export async function loadSnapshot({ account, subaccount, symbol, marketId, fetcher = fetch, signal, now }) {
  try {
    check(subaccount === 0 && isOrderAsset(symbol) && marketId === symbol && publicKey(account) === account, 'unsupported_account_scope');
    async function read(path) {
      const url = new URL(path, 'https://api.pacifica.fi/api/v1/');
      url.searchParams.set('account', account);
      const page = await readJson(fetcher, url.href, signal ? { signal } : {}, fields);
      check(page?.success === true && !page.error && !page.code && Array.isArray(page.data) &&
        completePage(page) && (page.account == null || page.account === account), 'incomplete_response');
      const rows = page.data.filter(row => {
        check(row && typeof row.symbol === 'string' && row.symbol.trim() === row.symbol && row.symbol &&
          (row.account == null || row.account === account) && (row.subaccount == null || row.subaccount === 0));
        check(row.symbol === marketId || row.symbol.toUpperCase() !== marketId, 'ambiguous_market');
        return row.symbol === marketId;
      });
      return { rows, sequence: page.last_order_id == null ? null : nonce(page.last_order_id) };
    }
    const stamp = value => {
      check(Number.isSafeInteger(value) && value > 0 && value <= now);
      return value;
    };
    async function observe() {
      const [legs, book, twaps] = await Promise.all(['positions', 'orders', 'orders/twap'].map(read));
      check(twaps.rows.length === 0, 'active_twap_order');
      check(legs.rows.length <= 1, 'ambiguous_position');
      const positions = legs.rows.map(row => {
        const quantity = amount(row.amount), basis = amount(row.entry_price);
        check(quantity > 0n && basis > 0n && ['bid', 'ask'].includes(row.side) && row.isolated === false, 'unsupported_position');
        const created = stamp(row.created_at), updatedAt = stamp(row.updated_at);
        check(created <= updatedAt);
        return { id: JSON.stringify([account, 0, marketId, created]), side: row.side === 'bid' ? 'long' : 'short',
          quantity: textAmount(quantity), unit: symbol, basis: textAmount(basis), basisQuote: 'USDC',
          sequence: legs.sequence, updatedAt };
      });
      const seen = new Set();
      const orders = book.rows.map(row => {
        const id = nonce(row.order_id);
        check(!seen.has(id) && ['bid', 'ask'].includes(row.side) && typeof row.reduce_only === 'boolean' && orderTypes.has(row.order_type), 'unsupported_order');
        seen.add(id);
        const initial = amount(row.initial_amount), filled = amount(row.filled_amount), cancelled = amount(row.cancelled_amount);
        check(filled >= 0n && cancelled >= 0n && initial > filled + cancelled);
        const updatedAt = stamp(row.updated_at);
        check(stamp(row.created_at) <= updatedAt);
        return { id, orderType: row.order_type, side: row.side === 'bid' ? 'buy' : 'sell', remaining: textAmount(initial - filled - cancelled),
          unit: symbol, sequence: book.sequence, updatedAt, reduceOnly: row.reduce_only,
          ...(row.reduce_only && positions.length && { targetPositionId: positions[0].id }) };
      }).sort((a, b) => a.id.localeCompare(b.id));
      return { positions, orders };
    }
    const before = await observe(), after = await observe();
    // The nonce is exchange-wide. Unrelated activity can advance it without
    // changing the selected account. Validate the selected rows and ordering.
    const comparable = list => list.map(({ sequence, ...rest }) => rest);
    for (const key of ['positions', 'orders']) {
      check(JSON.stringify(comparable(before[key])) === JSON.stringify(comparable(after[key])), 'account_changed');
      for (let i = 0; i < after[key].length; i++) {
        const a = before[key][i].sequence, b = after[key][i].sequence;
        check((a === null && b === null) || (a !== null && b !== null && BigInt(b) >= BigInt(a)), 'account_changed');
      }
    }
    return { ...after, mode: 'net', complete: true, source };
  } catch (error) { return snapshotFailure(source, error, signal); }
}
