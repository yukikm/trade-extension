// Recognize the public, fixed-window format written by verify-proposal --save.
// Matching a source label and request identifies the format, not its author.
const intervalMs = 300_000;
const from = Date.UTC(2026, 11, 4);
const until = Date.UTC(2026, 11, 7);
const count = (until - from) / intervalMs;
export const maxArchiveBytes = 2 * 1024 * 1024;
const spotSource = 'CoinGecko（GeckoTerminal）· Orca SOL/USDC · USD 換算';
const perpSource = 'BULK · SOL 無期限先物約定足';
const spotEndpoint =
  'https://api.geckoterminal.com/api/v2/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE/ohlcv/minute';
const perpEndpoint = 'https://mainnet-api1.bulk.trade/api/v1/klines';

function isRequest(value, endpoint, params) {
  if (typeof value !== 'string' || value.length > 1024) return false;
  let actual;
  try {
    actual = new URL(value);
  } catch {
    return false;
  }
  if (actual.origin + actual.pathname !== endpoint || actual.username || actual.password || actual.hash)
    return false;
  const keys = Object.keys(params);
  return (
    actual.searchParams.size === keys.length &&
    keys.every(
      (key) =>
        actual.searchParams.get(key) === String(params[key]) && actual.searchParams.getAll(key).length === 1
    )
  );
}

function readSeries(series, knownThrough) {
  if (!Array.isArray(series) || !series.length || series.length > count)
    throw Error('5分足の件数が不正です。');
  let previous = from - intervalMs;
  return series.map((row) => {
    if (!row || typeof row !== 'object' || Array.isArray(row)) throw Error('5分足の形式を確認してください。');
    const { time, open, high, low, close, volume, availableAt, availabilityBasis } = row;
    if (
      !Number.isSafeInteger(time) ||
      time < from ||
      time >= until ||
      time % intervalMs ||
      time <= previous
    ) {
      throw Error('5分足の時刻・順序・重複を確認してください。');
    }
    if (availabilityBasis !== 'assumed' || availableAt !== time + intervalMs || availableAt > knownThrough) {
      throw Error('公開足の利用可能時刻が資料と一致しません。');
    }
    if (
      ![open, high, low, close].every((value) => Number.isFinite(value) && value > 0) ||
      low > Math.min(open, close) ||
      high < Math.max(open, close) ||
      (volume !== null && (!Number.isFinite(volume) || volume < 0))
    ) {
      throw Error('価格または出来高が不正な5分足があります。');
    }
    previous = time;
    return { time, open, high, low, close, volume, availableAt, availabilityBasis };
  });
}

export function parseArchive(raw) {
  let input = raw;
  if (typeof raw === 'string') {
    if (raw.length > maxArchiveBytes) throw Error('保存資料は2 MiBまで読み込めます。');
    try {
      input = JSON.parse(raw);
    } catch {
      throw Error('保存資料のJSONを読み取れません。');
    }
  }
  if (
    !input ||
    input.mode !== 'live' ||
    input.exchange !== 'bulk' ||
    input.symbol !== 'SOL' ||
    input.from !== from ||
    input.until !== until ||
    input.availabilityBasis !== 'assumed' ||
    (Object.hasOwn(input, 'intervalMs') && input.intervalMs !== intervalMs)
  ) {
    throw Error('BULK SOL の2026年12月4日〜6日（UTC）の公開5分足資料を選んでください。');
  }
  if (
    input.spotSource !== spotSource ||
    input.perpSource !== perpSource ||
    !isRequest(input.spotUrl, spotEndpoint, {
      aggregate: 5,
      before_timestamp: until / 1000 - 1,
      limit: count,
      currency: 'usd',
      token: 'So11111111111111111111111111111111111111112',
    }) ||
    !isRequest(input.perpUrl, perpEndpoint, {
      symbol: 'SOL-USD',
      interval: '5m',
      startTime: from,
      endTime: until - 1,
      limit: count,
    })
  ) {
    throw Error('取得元、銘柄、または取得条件が公開市場APIの形式と一致しません。');
  }
  const { fetchedAt, spotFetchedAt, perpFetchedAt } = input;
  const knownThrough = Object.hasOwn(input, 'knownThrough') ? input.knownThrough : fetchedAt;
  if (
    ![fetchedAt, spotFetchedAt, perpFetchedAt, knownThrough].every(
      (time) => Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15
    ) ||
    fetchedAt !== Math.min(spotFetchedAt, perpFetchedAt) ||
    fetchedAt < until ||
    knownThrough > fetchedAt ||
    knownThrough < from
  ) {
    throw Error('取得時刻とデータの参照期限を確認してください。');
  }
  const spot = readSeries(input.spot, knownThrough);
  const perp = readSeries(input.perp, knownThrough);
  const spotTimes = new Set(spot.map((bar) => bar.time));
  if (!perp.some((bar) => spotTimes.has(bar.time))) throw Error('現物と先物の足に共通する時刻がありません。');
  const missingSpot = count - spot.length;
  const missingPerp = count - perp.length;
  if (input.missingSpot !== missingSpot || input.missingPerp !== missingPerp)
    throw Error('足の欠損件数が一致しません。');
  return {
    exchange: 'bulk',
    symbol: 'SOL',
    mode: 'archive',
    intervalMs,
    from,
    until,
    fetchedAt,
    spotFetchedAt,
    perpFetchedAt,
    knownThrough,
    availabilityBasis: 'assumed',
    spotSource,
    perpSource,
    spot,
    perp,
    missingSpot,
    missingPerp,
  };
}
