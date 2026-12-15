import './history-market.js';
import './trade-trends.js';
import { bulkSubaccount, completeBulkPages, loadFirstHistoryPage, loadJupiterPreviewMarkets, publicKey, request } from './account.js';
import { decimal, displayValue, numeric, UNIT } from './decimal.js';
import { gmtradeOwnerPage } from './gmtrade.js';
import { GMTRADE_POOLS, gmtradeSymbol } from './gmtrade-pools.js';
import { isMarketSymbol, jupiterMints } from './markets.js';
import { reconstructPositions } from './review.js';

// A display-only projection of the exchange's records. Never return raw wallet,
// order or transaction IDs, or use these rounded amounts for the journal.
// P&L is reported gross, fees are positive costs (negative for credits).
const { limit } = globalThis.PerpAtlasTradeTrends;
const { normalize } = globalThis.PerpAtlasHistoryMarket;
const action = { 新規: 'open', 増玉: 'increase', 部分決済: 'decrease', 決済: 'close', 最終決済: 'close' };
const standardGmPool = symbol => symbol + '/USD [USDC-USDC]';

// Preserve the exact exchange spelling for position reconstruction. A URL
// may use different case. Exclude both sides of a case collision without
// losing verified trades in the other markets of an account.
function marketRows(rows, symbol, ticker = row => row.symbol) {
  const names = new Map();
  for (const row of rows) {
    const raw = ticker(row), asset = normalize(raw);
    if (!isMarketSymbol(asset) || (symbol && asset !== symbol)) continue;
    if (!names.has(asset)) names.set(asset, raw);
    else if (names.get(asset) !== raw) names.set(asset, null);
  }
  if (symbol && names.get(symbol) === null) return null;
  return rows.filter(row => names.get(normalize(ticker(row))));
}

function projectPage(records, symbol, project, { partial = false, ticker = row => row.symbol, eligible } = {}) {
  const matched = marketRows(records, symbol, ticker);
  if (!matched || (!symbol && records.length && !matched.length)) return { unmapped:true };
  const selected = eligible ? matched.filter(eligible) : matched;
  const rows = selected.map(record => {
    const row = project(record);
    if (!symbol) row.symbol = normalize(ticker(record));
    return row;
  });
  const omitted = selected.length !== matched.length || (!symbol && matched.length !== records.length);
  return { rows, partial:partial || omitted };
}

// Both samples use the same verified, newest-first page. Other markets can
// fill the review without displacing this chart's activity reminders.
function recent(page, venue, reminderSymbol) {
  if (page.unmapped) return page;
  const rows = [], reminderRows = [];
  let fills = 0, funding = 0;
  for (const row of page.rows) {
    const {symbol, time, kind, pnl} = row;
    if (kind === 'funding') {
      if (fills < limit && funding++ < limit) rows.push(row);
      continue;
    }
    if (fills++ < limit) rows.push(row);
    if (symbol === reminderSymbol && reminderRows.length < limit &&
        (venue !== 'gmtrade' || row.market === standardGmPool(symbol)))
      reminderRows.push({symbol, time, kind, ...(pnl != null && {pnl})});
  }
  return { count:page.rows.length, rows, partial:page.partial, ...(reminderSymbol && {reminderRows}) };
}

const bulkFields = new Set(['symbol','side','action','price','quantity','priceDigits','quantityDigits','times']);
const rawAmounts = new Set(['amount','price','fee','makerFee','takerFee']);
function u64(value) {
  if (!(typeof value === 'string' || Number.isSafeInteger(value)) || !/^\d{1,20}$/.test(value) ||
      BigInt(value) > 0xffffffffffffffffn) throw Error('Invalid BULK receipt');
  return BigInt(value);
}

// Round the original decimal token, not a binary float. Without a known
// display precision, accept an exact match only.
function displayedAmount(value, digits) {
  if (!Number.isFinite(value) || value <= 0 || value > Number.MAX_SAFE_INTEGER ||
      (digits !== undefined && (!Number.isInteger(digits) || digits < 0 || digits > 18))) return null;
  const expected = decimal(value, {exact:true});
  const step = digits === undefined ? 1n : UNIT / (10n ** BigInt(digits));
  if (!expected || expected % step) return null;
  return raw => {
    const amount = numeric(raw) && decimal(raw, {exact:true});
    return amount > 0n && (amount + step / 2n) / step * step === expected;
  };
}

