import { publicMarketFetch } from './public-market-reads.js';
import { isOrderAsset, jupiterMints } from './markets.js';
import { orderBook, priceAtSize } from './book-impact.js';
import { PRECISION, textAmount, millisecondsFromNanoseconds, timestampDigits } from './decimal.js';
import { tr } from './i18n.js';
import { gmtradeMetrics } from './gmtrade-live-market.js';
// Each response is a public market observation. Past candle selections never
// inherit these prices, rates or book sizes as historical execution conditions.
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
    throw Error(tr('市場指標の数値を確認できません。', 'Invalid market metric.'));
  return Number(value);
}
function format(value) {
  return new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 10 }).format(num(value));
}
// A JSON number just below a depth boundary may round up in binary64.
// Keep the source digits for level fields, preserving numeric slots and times.
function levelDigits(key, value, context) {
  return typeof value === 'number' && ['px', 'sz', 'p', 'a', '0', '1', 'markPrice', 'mark'].includes(key)
    ? context?.source ?? value : timestampDigits(key, value, context);
}
const bookFormat = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 * Number(PRECISION) });
function unix(value, unit) {
  const ms = unit === 'ns' ? millisecondsFromNanoseconds(value) : unit === 's' ? num(value) * 1000 : num(value);
  if (!Number.isSafeInteger(ms) || ms < Date.UTC(2020, 0) || ms > Date.now() + 30000)
    throw Error(tr('市場データの観測時刻が不正です。', 'Invalid observation time.'));
  return ms;
}
function book(sides, quote, unpack, symbol) {
  const levels = orderBook(sides, unpack);
  if (!levels) return { errorCode: 'invalid', error: tr('板の価格・数量を照合できません。', 'Cannot verify order book prices and quantities.') };
  if (levels[0][0][0] >= levels[1][0][0])
    return { errorCode: 'crossed', error: tr('買い板と売り板の順序を確認できません。', 'Cannot verify the bid and ask order.') };
  const lines = levels.map(([[price, size]], i) =>
    (i ? tr('最良売り', 'Best ask') : tr('最良買い', 'Best bid')) + ' ' + bookFormat.format(textAmount(price)) +
    ' ' + quote + ' × ' + bookFormat.format(textAmount(size)) + ' ' + symbol);
  return { lines, levels, quote };
}

function impactLines({ levels, quote }, { side, notional, compareNotional }) {
  // The dashboard inputs are USD. This view has no verified USD/USDC rate.
  if (quote !== 'USD') return [tr('USD元本をUSDCへ換算するレートを確認できないため、板でのサイズ別試算を保留します。',
    'Size estimates require a verified USD to USDC exchange rate.')];
  const direction = side === 'long' ? tr('買い', 'Buy') : tr('売り', 'Sell');
  const rows = [notional, compareNotional].map(amount => {
    const estimate = priceAtSize(levels[side === 'long' ? 1 : 0], side, amount);
    if (!estimate) return tr('入力範囲内の元本を指定してください。', 'Enter a notional within the allowed range.');
    const label = direction + ' ' + bookFormat.format(amount) + ' ' + quote + ' · ';
    if (estimate.visible != null) return label + tr(
      '表示板が不足（確認できた金額 ' + bookFormat.format(estimate.visible) + ' ' + quote + '）',
      'Insufficient depth. Visible amount ' + bookFormat.format(estimate.visible) + ' ' + quote);
    return label + tr('平均価格 ', 'Average price ') + format(estimate.average) +
      ' ' + quote + tr(' · 最良気配からの不利幅 ', ' · Impact vs. best price ') + estimate.bps.toFixed(2) + ' bp';
  });
  rows.push(tr('取得時の板だけで各元本を別々に試算。手数料・板の変動は含まず、過去の損益には反映しません。',
    'Each size uses the same order book snapshot independently. Excludes fees and book changes. Historical P&L is unchanged.'));
  return rows;
}

