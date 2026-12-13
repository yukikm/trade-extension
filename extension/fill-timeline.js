import { priceIndex } from './analysis.js';
import { cashPostings } from './cash-postings.js';
import { decimal, numeric, positivePrice, textAmount } from './decimal.js';
import { createExitMarkets, loadExitDays, missingExitDays } from './exit-markets.js';
import { exitBasis } from './exit-reference.js';
import { tr } from './i18n.js';
import { button, el, table } from './review-elements.js';
import { reviewMarkets, spotReferenceAsset } from './review-markets.js';

const BAR = 300_000;
const venues = { bulk: 'BULK', pacifica: 'Pacifica', phoenix: 'Phoenix', jupiter: 'Jupiter', gmtrade: 'GMTrade' };
const actions = { 新規: 'Open', 増玉: 'Add', 部分決済: 'Reduce', 決済: 'Close', 最終決済: 'Close',
  担保等の変更: 'Collateral or other change', 担保移動: 'Collateral transfer', 資金調達: 'Funding',
  借入料: 'Borrow fee', 清算料: 'Liquidation fee', 手数料: 'Trading fee', 還元: 'Rebate' };
const kinds = { realized: ['実現損益', 'Realized P&L'], tradeFee: ['取引手数料', 'Trading fee'],
  rebate: ['還元', 'Rebate'], liquidation: ['清算料', 'Liquidation fee'],
  borrow: ['借入料', 'Borrow fee'], funding: ['資金調達', 'Funding'] };
const missing = () => tr('未確認', 'Unknown');
const amount = (value, unit) => numeric(value) ? value + ' ' + unit : missing();
const utc = (time, subMs = '') => Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15
  ? new Date(time).toISOString().replace('T', ' ').replace('Z', subMs + ' UTC') : missing();
const fillPrice = (value, unit) => positivePrice(value) ? amount(value, unit) : missing();
const priorTime = time => Number.isSafeInteger(time) && time >= BAR ? time - time % BAR - BAR : null;
const lines = (...values) => {
  const box = el('div');
  for (const value of values) if (value != null) box.append(el('div', value));
  return box;
};

function candle(bar, start, unit, { trade = false, oracle = false, outside = false, quote = 'USD' } = {}) {
  const usable = bar && bar.isFinal !== false && (bar.availableAt ?? start + BAR) >= start + BAR;
  const empty = outside ? tr('取得範囲外', 'Outside coverage') : missing();
  const price = usable && !(trade && numeric(bar.volume) && decimal(bar.volume) === 0n);
  const volume = oracle ? tr('原典に取引出来高なし', 'No trade volume in source')
    : usable && numeric(bar.volume) && bar.volume >= 0 ? amount(bar.volume, unit) : empty;
  const range = price ? textAmount(decimal(bar.high) - decimal(bar.low)) + ' ' + quote + ' (' + bar.low + '–' + bar.high + ')' : empty;
  const at = usable ? utc(bar.availableAt ?? start + BAR) : null;
  return lines(tr('終値 ', 'Close ') + (price ? amount(bar.closeExact ?? bar.close, quote) : empty),
    tr('値幅（安値–高値） ', 'Range (low–high) ') + range, tr('出来高 ', 'Volume ') + volume,
    at && tr('利用可能 ', 'Available ') + at + (bar.availabilityBasis == null || bar.availabilityBasis === 'assumed'
      ? tr('（足確定時と仮定）', ' (assumed at close)') : ''));
}

function fill(position, e, base) {
  if (e.type === 'usdFill') return [amount(e.sizeUsd, 'USD'), fillPrice(e.price, 'USD / ' + base)];
  if (e.type === 'collateral') return [tr('担保移動 ', 'Collateral transfer ') + amount(e.collateralUsdDelta, 'USD'), '—'];
  if (e.type === 'gmtrade') {
    if (e.action === '担保等の変更') return ['—', '—'];
    const atoms = tr('指数トークン最小単位', 'index token atoms');
    return [lines(amount(e.deltaAtoms, atoms), e.quantitySol != null ? amount(e.quantitySol, 'SOL') : null),
      e.quantitySol != null ? fillPrice(e.executionUsd, 'USD / SOL') :
        fillPrice(e.executionPerAtom, tr('USD / 指数トークン最小単位', 'USD / index token atom'))];
  }
  if (e.type !== 'fill') return ['—', '—'];
  const quote = (position.native && position.venue === 'phoenix') ||
    (position.venue === 'pacifica' && (e.importSource ?? position.importSource) === 'exchange') ? 'USDC' : 'USD';
  return [amount(e.quantity, base), fillPrice(e.price, quote + ' / ' + base)];
}

