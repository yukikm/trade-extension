// BULK's paginated account endpoint reports quantities in base units and fees as signed receipts.
import { loadBulkPositions, publicKey, request } from './account.js';
import { UNIT, decimal, numeric, textAmount } from './decimal.js';
import { parseHistory, reconstructPositions } from './review.js';

// Funding is published as floating point and occasionally has 19–20 fractional
// digits. The extension ledger retains 18 USD decimal places. Round each receipt once.
function signedCost(receipt) {
  const raw = -decimal(receipt);
  const step = 10n ** 12n;
  return textAmount(((raw + (raw < 0n ? -step / 2n : step / 2n)) / step) * step);
}

const endpoint = 'https://mainnet-api1.bulk.trade/api/v1/account';
const invalid = (field) => {
  throw new Error('BULKの' + field + 'を照合できません。');
};
function u64(value) {
  if (!/^\d{1,20}$/.test(String(value)) || (typeof value === 'number' && !Number.isSafeInteger(value)))
    invalid('スロット・順序・時刻');
  const integer = BigInt(value);
  if (integer > 0xffffffffffffffffn) invalid('スロット・順序・時刻');
  return integer;
}

async function records(type, owner, fetcher) {
  const rows = [],
    seen = new Set(),
    cursors = new Set();
  let cursor, range;
  do {
    const result = await request(fetcher, endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type, user: owner, limit: 500, ...(cursor ? { cursor } : {}) }),
    });
    const page = result?.page;
    if (!Array.isArray(result?.data) || !page || !['unknown', 'partial', 'complete'].includes(page.coverage))
      invalid('履歴の範囲');
    const lower = u64(page.startSlot),
      upper = u64(page.endSlot);
    const key = [lower, upper, u64(page.asOfSlot), page.coverage].join('/');
    if ((range && range !== key) || upper < lower || upper > u64(page.asOfSlot)) invalid('履歴のページ境界');
    range = key;
    for (const row of result.data) {
      const slot = u64(row.slot),
        seq = u64(row.sequence);
      const id = slot + ':' + seq;
      const lane = row.iso === true ? publicKey(row.isoPubkey) : null;
      const fill = type === 'fills';
      const identity = JSON.stringify([id, lane, row.symbol]);
      if (
        seen.has(identity) ||
        slot < lower ||
        slot > upper ||
        (fill
          ? ![owner, lane].some((address) => address && (row.maker === address || row.taker === address))
          : row.owner !== owner && (!lane || row.owner !== lane))
      )
        invalid('所有者・イベントID');
      if (typeof row.iso !== 'boolean' || (!row.iso && row.isoPubkey != null)) invalid('口座区分');
      seen.add(identity);
      const nano = u64(row.timestamp);
      const event = {
        venue: 'bulk',
        account: owner,
        subaccount: lane,
        symbol: row.symbol,
        id,
        time: Number(nano / 1000000n),
      };
      if (fill) {
        if (typeof row.isBuy !== 'boolean' || !numeric(row.fee)) invalid('約定と費用');
        Object.assign(event, {
          type: 'fill',
          side: row.isBuy ? 'buy' : 'sell',
          quantity: row.amount,
          price: row.price,
          orderId: row.maker === owner || (lane && row.maker === lane) ? row.orderIdMaker : row.orderIdTaker,
          fee: signedCost(row.fee),
        });
      } else {
        if (!numeric(row.payment)) invalid('資金調達額');
        Object.assign(event, { type: 'funding', amount: signedCost(row.payment) });
      }
      rows.push({ nano, slot, seq, event });
    }
    if (rows.length > 30000) invalid('取得上限（3万明細）');
    cursor = page.nextCursor;
    if (page.hasMore === false && cursor == null) break;
    if (
      page.hasMore !== true ||
      !result.data.length ||
      typeof cursor !== 'string' ||
      !cursor ||
      cursors.has(cursor)
    )
      invalid('継続カーソル');
    cursors.add(cursor);
  } while (cursor);
  return rows;
}

const positionKey = (p) => JSON.stringify([p.subaccount ?? null, p.symbol, p.closedAt]);
const marketKey = (p) => JSON.stringify([p.venue, p.account, p.subaccount ?? null, p.symbol]);
const eventKey = (e) => JSON.stringify([marketKey(e), e.type, e.id]);

// The API covers a bounded slot range. Keep saved lifecycles outside the
// returned window, and refuse to replace a partially overlapping lifecycle.
export function keepBulkHistory(saved, imported) {
  const windows = new Map();
  for (const event of imported.events) {
    const key = marketKey(event);
    const window = windows.get(key) ?? { first: event.time, last: event.time };
    window.first = Math.min(window.first, event.time);
    window.last = Math.max(window.last, event.time);
    windows.set(key, window);
  }
  const incoming = new Set(imported.events.map(eventKey));
  const overlapping = new Set();
  const { closed, open } = reconstructPositions(saved);
  for (const position of [...closed, ...open]) {
    const window = windows.get(marketKey(position));
    if (!window || position.openedAt > window.last ||
        (position.closedAt != null && position.closedAt < window.first)) continue;
    for (const event of position.events) overlapping.add(eventKey(event));
  }
  return saved.events.filter((event) => {
    const key = eventKey(event);
    if (incoming.has(key)) return false;
    if (overlapping.has(key))
      throw Error('取得した期間に既存の建玉の一部しか含まれないため、保存済みの履歴を維持しました。');
    return true;
  });
}
// The venue publishes USD PnL and fees to a limited precision.
const agrees = (a, b, tolerance) => a != null && b != null && Math.abs(Number(a) - Number(b)) <= tolerance;