export async function loadVenueMetrics(venue, { fetcher = publicMarketFetch, signal, symbol = 'SOL' } = {}) {
  if (!isOrderAsset(symbol)) throw Error(tr('銘柄を確認してください。', 'Check the asset.'));
  if (venue === 'gmtrade') {
    const fetchedAt = Date.now();
    return (await gmtradeMetrics(fetcher, signal, symbol)).map((row) =>
      row.observedAt ? { ...row, fetchedAt } : row
    );
  }
  const jobs = [];
  function add(title, url, read) {
    title = title.replace('SOL', symbol);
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
          return { title, source: url, ...read(JSON.parse(await response.text(), levelDigits)), fetchedAt: Date.now() };
        } catch (err) {
          return { title, source: url, error: err.message };
        }
      })()
    );
  }
  if (venue === 'bulk') {
    add(tr('BULK SOL-USD 板', 'BULK SOL-USD order book'), bulk + 'l2book?type=l2book&coin=' + symbol + '-USD&nlevels=5', (p) => {
      if (p.symbol !== symbol + '-USD' || p.updateType !== 'snapshot')
        throw Error(tr('対象市場の板を確認できません。', 'Cannot verify this market’s order book.'));
      // The current server uses nanoseconds. Previous snapshots used milliseconds.
      const nativeNs = num(p.timestamp) > 1e15;
      const observedAt = unix(p.timestamp, nativeNs ? 'ns' : 'ms');
      return {
        ...book(p.levels, 'USD', (r) => [r.px, r.sz], symbol),
        observedAt, observedAtNs: nativeNs ? String(p.timestamp) : String(BigInt(observedAt) * 1_000_000n),
      };
    });
    add(tr('BULK SOL-USD 市場指標', 'BULK SOL-USD metrics'), bulk + 'ticker/' + symbol + '-USD', (p) => {
      if (p.symbol !== symbol + '-USD') throw Error(tr('対象市場を確認できません。', 'Cannot verify this market.'));
      return {
        observedAt: unix(p.timestamp, 'ns'), observedAtNs: String(p.timestamp), markPrice: p.markPrice,
        lines: [
          tr('マーク価格　', 'Mark price ') + format(p.markPrice) + ' USD',
          tr('資金調達率（1時間）　', 'Hourly funding rate ') + format(num(p.fundingRate) * 100) + '%',
          tr('建玉　', 'Open interest ') + format(p.openInterest) + ' ' + symbol,
        ],
      };
    });
  } else if (venue === 'pacifica') {
    add(tr('Pacifica SOL 板', 'Pacifica SOL order book'), pacifica + 'book?symbol=' + symbol, (p) => {
      if (!p.success || p.data?.s !== symbol) throw Error(tr('対象市場の板を確認できません。', 'Cannot verify this market’s order book.'));
      return { ...book(p.data.l, 'USDC', (r) => [r.p, r.a], symbol), observedAt: unix(p.data.t, 'ms') };
    });
    add(tr('Pacifica SOL 市場指標', 'Pacifica SOL metrics'), pacifica + 'info/prices', (p) => {
      const rows = p.success && p.data.filter((row) => row.symbol === symbol);
      if (rows.length !== 1) throw Error(tr('対象の契約を特定できません。', 'Cannot identify the selected contract.'));
      const [r] = rows;
      return {
        observedAt: unix(r.timestamp, 'ms'), markPrice: r.mark,
        lines: [
          tr('マーク価格　', 'Mark price ') + format(r.mark) + ' USDC',
          tr('前時間の資金調達率　', 'Last hour’s funding rate ') + format(num(r.funding) * 100) + '%',
          tr('次時間の予想資金調達率　', 'Estimated next hourly funding rate ') + format(num(r.next_funding) * 100) + '%',
        ],
      };
    });
  } else if (venue === 'phoenix') {
    add(tr('Phoenix SOL 板', 'Phoenix SOL order book'), phoenix + 'view/orderbook/' + symbol, (p) => {
      if (p.symbol !== symbol || !Number.isSafeInteger(p.slot) || p.slot <= 0)
        throw Error(tr('対象市場のスロットを確認できません。', 'Cannot verify the market slot.'));
      return { ...book([p.bids, p.asks], 'USDC', (r) => [r[0], r[1]], symbol), slot: p.slot };
    });
    add(tr('Phoenix SOL 資金調達', 'Phoenix SOL funding'), phoenix + 'funding/' + symbol + '/rates?limit=1', (p) => {
      if (p.symbol !== symbol || p.rates?.length !== 1)
        throw Error(tr('対象市場の直近の資金調達を確認できません。', 'Cannot verify the latest funding for this market.'));
      return {
        observedAt: unix(p.rates[0].timestamp, 's'),
        lines: [tr('直近の決済済み資金調達率　', 'Last settled funding rate ') + format(p.rates[0].fundingRatePercentage) + '%'],
      };
    });
  } else if (venue === 'jupiter' && Object.hasOwn(jupiterMints, symbol)) {
    add(tr('Jupiter SOL プール', 'Jupiter SOL pool'), jupiter + 'pool-info?mint=' + jupiterMints[symbol], (p) => {
      // The current pool endpoint omits identity. Reject any explicit contradiction.
      if ([p.mint, p.tokenMint].some(mint => mint != null && mint !== jupiterMints[symbol]) ||
          [p.symbol, p.tokenSymbol].some(asset => asset != null && asset !== symbol))
        throw Error(tr('対象のプールを確認できません。', 'Cannot verify this pool.'));
      return { lines: [
        tr('ロング基本借入率（1時間）　', 'Long base borrowing rate (hourly) ') + format(p.longBorrowRatePercent) + '%',
        tr('ショート基本借入率（1時間）　', 'Short base borrowing rate (hourly) ') + format(p.shortBorrowRatePercent) + '%',
        tr('新規手数料率　', 'Opening fee rate ') + format(p.openFeePercent) + '%',
        tr('ロング利用可能流動性　', 'Available long liquidity ') + format(p.longAvailableLiquidity) + ' USD',
        tr('ショート利用可能流動性　', 'Available short liquidity ') + format(p.shortAvailableLiquidity) + ' USD',
      ] };
    });
  }
  return Promise.all(jobs);
}

