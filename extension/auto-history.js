import './history-market.js';
import { loadFirstHistoryPage, loadJupiterPreviewMarkets, publicKey } from './account.js';
import { decimal, displayValue } from './decimal.js';
import { gmtradeOwnerPage } from './gmtrade.js';
import { GMTRADE_POOLS } from './gmtrade-pools.js';
import { jupiterMints } from './markets.js';
import { reconstructPositions } from './review.js';

// A display-only projection of the exchange's records. Never return raw wallet,
// order or transaction IDs, or use these rounded amounts for the journal.
// P&L is reported gross, fees are positive costs (negative for credits).
const limit = 20;
const { normalize } = globalThis.PerpAtlasHistoryMarket;
const action = { 新規: 'open', 増玉: 'increase', 部分決済: 'decrease', 決済: 'close', 最終決済: 'close' };
function recent(records, project, partial = false) {
  return { count: records.length, rows: records.slice(0, limit).map(project), partial };
}

// Preserve the exact exchange spelling for position reconstruction. A URL
// may use different case, but a case collision in the result is ambiguous.
function marketRows(rows, symbol, ticker = row => row.symbol) {
  const matches = rows.filter(row => normalize(ticker(row)) === symbol);
  return new Set(matches.map(ticker)).size > 1 ? null : matches;
}

function pacificaFill(e, side, kind) {
  return { time: e.time, side, kind, price: Number(e.price), quantity: Number(e.quantity),
    fee: Number(e.fee), ...(e.reportedGross != null && { pnl: Number(e.reportedGross) }) };
}

function pacificaRows(history, symbol, partial) {
  if (partial) {
    const fills = marketRows(history.fills, symbol, r => r.event.symbol);
    if (!fills) return { unmapped: true };
    return recent(fills.reverse(), ({ event, opening }) => {
      const side = (event.side === 'buy') === opening ? 'long' : 'short';
      return pacificaFill(event, side, opening ? 'increase' : 'decrease');
    }, true);
  }

  // The adapter has already verified a flat start, no crossing fills and the
  // final balance. Recover the position side, not the buy/sell side of an exit.
  const events = marketRows(history.events, symbol);
  if (!events) return { unmapped: true };
  const { open, closed } = reconstructPositions({ events });
  const rows = [];
  for (const position of [...open, ...closed]) {
    const needed = limit - rows.length;
    if (!needed) break;
    const side = position.side;
    for (const e of position.events.slice(-needed).reverse()) {
      rows.push(e.type === 'funding'
        ? { time: e.time, side, kind: 'funding', fee: Number(e.amount) }
        : pacificaFill(e, side, action[e.action]));
    }
  }
  return { count: events.length, rows, partial: false };
}

async function jupiterRows(account, symbol, fetcher) {
  let mint = jupiterMints[symbol], positions;
  if (!mint) {
    const markets = await loadJupiterPreviewMarkets(account, fetcher);
    const selected = marketRows(markets, symbol);
    if (!selected?.length) return { unmapped: true };
    mint = selected[0].mint;
    if (Object.values(jupiterMints).includes(mint) || selected.some(p => p.mint !== mint) ||
        markets.some(p => p.mint === mint && p.symbol !== selected[0].symbol)) return { unmapped: true };
    positions = new Map(selected.map(p => [p.id, p]));
  }
  const { data, partial } = await loadFirstHistoryPage('jupiter', account, fetcher);
  if (positions) {
    for (const trade of data) {
      const p = positions.get(trade.positionId);
      if (p || trade.mint === mint) {
        if (!p || trade.mint !== mint || p.side !== trade.side || p.updatedAt < trade.time) return { unmapped: true };
      }
    }
  }
  return recent(data.filter(t => t.mint === mint && t.kind === 'fill'), t => ({
    time: t.time, kind: t.action === 'Increase' ? 'increase' : 'decrease', side: t.side,
    notional: Number(t.size), price: Number(t.price), fee: Number(t.fee),
    ...(t.pnl != null && { pnl: Number(t.pnl) }),
  }), partial);
}