// A native, unzoned row can match either the UTC or local wall clock.
// Only the account goes to BULK. Compare the candidate seconds locally
// against one page of master fills and discard the receipts immediately.
export async function loadBulkFillTime({account, evidence, signal, fetcher = globalThis.fetch}) {
  try {
    const {symbol, side, action, price, quantity, priceDigits, quantityDigits, times} = evidence;
    const matchesPrice = displayedAmount(price, priceDigits);
    const matchesSize = displayedAmount(quantity, quantityDigits);
    if (Object.keys(evidence).some(key => !bulkFields.has(key)) || !isMarketSymbol(symbol) ||
        !['long','short'].includes(side) || !['open','close'].includes(action) || !matchesPrice || !matchesSize ||
        !Array.isArray(times) || !times.length || times.length > 3 || new Set(times).size !== times.length ||
        !times.every(t => Number.isSafeInteger(t) && t >= Date.UTC(2020,0,1) && t % 1000 === 0) ||
        Math.max(...times) - Math.min(...times) > 26 * 3_600_000 || publicKey(account) !== account) return null;
    const active = AbortSignal.any([AbortSignal.timeout(5_000), ...(signal ? [signal] : [])]);
    active.throwIfAborted();
    const {page, data} = await request(completeBulkPages(fetcher), 'https://mainnet-api1.bulk.trade/api/v1/account', {
      method:'POST', headers:{'Content-Type':'application/json'}, signal:active,
      body:JSON.stringify({type:'fills', user:account, limit:500}),
    }, undefined, rawAmounts);
    active.throwIfAborted();
    if (!Array.isArray(data) || !data.length || data.length > 500 ||
        !['complete','partial','unknown'].includes(page?.coverage) ||
        !(page.hasMore === false && page.nextCursor == null ||
          page.hasMore === true && typeof page.nextCursor === 'string' && page.nextCursor)) return null;
    const start = u64(page.startSlot), end = u64(page.endSlot);
    if (start > end || end > u64(page.asOfSlot)) return null;
    const buy = (side === 'long') === (action === 'open');
    const seen = new Set(), matches = new Set();
    let market, oldest = Infinity;
    for (const row of data) {
      const lane = bulkSubaccount(row, account, {requireFlag:true});
      const slot = u64(row.slot), id = [slot, u64(row.sequence), lane, row.symbol].join('/');
      if (slot < start || slot > end || seen.has(id) ||
          ![account,lane].some(owner => owner && (row.maker === owner || row.taker === owner)) ||
          (row.owner != null && row.owner !== account && row.owner !== lane)) return null;
      seen.add(id);
      const time = Number(u64(row.timestamp) / 1_000_000_000n) * 1000;
      oldest = Math.min(oldest, time);
      if (lane || row.symbol.toUpperCase() !== symbol + '-USD') continue;
      if (market && row.symbol !== market) return null;
      market = row.symbol;
      if (!times.includes(time) || time > Date.now() || row.isBuy !== buy ||
          !matchesPrice(row.price) || !matchesSize(row.amount)) continue;
      const fee = row.maker === account ? row.makerFee : row.takerFee;
      if (row.maker === row.taker || (row.reasonCode != null && row.reasonCode !== 0) ||
          (row.reason != null && row.reason !== 'normal') || !numeric(row.fee) ||
          (fee != null && (!numeric(fee) || decimal(fee) !== decimal(row.fee)))) return null;
      matches.add(time);
    }
    if (matches.size !== 1) return null;
    const [time] = matches;
    // Another candidate could still occur on the next page, including
    // another fill in its boundary second. Never follow that cursor.
    if (page.hasMore && times.some(other => other !== time && other <= oldest)) return null;
    return {time};
  } catch {
    return null;
  }
}

function pacificaFill(e, side, kind) {
  return { time: e.time, side, kind, price: Number(e.price), quantity: Number(e.quantity),
    fee: Number(e.fee), ...(e.reportedGross != null && { pnl: Number(e.reportedGross) }) };
}

function pacificaRows(history, symbol, partial) {
  if (partial) {
    return projectPage(history.fills.toReversed(), symbol, ({ event, opening }) => {
      const side = (event.side === 'buy') === opening ? 'long' : 'short';
      return pacificaFill(event, side, opening ? 'increase' : 'decrease');
    }, { partial, ticker:r => r.event.symbol });
  }

  // The adapter has already verified a flat start, no crossing fills and the
  // final balance. Recover the position side, not the buy/sell side of an exit.
  const { open, closed } = reconstructPositions(history);
  const byId = new Map();
  for (const {side, events} of [...open, ...closed]) {
    for (const e of events) byId.set(e.type + '/' + e.id, {side, kind:action[e.action]});
  }
  // Positions can overlap across markets. Revisit the source event order,
  // which also resolves fills sharing the same millisecond.
  return projectPage(history.events.toReversed(), symbol, e => {
    const {side, kind} = byId.get(e.type + '/' + e.id);
    return e.type === 'funding' ? { time:e.time, side, kind:'funding', fee:Number(e.amount) } : pacificaFill(e, side, kind);
  });
}

function jupiterPreviewMint(markets, symbol, trades) {
  const selected = marketRows(markets, symbol);
  if (!selected?.length) return null;
  const mint = selected[0].mint;
  if (Object.values(jupiterMints).includes(mint) || selected.some(p => p.mint !== mint) ||
      markets.some(p => p.mint === mint && p.symbol !== selected[0].symbol)) return null;
  const positions = new Map(selected.map(p => [p.id, p]));
  for (const trade of trades) {
    const p = positions.get(trade.positionId);
    if ((p || trade.mint === mint) &&
        (!p || trade.mint !== mint || p.side !== trade.side || p.updatedAt < trade.time)) return null;
  }
  return mint;
}

