import { millisecondsFromNanoseconds } from './decimal.js';
import { tr } from './i18n.js';
import { quoteLabels } from './plan-labels.js';

export const publicTradeQuotes = {
  bulk: { url: symbol => 'https://mainnet-api1.bulk.trade/api/v1/ticker/' + symbol + '-USD', read: bulkLastTrade },
  pacifica: { url: symbol => 'https://api.pacifica.fi/api/v1/trades?symbol=' + symbol, read: pacificaLastTrade },
  phoenix: { url: symbol => 'https://perp-api.phoenix.trade/v1/trades/' + symbol + '/fills?limit=20', read: phoenixLastTrade },
};
const finite = (value) => typeof value === 'number' && Number.isFinite(value);

function bulkLastTrade(row, symbol) {
  if (!row || row.symbol !== symbol + '-USD' || !['number', 'string'].includes(typeof row.lastPrice))
    throw new Error(tr('BULKの市場・価格を照合できません。', 'Cannot verify the BULK market and price.'));
  const price = Number(row.lastPrice);
  if (!Number.isFinite(price) || price <= 0) throw new Error(tr('BULKの約定価格を読み取れません。', 'Cannot read the BULK fill price.'));
  // BULK timestamps its ticker snapshots in Unix nanoseconds.
  const observedAt = millisecondsFromNanoseconds(row.timestamp);
  return { price, observedAt, source: tr(...quoteLabels.bulk) };
}

// When the newest fills share an exchange timestamp, their order within that
// timestamp is unspecified. They only identify a last price if they agree.
function uniqueFillPrice(fills, venue) {
  const prices = new Set(fills.map((row) =>
    typeof row.price === 'string' && /^\d+(?:\.\d+)?$/.test(row.price) ? Number(row.price) : NaN
  ));
  const [price] = prices;
  if (prices.size !== 1 || !finite(price) || price <= 0)
    throw new Error(venue + tr('の最終約定価格を特定できません。', ' last trade price is unavailable.'));
  return price;
}

function pacificaLastTrade(payload, symbol) {
  if (payload?.success !== true || !Array.isArray(payload.data))
    throw new Error(tr('Pacificaの約定履歴を読み取れません。', 'Cannot read Pacifica trades.'));
  // The API scopes rows to the symbol in the URL. Its last_order_id belongs
  // to the whole response; individual fills are timestamped in milliseconds.
  const fills = payload.data.filter(
    (row) => row && ['fulfill_maker', 'fulfill_taker'].includes(row.event_type)
  );
  if (!fills.length || fills.some((row) =>
    !Number.isSafeInteger(row.created_at) || (row.symbol != null && row.symbol !== symbol)
  )) throw new Error(tr('Pacificaの市場・約定時刻を照合できません。', 'Cannot verify the Pacifica market or trade time.'));
  const observedAt = fills.reduce((latest, row) => Math.max(latest, row.created_at), 0);
  const price = uniqueFillPrice(fills.filter((row) => row.created_at === observedAt), 'Pacifica');
  return { price, observedAt, source: tr(...quoteLabels.pacifica) };
}

function phoenixFillTime(fill, symbol) {
  if (fill?.marketSymbol !== symbol || typeof fill.timestamp !== 'string') return null;
  const parts = /^(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.(\d+))?(?:Z|[+-]\d\d:\d\d)$/.exec(fill.timestamp);
  if (!parts) return null;
  // Date.parse normalizes February 30 and 24:00. Round-trip the local calendar
  // and clock fields before applying the exchange's explicit UTC offset.
  const calendar = new Date(parts[1] + 'Z');
  if (!Number.isFinite(calendar.getTime()) || !calendar.toISOString().startsWith(parts[1] + '.')) return null;
  const ms = Date.parse(fill.timestamp);
  if (!Number.isSafeInteger(ms)) return null;
  // Keep fractional digits discarded by Date.parse when ordering exchange fills.
  const subMs = (parts[2] ?? '').slice(3).replace(/0+$/, '');
  const precisionMs = 10 ** Math.max(0, 3 - (parts[2]?.length ?? 0));
  return { ms, subMs, fraction: parts[2] ?? '', precisionMs };
}

function phoenixLastTrade(payload, symbol, { contractPeriod = false } = {}) {
  const fills = payload?.data;
  if (!Array.isArray(fills) || !fills.length || typeof payload.hasMore !== 'boolean')
    throw new Error(tr('Phoenixの約定履歴を読み取れません。', 'Cannot read Phoenix trades.'));
  const times = fills.map(fill => phoenixFillTime(fill, symbol));
  const compare = (a, b) => a.ms - b.ms || a.subMs.localeCompare(b.subMs, 'en');
  if (times.some((time, i) => !time || (i > 0 && compare(time, times[i - 1]) > 0)))
    throw new Error(tr('Phoenixの市場・約定時刻を照合できません。', 'Cannot verify the Phoenix market or trade time.'));
  const latest = times[0];
  const sameSecond = time => Math.floor(time.ms / 1000) === Math.floor(latest.ms / 1000);
  // For a period join, any coarser observation whose interval covers the
  // largest lower bound could be the last fill. Compare the native fraction
  // digits even when Date.parse discarded their sub-millisecond part.
  const isLatest = contractPeriod
    ? time => sameSecond(time) && latest.fraction.padEnd(time.fraction.length, '0').startsWith(time.fraction)
    : time => compare(time, latest) === 0;
  // A later page could contain an earlier, seconds-only timestamp covering
  // the latest fill. Require this second to be complete for a period join.
  if (payload.hasMore && (contractPeriod ? sameSecond(times.at(-1)) : isLatest(times.at(-1))))
    throw new Error(tr('Phoenixの最新時刻の約定をすべて確認できません。', 'Cannot verify all Phoenix trades at the latest timestamp.'));
  const price = uniqueFillPrice(fills.filter((_, i) => isLatest(times[i])), 'Phoenix');
  const result = { price, observedAt: latest.ms, source: tr(...quoteLabels.phoenix) };
  if (contractPeriod) {
    const end = times.reduce((max, t) => isLatest(t) ? Math.max(max, t.ms + t.precisionMs) : max, latest.ms + 1);
    result.precisionMs = end - latest.ms;
  }
  return result;
}
