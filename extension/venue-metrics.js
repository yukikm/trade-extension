import { gmtradeMetrics } from './gmtrade-live-market.js';
// Each response is a public SOL market observation. Past candle selections never
// inherit these prices, rates or book sizes as historical execution conditions.
const mint = 'So11111111111111111111111111111111111111112';
const bulk = 'https://mainnet-api1.bulk.trade/api/v1/';
const pacifica = 'https://api.pacifica.fi/api/v1/';
const phoenix = 'https://perp-api.phoenix.trade/v1/';
const jupiter = 'https://perps-api.jup.ag/v2/';

function num(value) {
  if (
    !['number', 'string'].includes(typeof value) ||
    String(value).trim() === '' ||
    !Number.isFinite(Number(value))
  )
    throw Error('市場指標の数値を確認できません。');
  return Number(value);
}
function format(value) {
  return new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 10 }).format(num(value));
}
function unix(value, unit) {
  const ms = unit === 'ns' ? Math.floor(num(value) / 1e6) : unit === 's' ? num(value) * 1000 : num(value);
  if (!Number.isSafeInteger(ms) || ms < Date.UTC(2020, 0) || ms > Date.now() + 30000)
    throw Error('市場データの観測時刻が不正です。');
  return ms;
}
function book(sides, quote, unpack) {
  if (!Array.isArray(sides) || sides.length !== 2 || sides.some((s) => !Array.isArray(s) || !s.length))
    throw Error('買い板と売り板を確認できません。');
  const best = sides.map((side, i) => {
    const levels = side.map((r) => unpack(r).map(num));
    if (levels.some(([p, q]) => p <= 0 || q <= 0)) throw Error('板の価格・数量が不正です。');
    return levels.reduce((a, b) => ((i ? b[0] < a[0] : b[0] > a[0]) ? b : a));
  });
  if (best[0][0] > best[1][0]) throw Error('買い板と売り板の順序を確認できません。');
  return best.map(
    ([p, q], i) => (i ? '最良売り' : '最良買い') + '　' + format(p) + ' ' + quote + ' × ' + format(q) + ' SOL'
  );
}

