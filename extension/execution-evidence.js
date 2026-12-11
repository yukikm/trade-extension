import { parseOrderWindows } from './execution-orders.js';
import { orderBook } from './book-impact.js';
import { decimal, positive, UNIT } from './decimal.js';
import { tr } from './i18n.js';
import { readOrderReceipts } from './execution-receipts.js';
import { isOrderAsset } from './markets.js';

const interval = 300_000;
const bookVenues = ['bulk', 'pacifica', 'phoenix'];
const fields = ['time', 'observedAt', 'bids', 'asks', 'markLow', 'markHigh'];
export const maxExecutionEvidenceBytes = 8 * 1024 * 1024;

function record(value, keys) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function limitError() {
  return new RangeError(tr('板とマーク価格の資料は8 MiB、10,000区間、合計250,000段までです。',
    'Book and mark data are limited to 8 MiB, 10,000 intervals and 250,000 levels in total.'));
}

function invalid(row, ja, en) {
  throw new Error(tr(`板データの${row + 1}件目　${ja}`, `Book snapshot ${row + 1} · ${en}`));
}

function readNumber(key, value, context) {
  if (typeof value !== 'number') return value;
  // Preserve JSON number tokens before a tiny shortfall in depth can round
  // up to a complete fill. Where the original token is unavailable, require
  // quoted decimal amounts instead of silently accepting rounded input.
  if (['time','at','observedAt','version','signalAt','submittedAt','deadline','terminalAt','exitAt','through'].includes(key))
    return context?.source != null && !/^\d+$/.test(context.source) ? null : value;
  if (Array.isArray(this) || key === 'markLow' || key === 'markHigh') return context?.source ?? null;
  return value;
}

function mark(value) {
  if (!positive(value)) return null;
  const exact = decimal(value, { exact: true });
  // The liquidation check consumes numeric prices. Reject a bound that
  // would change upon conversion to that representation.
  return exact && exact === decimal(Number(value)) ? Number(value) : null;
}