export function showVenueMetrics(container, venue, symbol = 'SOL', getDraft, signal) {
  const section = document.createElement('details'),
    title = document.createElement('summary');
  title.textContent = tr('取引所の市場指標', 'Exchange market metrics');
  const output = document.createElement('div'),
    button = document.createElement('button');
  button.type = 'button';
  button.textContent = tr(symbol + '市場の最新公表値を照会', 'Get latest public ' + symbol + ' data');
  output.setAttribute('role', 'status');
  section.append(title, button, output);
  container.append(section);
  let update = () => {};
  button.onclick = async () => {
    update = () => {};
    button.disabled = true;
    output.textContent = tr('取得中…', 'Loading…');
    try {
      const rows = await loadVenueMetrics(venue, { symbol, signal });
      if (!section.isConnected) return;
      output.replaceChildren();
      for (const row of rows) {
        const header = document.createElement('a');
        header.textContent = row.title;
        header.href = row.source;
        header.target = '_blank';
        header.rel = 'noopener noreferrer';
        output.append(header);
        for (const line of row.error ? [tr('照会できません。', 'Data unavailable. ') + row.error] : row.lines) {
          const p = document.createElement('p');
          p.textContent = line;
          output.append(p);
        }
        if (row.levels && getDraft) {
          const comparison = document.createElement('div');
          comparison.className = 'book-impact';
          output.append(comparison);
          update = () => {
            comparison.replaceChildren(...impactLines(row, getDraft()).map(line => {
              const p = document.createElement('p');
              p.textContent = line;
              return p;
            }));
          };
          update();
        }
        if (row.fetchedAt) {
          const when = document.createElement('small');
          const utc = (t) => new Date(t).toISOString().slice(0, 19).replace('T', ' ') + ' UTC';
          when.textContent =
            (row.observedAt
              ? tr('取引所時刻 ', 'Exchange time ') + utc(row.observedAt) + tr(' ／ ', '  /  ')
              : row.slot
                ? tr('取引所スロット ', 'Exchange slot ') + row.slot + tr(' ／ ', '  /  ')
                : '') +
            tr('取得 ', 'Retrieved ') +
            utc(row.fetchedAt);
          output.append(when);
        }
      }
    } catch (error) {
      if (section.isConnected) output.textContent = tr('照会できません。', 'Data unavailable. ') + error.message;
    } finally {
      button.disabled = false;
    }
  };
  return () => update();
}