export async function loadBulkHistory(input, { fetcher = fetch } = {}) {
  const owner = publicKey(input);
  const [trades, funding, native, markets] = await Promise.all([
    records('fills', owner, fetcher),
    records('fundingHistory', owner, fetcher),
    loadBulkPositions(owner, { fetcher }),
    request(fetcher, 'https://mainnet-api1.bulk.trade/api/v1/exchangeInfo'),
  ]);
  if (!Array.isArray(markets)) invalid('銘柄台帳');
  const increments = new Map();
  for (const m of markets) {
    if (m && increments.has(m.symbol)) invalid('重複する市場');
    if (
      m &&
      Number.isInteger(m.sizeDecimals) &&
      m.sizeDecimals >= 0 &&
      m.sizeDecimals <= 18 &&
      numeric(m.sizeIncrement) &&
      decimal(m.sizeIncrement) === UNIT / 10n ** BigInt(m.sizeDecimals)
    )
      increments.set(m.symbol, decimal(m.sizeIncrement));
  }
  for (const { event } of trades) {
    const step = increments.get(event.symbol);
    if (!step || !numeric(event.quantity) || decimal(event.quantity) <= 0n) invalid('銘柄の数量精度');
    const qty = decimal(event.quantity);
    event.quantity = textAmount(((qty + step / 2n) / step) * step);
  }
  const all = [...trades, ...funding].sort((a, b) => {
    for (const k of ['nano', 'slot', 'seq']) if (a[k] !== b[k]) return a[k] < b[k] ? -1 : 1;
    return 0;
  });
  for (let i = 1; i < all.length; i++) {
    const a = all[i - 1],
      b = all[i];
    if (
      a.nano === b.nano &&
      a.slot === b.slot &&
      a.seq === b.seq &&
      a.event.symbol === b.event.symbol &&
      a.event.subaccount === b.event.subaccount
    )
      invalid('同時刻の明細順序');
  }
  const history = parseHistory({ version: 1, startsFlat: true, events: all.map((row) => row.event) });
  const { closed, open } = reconstructPositions(history);
  const nativeByKey = new Map(native.positions.map((p) => [positionKey(p), p]));
  if (nativeByKey.size !== native.positions.length) invalid('決済済み建玉ID');
  const endCounts = new Map();
  for (const p of closed) endCounts.set(positionKey(p), (endCounts.get(positionKey(p)) ?? 0) + 1);
  const matched = closed.filter((p) => {
    const key = positionKey(p),
      row = nativeByKey.get(key);
    if (
      !row ||
      endCounts.get(key) !== 1 ||
      row.openedAt !== p.openedAt ||
      row.closeSlot !== p.events.at(-1).id.split(':')[0] ||
      !row.signedQuantity || decimal(row.signedQuantity) === 0n ||
      Number(row.signedQuantity) > 0 !== (p.side === 'long')
    )
      return false;
    // Round-trip volume, both VWAPs, side and the exact final slot independently
    // bind the fill sequence to the exchange's settlement, including reversals.
    const step = Number(textAmount(increments.get(p.symbol)));
    const volumeTolerance = Math.min(
      step / 2,
      Math.max(step / 1000000, Number(row.volume) * Number.EPSILON * 4)
    );
    return (
      agrees(p.entryQty + p.exitQty, row.volume, volumeTolerance) &&
      agrees(p.avgEntry, row.entry, 0.000001) &&
      agrees(p.avgExit, row.exit, 0.000001)
    );
  });
  const confirmedHistory = { version: 1, startsFlat: true, events: [] };
  // An incomplete account read must never replace an existing market history.
  // Keep a whole market/lane only if every native closure and every replayed
  // closure reconciled, and there is no unverified open tail in this window.
  const scope = (p) => JSON.stringify([p.symbol, p.subaccount ?? null]);
  const matchedSet = new Set(matched);
  const excluded = new Set(open.map(scope));
  for (const p of closed) if (!matchedSet.has(p)) excluded.add(scope(p));
  const matchedKeys = new Set(matched.map(positionKey));
  for (const p of native.positions) if (!matchedKeys.has(positionKey(p))) excluded.add(scope(p));
  const allowed = new Set(matched.map(scope).filter((k) => !excluded.has(k)));
  const settlements = new Map();
  for (const p of matched) {
    const row = nativeByKey.get(positionKey(p));
    const event = p.events.at(-1);
    settlements.set(JSON.stringify([scope(p), event.id]), {
      source: 'BULK closed positions',
      gross: row.realized,
      fees: signedCost(row.fees),
      funding: signedCost(row.funding),
    });
  }
  for (const event of history.events) {
    if (!allowed.has(scope(event))) continue;
    const settlement = event.type === 'fill' && settlements.get(JSON.stringify([scope(event), event.id]));
    confirmedHistory.events.push(settlement ? { ...event, settlement } : event);
  }
  const importedCount = matched.filter((p) => allowed.has(scope(p))).length;
  return { history, closed, open, matched, native, confirmedHistory, importedCount };
}