async function preview(venue, account, symbol, fetcher) {
  if (venue === 'jupiter') return jupiterRows(account, symbol, fetcher);
  if (venue === 'gmtrade') {
    // The owner feed only names the market token. No account request is
    // useful until we can resolve this particular pool unambiguously.
    const markets = [...GMTRADE_POOLS].filter(([, label]) => label === symbol + '/USD [USDC-USDC]');
    if (markets.length !== 1) return { unmapped: true };
    // One recent owner page. No RPC lookups or assumptions about unclaimed funding.
    const { events, next } = await gmtradeOwnerPage(account, { fetcher, checkFunding: false });
    const fills = events.filter(e => e.market === markets[0][0] && e.action !== '担保等の変更');
    return recent(fills.reverse().sort((a, b) => b.time - a.time), e => ({
      time: e.time, kind: action[e.action], side: e.side,
      ...(e.quantitySol && { quantity: Number(e.quantitySol) }),
      ...(Number(e.executionUsd) > 0 && { price: Number(e.executionUsd) }),
      notional: Math.abs(displayValue(decimal(e.afterUsd) - decimal(e.beforeUsd))),
      ...(['部分決済', '最終決済'].includes(e.action) && { pnl: Number(e.pnl) }),
    }), next !== null);
  }
  const { data, partial } = await loadFirstHistoryPage(venue, account, fetcher);
  if (venue === 'bulk') {
    const { positions, coverage, interval } = data;
    const [, through, asOf] = interval?.split('/') ?? [];
    const standard = marketRows(positions.filter(p => /-USD$/i.test(p.symbol) && p.subaccount === null),
      symbol, p => p.symbol.slice(0, -4));
    if (!standard) return { unmapped: true };
    standard.sort((a, b) => b.closedAt - a.closedAt || b.closedSubMs.localeCompare(a.closedSubMs));
    return recent(standard, p => {
      const signed = Number(p.signedQuantity);
      return { time: p.closedAt, kind: 'close', side: signed > 0 ? 'long' : signed < 0 ? 'short' : null,
        ...(signed && { quantity: Math.abs(signed) }), entry: Number(p.entry), price: Number(p.exit),
        pnl: Number(p.realized), fee: -Number(p.fees) };
    }, partial || coverage !== 'complete' || through !== asOf);
  }
  if (venue === 'phoenix') {
    const standard = marketRows(data.filter(p => p.subaccount === 0), symbol);
    if (!standard) return { unmapped: true };
    return recent(standard.filter(p => p.complete), p => ({
      time: p.closedAt, kind: 'close', side: p.side, entry: Number(p.avgEntryPrice), price: Number(p.avgExitPrice),
      ...(Number(p.exitSize) > 0 && { quantity: Number(p.exitSize) }), pnl: Number(p.gross), fee: Number(p.totalFees),
    }), partial || standard.some(p => !p.complete));
  }
  if (venue === 'pacifica') return pacificaRows(data, symbol, partial);
  throw Error('Unsupported history venue');
}

export async function loadAutoHistory({ venue, account, symbol, fetcher = globalThis.fetch, signal }) {
  const ticker = normalize(symbol);
  if (!ticker || publicKey(account) !== account) throw Error('Invalid history scope');
  // Bound the entire lookup, including all parallel requests. Stop
  // sibling requests if one of the account or coverage checks fails.
  const run = new AbortController();
  const active = AbortSignal.any([run.signal, AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]);
  let requests = 0;
  const read = (url, init) => {
    active.throwIfAborted();
    if (++requests > 5) throw Error('History request limit reached');
    return fetcher(url, { ...init, cache: 'no-store', signal: AbortSignal.any([active, init.signal]) });
  };
  try {
    active.throwIfAborted();
    const result = await preview(venue, account, ticker, read);
    active.throwIfAborted();
    return result;
  } finally {
    run.abort();
  }
}