function cashLine(row) {
  const original = [tr(...kinds[row.kind]), amount(row.originalAmount, row.currency)];
  if (row.allocationReason === 'precision')
    original.unshift(tr('口座明細・建玉別の配分は未確定', 'Account receipt · position allocation unknown'));
  if (row.currency !== 'USD') original.push(amount(row.usdAmount, 'USD'));
  if (row.sourceAmount != null) original.push(tr('原額 ', 'Reported ') + row.sourceAmount +
    (' ' + row.currency + (row.sourceUnit ? ' ' + row.sourceUnit : '')));
  original.push(row.field);
  if (row.allocationSource || row.settlementSource) original.push(row.allocationSource ?? row.settlementSource);
  if (row.currency !== 'USD') original.push(row.conversion.source);
  if (row.postedAt == null) original.push(tr('計上時刻未確認', 'Posting time unknown'));
  if (row.reason && row.reason !== 'posting_time_unknown') original.push(tr('照合保留', 'Unverified'));
  return original.join(' · ');
}

function eventSource(p, demo) {
  if (demo) return tr('デモ約定', 'Synthetic fills');
  if (p.native) return { phoenix: 'Phoenix trades / closed positions', jupiter: 'Jupiter trades / positions',
    gmtrade: p.historySource === 'indexer' ? 'GMTrade indexer / TradeEvent' :
      p.historySource === 'rpc' ? 'Solana RPC / GMTrade TradeEvent' : 'GMTrade TradeEvent / ' + tr('ローカルJSON', 'local JSON') }[p.venue];
  return p.importSource === 'exchange' ? venues[p.venue] + ' API' : p.importSource === 'file'
    ? tr('正規化済み履歴JSON', 'Normalized history JSON') : tr('取込履歴（取得元未記録）', 'Imported history (source not recorded)');
}