// Validate the entire file before returning any rows. No quote is carried
// forward and the mark range is an outcome of the interval, never its book.
export function parseExecutionEvidence(text, venue, symbol) {
  if (typeof text !== 'string')
    throw new TypeError(tr('板とマーク価格のJSONファイルを選んでください。', 'Select a JSON file with books and mark prices.'));
  if (text.length > maxExecutionEvidenceBytes || new TextEncoder().encode(text).length > maxExecutionEvidenceBytes)
    throw limitError();
  let input;
  try { input = JSON.parse(text, readNumber); }
  catch { throw new Error(tr('板とマーク価格のJSONを読み取れません。', 'Cannot read the book and mark price JSON.')); }
  if (input?.version === 2 && Object.hasOwn(input, 'windows')) return parseOrderWindows(input, venue, symbol);
  const receipts = input?.version === 2;
  if (receipts && (typeof input.account !== 'string' || !input.account.trim() ||
      input.account !== input.account.trim() || input.account.length > 200 || /[<>\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(input.account)))
    throw new Error(tr('注文記録の account に履歴と同じ口座名または公開アドレスを指定してください。',
      'Set account in the order receipts to the account name or public address used for this history.'));
  const dataFields = receipts ? ['account','orders'] : ['rows'];
  if (receipts && Object.hasOwn(input,'fx')) dataFields.push('fx');
  if (!record(input, ['version', 'venue', 'symbol', 'source', ...dataFields]) || ![1,2].includes(input.version) ||
      typeof input.source !== 'string' || !input.source.trim() || input.source.length > 100 ||
      /[<>\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(input.source) ||
      (!receipts && (!Array.isArray(input.rows) || !input.rows.length)))
    throw new Error(tr('板データの形式・版・取得元・件数を確認してください。',
      'Check the format, version, source and row count of the book data.'));
  if (!bookVenues.includes(venue) || !isOrderAsset(symbol) || input.venue !== venue || input.symbol !== symbol)
    throw new Error(tr('BULK・Pacifica・Phoenixの選択中の市場と一致する資料を選んでください。',
      'Choose a file matching the selected BULK, Pacifica or Phoenix market.'));
  if (receipts) return {venue,symbol,account:input.account,source:input.source.trim(),orders:readOrderReceipts(input.orders,Date.now(),venue,input.fx)};
  if (input.rows.length > 10_000) throw limitError();
  const rows = new Map(), now = Date.now();
  let levels = 0;
  for (const [i, row] of input.rows.entries()) {
    if (!record(row, fields)) invalid(i, '項目を確認してください。', 'Check the fields.');
    const { time, observedAt, bids, asks } = row;
    if (!Number.isSafeInteger(time) || time < 0 || time % interval || time + interval > now ||
        !Number.isSafeInteger(observedAt) || observedAt < 0 || observedAt > time || time - observedAt > 5000 ||
        rows.has(time))
      invalid(i, '確定5分足の開始時刻、直前5秒以内の板の観測時刻、重複を確認してください。',
        'Use a unique, closed 5-minute interval and a book observed 0–5 seconds before its open.');
    for (const side of [bids, asks]) {
      if (!Array.isArray(side) || !side.length || side.some(level => !Array.isArray(level) || level.length !== 2))
        invalid(i, '売買両側に価格と数量が必要です。', 'Each side needs price and size pairs.');
      levels += side.length;
      if (levels > 250_000) throw limitError();
    }
    const book = orderBook([bids, asks], level => level);
    if (!book || book[0][0][0] >= book[1][0][0])
      invalid(i, '価格と数量の精度、価格の重複、最良買値と最良売値を確認してください。',
        'Check precision, duplicate prices and the bid–ask spread.');
    const markLow = mark(row.markLow), markHigh = mark(row.markHigh);
    if (!markLow || !markHigh || markLow > markHigh)
      invalid(i, 'マーク価格の安値と高値を確認してください。', 'Check the low and high mark prices.');
    rows.set(time, { time, bids: book[0], asks: book[1], markLow, markHigh });
  }
  return { venue, symbol, source: input.source.trim(), rows };
}

// Distances from the synthetic opening mid in tenths of a basis point.
// Visible USD depth doubles at each level. The time-only jitter keeps the
// result reproducible and independent of this candle's eventual high or low.
const offsets = [5n, 15n, 35n, 75n, 150n, 300n];
export function demoExecutionEvidence(data) {
  const venue = data?.exchange, symbol = data?.symbol;
  if (data?.mode !== 'demo' || data.availabilityBasis !== 'synthetic' ||
      ![...bookVenues, 'jupiter', 'gmtrade'].includes(venue) || !isOrderAsset(symbol) ||
      !Array.isArray(data.perp) || !data.perp.length)
    throw new Error(tr('合成リプレイ専用です。', 'Synthetic replay only.'));
  const rows = new Map();
  for (const { time, open, low, high, availabilityBasis } of data.perp) {
    if (availabilityBasis !== 'synthetic' || !Number.isSafeInteger(time) || time < 0 || time % interval ||
        rows.has(time) || ![open, low, high].every(Number.isFinite) || low <= 0 || low > open || high < open)
      throw new Error(tr('合成リプレイの5分足を確認してください。', 'Check the synthetic 5-minute candles.'));
    const mid = decimal(open), bids = [], asks = [];
    let usd = BigInt(500 + (Math.imul(time / interval, 2654435761) >>> 0) % 251) * UNIT * UNIT;
    for (const offset of offsets) {
      const bid = mid * (100_000n - offset) / 100_000n;
      const ask = mid * (100_000n + offset) / 100_000n;
      bids.push([bid, usd / bid]);
      asks.push([ask, usd / ask]);
      usd *= 2n;
    }
    rows.set(time, { time, bids, asks, markLow: low, markHigh: high });
  }
  return { venue, symbol, synthetic: true, source: tr('合成リプレイの板・マーク価格', 'Synthetic replay books and marks'), rows };
}