export async function loadVenueMetrics(venue, { fetcher = fetch, signal } = {}) {
  if (venue === 'gmtrade') {
    const fetchedAt = Date.now();
    return (await gmtradeMetrics(fetcher, signal)).map((row) =>
      row.observedAt ? { ...row, fetchedAt } : row
    );
  }
  const jobs = [];
  function add(title, url, read) {
    jobs.push(
      (async () => {
        try {
          const timeout = AbortSignal.timeout(8000);
          const response = await fetcher(url, {
            credentials: 'omit',
            redirect: 'error',
            referrerPolicy: 'no-referrer',
            cache: 'no-store',
            signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
          });
          if (!response.ok) throw Error('HTTP ' + response.status);
          return { title, source: url, ...read(await response.json()), fetchedAt: Date.now() };
        } catch (err) {
          return { title, source: url, error: err.message };
        }
      })()
    );
  }
  if (venue === 'bulk') {
    add('BULK SOL-USD 板', bulk + 'l2book?type=l2book&coin=SOL-USD&nlevels=5', (p) => {
      if (p.symbol !== 'SOL-USD' || p.updateType !== 'snapshot')
        throw Error('対象市場の板を確認できません。');
      // The current server uses nanoseconds. Previous snapshots used milliseconds.
      return {
        lines: book(p.levels, 'USD', (r) => [r.px, r.sz]),
        observedAt: unix(p.timestamp, num(p.timestamp) > 1e15 ? 'ns' : 'ms'),
      };
    });
    add('BULK SOL-USD 市場指標', bulk + 'ticker/SOL-USD', (p) => {
      if (p.symbol !== 'SOL-USD') throw Error('対象市場を確認できません。');
      return {
        observedAt: unix(p.timestamp, 'ns'),
        lines: [
          'マーク価格　' + format(p.markPrice) + ' USD',
          '資金調達率（1時間）　' + format(num(p.fundingRate) * 100) + '%',
          '建玉　' + format(p.openInterest) + ' SOL',
        ],
      };
    });
  } else if (venue === 'pacifica') {
    add('Pacifica SOL 板', pacifica + 'book?symbol=SOL', (p) => {
      if (!p.success || p.data?.s !== 'SOL') throw Error('対象市場の板を確認できません。');
      return { lines: book(p.data.l, 'USD', (r) => [r.p, r.a]), observedAt: unix(p.data.t, 'ms') };
    });
    add('Pacifica SOL 市場指標', pacifica + 'info/prices', (p) => {
      const rows = p.success && p.data.filter((row) => row.symbol === 'SOL');
      if (rows.length !== 1) throw Error('SOLの契約を特定できません。');
      const [r] = rows;
      return {
        observedAt: unix(r.timestamp, 'ms'),
        lines: [
          'マーク価格　' + format(r.mark) + ' USD',
          '前時間の資金調達率　' + format(num(r.funding) * 100) + '%',
          '次時間の予想資金調達率　' + format(num(r.next_funding) * 100) + '%',
        ],
      };
    });
  } else if (venue === 'phoenix') {
    add('Phoenix SOL 板', phoenix + 'view/orderbook/SOL', (p) => {
      if (p.symbol !== 'SOL' || !Number.isSafeInteger(p.slot) || p.slot <= 0)
        throw Error('対象市場のスロットを確認できません。');
      return { lines: book([p.bids, p.asks], 'USDC', (r) => [r[0], r[1]]), slot: p.slot };
    });
    add('Phoenix SOL 資金調達', phoenix + 'funding/SOL/rates?limit=1', (p) => {
      if (p.symbol !== 'SOL' || p.rates?.length !== 1)
        throw Error('対象市場の直近の資金調達を確認できません。');
      return {
        observedAt: unix(p.rates[0].timestamp, 's'),
        lines: ['直近の決済済み資金調達率　' + format(p.rates[0].fundingRatePercentage) + '%'],
      };
    });
  } else if (venue === 'jupiter') {
    add('Jupiter SOL プール', jupiter + 'pool-info?mint=' + mint, (p) => ({
      lines: [
        'ロング基本借入率（1時間）　' + format(p.longBorrowRatePercent) + '%',
        'ショート基本借入率（1時間）　' + format(p.shortBorrowRatePercent) + '%',
        '新規手数料率　' + format(p.openFeePercent) + '%',
        'ロング利用可能流動性　' + format(p.longAvailableLiquidity) + ' USD',
        'ショート利用可能流動性　' + format(p.shortAvailableLiquidity) + ' USD',
      ],
    }));
  }
  return Promise.all(jobs);
}

export function showVenueMetrics(container, venue) {
  const section = document.createElement('details'),
    title = document.createElement('summary');
  title.textContent = '取引所の市場指標';
  const output = document.createElement('div'),
    button = document.createElement('button');
  button.type = 'button';
  button.textContent = 'SOL市場の最新公表値を照会';
  output.setAttribute('role', 'status');
  section.append(title, button, output);
  container.append(section);
  button.onclick = async () => {
    button.disabled = true;
    output.textContent = '取得中…';
    try {
      const rows = await loadVenueMetrics(venue);
      if (!section.isConnected) return;
      output.replaceChildren();
      for (const row of rows) {
        const header = document.createElement('a');
        header.textContent = row.title;
        header.href = row.source;
        header.target = '_blank';
        header.rel = 'noopener noreferrer';
        output.append(header);
        for (const line of row.error ? ['照会できません。' + row.error] : row.lines) {
          const p = document.createElement('p');
          p.textContent = line;
          output.append(p);
        }
        if (row.fetchedAt) {
          const when = document.createElement('small');
          const utc = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
          when.textContent =
            (row.observedAt
              ? '取引所時刻 ' + utc(row.observedAt) + ' ／ '
              : row.slot
                ? '取引所スロット ' + row.slot + ' ／ '
                : '') +
            '取得 ' +
            utc(row.fetchedAt);
          output.append(when);
        }
      }
    } catch (error) {
      if (section.isConnected) output.textContent = '照会できません。' + error.message;
    } finally {
      button.disabled = false;
    }
  };
}