export function fillTimeline(p, { context, perp, venue, demo, historicalExits, peers, draft }) {
  const section = el('section', null, 'review-fill-timeline');
  const spotAsset = spotReferenceAsset(p);
  const priceBasis = exitBasis(venue, demo);
  const oracle = priceBasis === 'oracle';
  const base = p.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/i, '');
  const sourceName = eventSource(p, demo);
  const key = (type, scope, id) => JSON.stringify([type, scope ?? null, id]);
  // Reversal costs are shared with the other position in the same market.
  if (draft.receiptPosition !== p) {
    const accountReceipts = new Set(p.events.filter(e => e.accountFee).map(e => key(e.type,e.idScope,e.id)));
    draft.receipts = cashPostings(p.native ? [p] : peers.filter(other => !other.native && other.symbol === p.symbol))
      .filter(r => r.positionId === p.id || (r.allocationReason === 'precision' &&
        accountReceipts.has(key(r.sourceType,r.idScope,r.sourceId))));
    draft.receiptPosition = p;
  }
  const grouped = new Map();
  for (const r of draft.receipts) {
    const id = key(r.sourceType, r.idScope, r.sourceId);
    if (!grouped.has(id)) grouped.set(id, []);
    grouped.get(id).push(r);
  }
  const spotLabel = demo ? tr('合成現物', 'Synthetic spot') :
    spotAsset ? 'GeckoTerminal · ' + (context?.poolLabel?.(spotAsset) ?? reviewMarkets[spotAsset]?.label ?? spotAsset) : tr('現物プール未特定', 'Spot pool unknown');
  const exchangeLabel = demo ? tr('合成先物', 'Synthetic perpetual') : venues[venue] + ' · ' +
    (oracle ? venue === 'jupiter' ? 'Pyth ' + base + '/USD' : base + '/USD ' + tr('参照価格', 'reference price')
      : base + ' ' + tr('先物約定足', 'perp trade candles'));
  function render() {
    const marketFor = createExitMarkets({ venue, demo, perp, historicalExits, priceBasis });
    const market = marketFor(p);
    const index = priceIndex(market?.perp, Number.MAX_SAFE_INTEGER);
    let first = Infinity, last = -Infinity;
    for (const t of index.keys()) { first = Math.min(first, t); last = Math.max(last, t); }
    const times = new Set(), pending = [], used = new Set();
    const stamps = new Map();
    for (const e of p.events) {
      const stamp = utc(e.time, e.subMs);
      stamps.set(stamp, (stamps.get(stamp) ?? 0) + 1);
    }
    const rows = p.events.map(e => {
      const start = priorTime(e.time);
      const outside = !demo && market?.recent && start != null && start < Math.floor(Date.now() / BAR) * BAR - 1000 * BAR;
      const bar = start == null ? null : index.get(start, e.time);
      if (start != null && !outside && start + BAR <= Date.now() && !bar) times.add(start);
      const instant = { ...p, openedAt: e.time };
      const spot = start == null ? null : context(instant, 'candle');
      const id = key(p.native ? p.venue : e.type, e.idScope, e.id);
      used.add(id);
      const cash = grouped.get(id) ?? [];
      const [size, price] = fill(p, e, base);
      const stamp = utc(e.time, e.subMs);
      const sequence = e.sourceOrder ?? (p.native && p.venue === 'gmtrade' ? e.tradeId : null);
      const close = ['部分決済','決済','最終決済'].includes(e.action);
      const gross = cash.filter(r => r.kind === 'realized').map(cashLine);
      if (close && !gross.length) gross.push(missing());
      // The local GMTrade JSON still contains a reported amount when its
      // on-chain verification or collateral conversion is outstanding.
      if (e.type === 'gmtrade' && numeric(e.pnl) && !cash.some(r => r.kind === 'realized' && r.originalAmount != null))
        gross.push('TradeEvent.pnl · ' + amount(e.pnl, 'USD'));
      const costs = cash.filter(r => r.kind !== 'realized').map(cashLine);
      if (!costs.length) costs.push(e.accountFee ? tr('口座費用の建玉配分は未確定', 'Account fee allocation unknown') : missing());
      return [
        lines(stamp, tr(e.action, actions[e.action] ?? e.action), sequence != null ? tr('元順序 ', 'Source sequence ') + sequence :
          stamps.get(stamp) > 1 && !p.native ? tr('同時刻・表示は取込順', 'Same timestamp · import order') : null),
        size, price, lines(...(gross.length ? gross : ['—']), ...costs),
        utc(start), candle(spot, start, 'USD', { outside: context(instant, 'outside') }),
        candle(bar, start, base, { trade: !oracle, oracle, quote: !demo && ['pacifica','phoenix'].includes(venue) ? 'USDC' : 'USD', outside: outside || (last >= first && (start < first || start > last)) }),
        lines(sourceName, e.idScope, e.id, (e.orderId ?? e.order) ? tr('注文 ', 'Order ') + (e.orderId ?? e.order) : null),
      ];
    });
    for (const [id, items] of grouped) if (!used.has(id)) pending.push(...items);
    section.replaceChildren(el('h4', tr('全明細と直前の確定5分足', 'All events and preceding closed 5-minute candles')),
      el('small', tr('金額は受取が正・支払が負。値幅と出来高は各原典の直前1本です。', 'Cash received is positive and paid is negative. Range and volume use one preceding candle from each source.')),
      table([tr('時刻 UTC・明細', 'Time (UTC) and event'), tr('約定数量・単位', 'Fill size and unit'), tr('約定価格', 'Fill price'),
        tr('実現損益・費目と出典', 'Realized P&L, costs and sources'), tr('直前足の開始 UTC', 'Prior candle start (UTC)'),
        spotLabel, exchangeLabel, tr('明細出典・ID', 'Event source and ID')], rows));
    if (pending.length) section.append(el('p', tr('個別明細の時刻へ配分できない建玉集計', 'Position totals without individual posting times')),
      lines(...pending.map(cashLine)));
    const days = missingExitDays([{position:p, results:[...times].map(time => ({missingExitBarAt:time}))}], marketFor);
    if (days.length) {
      const load = button(tr('明細直前の取引所足を取得', 'Load exchange candles preceding events'), async () => {
        if (draft.loadingFillDays) return;
        draft.loadingFillDays = load.disabled = true;
        try {
          const result = await loadExitDays(days, {venue, historicalExits});
          if (historicalExits.signal.aborted) return;
          draft.fillDayError = result.lastError;
          historicalExits.onLoad();
        } finally {
          draft.loadingFillDays = false;
          if (!historicalExits.signal.aborted) draft.refreshTimeline?.();
        }
      });
      load.disabled = Boolean(draft.loadingFillDays);
      section.append(load);
    }
    if (draft.fillDayError) section.append(el('p', draft.fillDayError));
  }
  draft.refreshTimeline = render;
  render();
  return section;
}