async function jupiterRows(account, symbol, fetcher) {
  const labels = new Map(Object.entries(jupiterMints).map(([asset, mint]) => [mint, asset]));
  let markets = symbol && !jupiterMints[symbol] ? await loadJupiterPreviewMarkets(account, fetcher) : null;
  const { data, partial } = await loadFirstHistoryPage('jupiter', account, fetcher);
  const fills = data.filter(t => t.kind === 'fill');
  // Resolve new mints from a single owner snapshot, never the chart label or
  // a mint string returned in place of a ticker by the trade endpoint.
  if (!symbol && fills.some(t => !labels.has(t.mint) && globalThis.PerpAtlasOrderDecision.validPublicKey(t.mint))) {
    // An unavailable or invalid snapshot can never supply labels. The trade
    // page still establishes fills in pinned mints. Flag omissions as partial.
    try { markets = await loadJupiterPreviewMarkets(account, fetcher); }
    catch { markets = null; }
  }
  if (markets) {
    for (const asset of symbol ? [symbol] : new Set(markets.map(p => normalize(p.symbol)))) {
      if (!isMarketSymbol(asset) || jupiterMints[asset]) continue;
      const mint = jupiterPreviewMint(markets, asset, data);
      if (mint) labels.set(mint, asset);
      else if (symbol) return { unmapped:true };
    }
  }
  return projectPage(fills, symbol, t => ({
    time: t.time, kind: t.action === 'Increase' ? 'increase' : 'decrease', side: t.side,
    notional: Number(t.size), price: Number(t.price), fee: Number(t.fee),
    ...(t.pnl != null && { pnl: Number(t.pnl) }),
  }), { partial, ticker:t => labels.get(t.mint) });
}

async function preview(venue, account, symbol, fetcher) {
  if (venue === 'jupiter') return jupiterRows(account, symbol, fetcher);
  if (venue === 'gmtrade') {
    // The single-market preview is for one USDC-USDC pool. In account
    // history retain the public pool label to distinguish same-asset pools.
    const markets = symbol && [...GMTRADE_POOLS].filter(([, label]) => label === standardGmPool(symbol));
    if (markets && markets.length !== 1) return { unmapped: true };
    // One recent owner page. No RPC lookups or assumptions about unclaimed funding.
    const { events, next } = await gmtradeOwnerPage(account, { fetcher, checkFunding: false });
    const fills = events.filter(e => (!markets || e.market === markets[0][0]) && e.action !== '担保等の変更');
    return projectPage(fills.reverse().sort((a, b) => b.time - a.time), symbol, e => ({
      time: e.time, kind: action[e.action], side: e.side,
      ...(!symbol && { market: GMTRADE_POOLS.get(e.market) }),
      ...(e.quantitySol && { quantity: Number(e.quantitySol) }),
      ...(Number(e.executionUsd) > 0 && { price: Number(e.executionUsd) }),
      notional: Math.abs(displayValue(decimal(e.afterUsd) - decimal(e.beforeUsd))),
      ...(['部分決済', '最終決済'].includes(e.action) && { pnl: Number(e.pnl) }),
    }), { partial:next !== null, ticker:e => gmtradeSymbol(e.market) });
  }
  const { data, partial } = await loadFirstHistoryPage(venue, account, fetcher);
  if (venue === 'bulk') {
    const { positions, coverage, interval } = data;
    const [, through, asOf] = interval?.split('/') ?? [];
    const standard = positions.filter(p => /-USD$/i.test(p.symbol) && p.subaccount === null);
    standard.sort((a, b) => b.closedAt - a.closedAt || b.closedSubMs.localeCompare(a.closedSubMs));
    return projectPage(standard, symbol, p => {
      const signed = Number(p.signedQuantity);
      return { time: p.closedAt, kind: 'close', side: signed > 0 ? 'long' : signed < 0 ? 'short' : null,
        ...(signed && { quantity: Math.abs(signed) }), entry: Number(p.entry), price: Number(p.exit),
        pnl: Number(p.realized), fee: -Number(p.fees) };
    }, { partial:partial || coverage !== 'complete' || through !== asOf, ticker:p => p.symbol.slice(0, -4) });
  }
  if (venue === 'phoenix') {
    const standard = data.filter(p => p.subaccount === 0);
    return projectPage(standard, symbol, p => ({
      time: p.closedAt, kind: 'close', side: p.side, entry: Number(p.avgEntryPrice), price: Number(p.avgExitPrice),
      ...(Number(p.exitSize) > 0 && { quantity: Number(p.exitSize) }), pnl: Number(p.gross), fee: Number(p.totalFees),
    }), { partial, eligible:p => p.complete });
  }
  if (venue === 'pacifica') return pacificaRows(data, symbol, partial);
  throw Error('Unsupported history venue');
}

export async function loadAutoHistory({ venue, account, symbol, allMarkets = false, fetcher = globalThis.fetch, signal }) {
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
    const result = await preview(venue, account, allMarkets === true ? null : ticker, read);
    active.throwIfAborted();
    return recent(result, venue, allMarkets === true ? ticker : null);
  } finally {
    run.abort();
  }
}
