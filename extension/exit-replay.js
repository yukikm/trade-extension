import { nativeCashPostings } from './native-cash-postings.js';
import { cashPostings } from './cash-postings.js';
import { sourceEventKey } from './review.js';
import { receiptTerms } from './cash-terms.js';
import { convertQuote, historicalCosts, matchesCostSchedule, observedFx, quoteCurrency } from './historical-costs.js';
import { tr } from './i18n.js';
import { priceIndex } from './analysis.js';
import { BPS, UNIT, decimal, displayValue, numeric, positive, positivePrice, textAmount } from './decimal.js';
import { exitBasis, exitSettlement, oracleEntries, oracleNote } from './exit-reference.js';
import { closedBy } from './review.js';

const BAR = 300_000;
const HOUR = 3_600_000;
// review.js settles the gross P&L of a reconstructed position at 18 decimals.
const HISTORY_STEP = UNIT / (10n ** 18n);
export const heldExit = (reason) => ({
  status: 'held', reason, net: null, netExact: null, difference: null, differenceExact: null, assumptions: '',
});

function validRate(value, signed = false) {
  if (!numeric(value)) return false;
  if (typeof value === 'number') return value >= (signed ? -100 : 0) && value <= 100;
  // Check the original digits before conversion rounds an out-of-range rate
  // to 100 or a tiny negative fee to zero. Accept decimal exponents too.
  const [mantissa, exponent = '0'] = value.split(/[eE]/);
  const [whole, fraction = ''] = mantissa.replace(/^[-+]/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return true;
  if (!signed && value.startsWith('-')) return false;
  const places = digits.length + Number(exponent) - fraction.length;
  return places < 3 || (places === 3 && /^10*$/.test(digits));
}

export function validExitCosts({ feeBps = 3.5, slippageBps = 2, carryBpsPerHour = 0 }) {
  return validRate(feeBps) && validRate(slippageBps) && validRate(carryBpsPerHour, true);
}

export function validExitSettings({ holdMinutes, ...costs }) {
  return Number.isSafeInteger(holdMinutes) && holdMinutes > 0 && holdMinutes % 5 === 0 &&
    Number.isSafeInteger(holdMinutes * 60_000) && validExitCosts(costs);
}

// Only absent bars are candidates for backfill. A later revision or a
// conflicting price must not turn into a fill after fetching a day again.
export function indexExitBars(perp, asOf) {
  const index = priceIndex(perp, asOf);
  const observed = new Set(perp.map((bar) => bar?.time));
  return {
    get: (time) => index.get(time, time + BAR),
    has: (time) => observed.has(time),
  };
}

// The closing lifecycle and the newly opened lifecycle share one exchange
// receipt. Resolve both before filtering the comparison to a side or a date.
export function bulkReversalFees(positions) {
  const bulk = positions.filter(p => p.venue === 'bulk' && p.events?.some(e => e.part));
  const key = (positionId, id, scope, part, at) => JSON.stringify([positionId, id, scope, part, at]);
  const rows = new Map(cashPostings(bulk).filter(r => r.part && ['tradeFee', 'rebate'].includes(r.kind))
    .map(r => [key(r.positionId, r.sourceId, r.idScope, r.part, r.postedAt), r]));
  const shares = new Map();
  for (const p of bulk) for (const e of p.events) {
    if (!e.part) continue;
    const receipt = sourceEventKey(e);
    if (!shares.has(receipt)) shares.set(receipt, {});
    shares.get(receipt)[e.part] = rows.get(key(p.id, e.id, e.idScope, e.part, e.time));
  }
  const confirmed = new Map();
  for (const [id, { open, close }] of shares) {
    if (open && close && !open.reason && !close.reason) confirmed.set(id, open);
  }
  return confirmed;
}

// A legacy account total may contain a fixed stablecoin peg. Use dated
// receipts for the actual side of a comparison with a historically valued exit.
export function actualExitUsd(position, schedule, symbol) {
  const actual = exitSettlement(position);
  if (!schedule) return actual.netExact ?? actual.net;
  const currency = quoteCurrency(position.venue);
  const complete = numeric(actual.netExact) && numeric(actual.costExact);
  if (!complete && position.cashHold !== 'unconverted') return null;
  // A verified USD settlement can be retained when its fees are already in
  // USD or valued at the receipt time. A fixed peg needs a dated valuation.
  const needsFx = currency !== 'USD' || position.events.some(e =>
    e.cash && e.cash.currency !== 'USD' && e.cash.conversion?.kind !== 'observed');
  if (complete && !needsFx) return actual.netExact;
  if (position.events.some(e => e.accountFee || e.coverageHold)) return null;
  // Posted USD totals and the receipt's own observed rate are independent of
  // hypothetical exit settings. Use external rates only for their own market.
  const matched = matchesCostSchedule(schedule, position.venue, symbol, position.side, position.market);
  const receipts = cashPostings([position]);
  if (!receipts.some(r => r.kind === 'realized')) return null;
  let value = 0n;
  for (const r of receipts) {
    if ((r.reason && r.reason !== 'unconverted') || !numeric(r.originalAmount)) return null;
    const denomination = r.kind === 'realized' ? currency : r.currency;
    const fx = r.conversion?.kind === 'observed' && denomination === r.currency
      ? { usdPerUnit: r.conversion.rate } : observedFx(matched ? schedule : null, denomination, r.postedAt);
    const amount = convertQuote(decimal(r.originalAmount), fx);
    if (amount == null) return null;
    value += amount;
  }
  return textAmount(value);
}

export function replayExit({
  position,
  perp = [],
  venue,
  symbol = 'SOL',
  priceBasis = 'trade',
  holdMinutes,
  asOf = Date.now(),
  bars,
  feeBps = 3.5,
  slippageBps = 2,
  carryBpsPerHour = 0,
  costSchedule, reversalFees, actualNetExact,
}) {
  if (
    typeof position?.symbol !== 'string' ||
    position.venue !== venue ||
    position.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '') !== symbol
  ) {
    return heldExit(tr('建玉に対応する取引所・銘柄の先物足がありません。', 'No perp trade candles are available for this exchange and market.'));
  }
  if (!validExitSettings({ holdMinutes, feeBps, slippageBps, carryBpsPerHour }))
    return heldExit(tr('保有時間と仮定する費用を確認してください。', 'Check the holding time and assumed costs.'));
  if (
    !['long', 'short'].includes(position.side) ||
    !Number.isSafeInteger(asOf) || !closedBy(position, asOf) ||
    !Number.isSafeInteger(position.openedAt) || position.openedAt < 0 || position.openedAt > position.closedAt
  ) {
    return heldExit(tr('評価時点までに確定した決済履歴が必要です。', 'The position must have closed by the evaluation time.'));
  }
  const oracle = priceBasis === 'oracle';
  if ((oracle || position.native) && priceBasis !== exitBasis(venue, false))
    return heldExit(tr('取引所と価格の種類が一致しません。', 'The price basis does not match the exchange.'));
  // Check the schedule before requesting GMTrade's preceding entry closes.
  // No historical price can make an unfinished or truncated scenario valid.
  const nativeOracle = oracle && position.native;
  const fills = position.events?.filter(e => (nativeOracle || e.type === 'fill') && ['新規', '増玉'].includes(e.action)) ?? [];
  const invalidEntry = () => heldExit(tr('全入口の時刻・数量・価格・手数料が必要です。', 'Each entry needs a timestamp, quantity, price and fee.'));
  if (fills[0]?.action !== '新規' || fills[0].time !== position.openedAt ||
      fills.some(e => !Number.isSafeInteger(e.time) || e.time < position.openedAt || e.time > position.closedAt))
    return invalidEntry();
  // A first fill even one microsecond after a boundary must wait for the
  // following five-minute open after the full holding time has elapsed.
  const afterMs = position.openedAfterMs || fills[0].subMs ? 1 : 0;
  const exitTime = Math.ceil((position.openedAt + afterMs) / BAR) * BAR + holdMinutes * 60_000;
  if (fills.some(e => e.time >= exitTime))
    return heldExit(tr('仮の決済時刻以降に増玉があります。全入口を固定できません。', 'The position increased at or after the simulated exit. This would omit an entry.'));
  if (exitTime + BAR > asOf) return heldExit(tr('仮の出口に使う5分足は評価時点で未確定です。', 'The exit candle had not closed by the evaluation time.'));
  const settlement = exitSettlement(position);
  const index = bars ?? indexExitBars(perp, asOf);
  let entries = fills;
  if (nativeOracle) {
    if (!costSchedule && (!numeric(settlement.netExact) || !numeric(settlement.costExact)))
      return heldExit(tr('実際の取引純損益と費用を照合できません。', 'Trade net P&L and costs could not be verified.'));
    const normalized = oracleEntries(position, fills, index);
    if (normalized.reason) return { ...heldExit(normalized.reason), ...normalized };
    entries = normalized.entries ?? [];
  }
  if (entries.length !== fills.length || entries.some(e =>
      !positivePrice(nativeOracle ? e.quantity ?? e.sizeUsd : e.quantity) || !positivePrice(e.price) || (!costSchedule && !numeric(e.fee))))
    return invalidEntry();
  const bar = index.get(exitTime);
  if (!bar && index.has(exitTime)) return heldExit(tr('5分足の終了までに有効な出口価格を確認できません。', 'No valid exit price was available by the end of the 5-minute candle.'));
  if (!bar) return { ...heldExit(tr('仮の出口に使う5分足を取得できていません。', 'The 5-minute exit candle is missing.')), missingExitBarAt: exitTime };
  if (!oracle && !positive(bar.volume)) return heldExit(tr('仮の出口に使う5分足の正の出来高を確認できません。', 'The 5-minute exit candle has no confirmed positive volume.'));
  const direction = position.side === 'long' ? 1n : -1n;
  const slippedPrice = decimal(bar.open) * (BPS - direction * decimal(slippageBps));
  const exitPrice = slippedPrice / BPS;
  let usdExitValue = 0n, quantity = 0n,
    entryValue = 0n,
    entryFees = 0n,
    exposureTime = 0n;
  const costEntries = [];
  const market = venue === 'gmtrade' ? position.market : null;
  const currency = quoteCurrency(venue);
  const matched = costSchedule && matchesCostSchedule(costSchedule, venue, symbol, position.side, market);
  const nativeFees = new Map();
  if (costSchedule && position.native) {
    for (const row of nativeCashPostings(position).filter(row => ['tradeFee','rebate'].includes(row.kind))) {
      nativeFees.set(row.sourceId, nativeFees.has(row.sourceId) ? null : row);
    }
  }
  for (const [i, entry] of entries.entries()) {
    const usd = oracle && position.native && entry.sizeUsd != null;
    const qty = usd ? 0n : decimal(entry.quantity);
    // Keep products at scale² until settlement. Rounding each entry separately
    // would turn splitting a flat trade into a non-zero gain or loss.
    const value = usd ? decimal(entry.sizeUsd) * UNIT : qty * decimal(entry.price);
    // Apply the price ratio directly to each USD entry. In particular, never
    // turn a Jupiter size change into an alleged number of filled tokens.
    if (usd) usdExitValue += value * slippedPrice / (BPS * decimal(entry.price));
    quantity += qty;
    entryValue += value;
    const fee = numeric(entry.fee) ? decimal(entry.fee) : null;
    if (fee != null) entryFees += fee;
    if (costSchedule) {
      const event = fills[i];
      const reversal = venue === 'bulk' && event.part === 'open';
      const fromLedger = position.native || reversal;
      const receipt = reversal ? reversalFees?.get(sourceEventKey(event)) : nativeFees.get(event.id);
      const exchange = position.native || receipt?.allocationSource || event.importSource === 'exchange';
      const original = fromLedger ? receipt?.originalAmount :
        numeric(event.originalCost ?? entry.fee) ? textAmount(-decimal(event.originalCost ?? entry.fee)) : null;
      const terms = fromLedger ? receipt : receiptTerms(event, event.originalCost ?? entry.fee);
      let signedUsd = fromLedger ? receipt?.usdAmount : fee == null ? null : textAmount(-fee);
      let conversion = terms?.conversion;
      if (terms && terms.currency !== 'USD') {
        if (conversion?.kind !== 'observed') {
          const fx = observedFx(matched ? costSchedule : null, terms.currency, entry.time);
          conversion = fx ? { kind: 'observed', time: entry.time, rate: fx.usdPerUnit, source: fx.source } : null;
        }
        // The normalized ledger only represents 18 decimal places. Value the
        // original signed receipt directly at the posting rate, like actual P&L.
        const valueUsd = numeric(original) ? convertQuote(decimal(original), conversion && { usdPerUnit:conversion.rate }) : null;
        signedUsd = valueUsd == null ? null : textAmount(valueUsd);
      }
      const entryFx = observedFx(matched ? costSchedule : null, currency, entry.time);
      costEntries.push({ time: entry.time, subMs: entry.subMs ?? event.subMs, usd: convertQuote(value / UNIT, entryFx),
        notionalFx: currency === 'USD' ? undefined : entryFx, quantity: usd ? null : qty, fixedFee: numeric(signedUsd) ? -decimal(signedUsd) : null,
        original, terms: terms && { currency: terms.currency, conversion },
        feeSource: [venue, receipt?.allocationSource, receipt?.field || event.importSource || 'journal', event.id]
          .filter(Boolean).join(' · '),
        feeBasis: exchange ? 'receipt' : 'imported' });
    }
    const fraction = entry.subMs ? decimal('0.' + entry.subMs.slice(0, 30)) : 0n;
    exposureTime += value * (BigInt(exitTime - entry.time) * UNIT - fraction);
  }
  // Apply slippage to the whole exit before reducing to the ledger scale.
  const exitValue = (slippedPrice * quantity) / BPS + usdExitValue;
  // Match the ledger's precision when comparing with a reconstructed gross.
  // Exchange settlements supply their own amounts, independent of this rule.
  const step = !position.native && position.grossExact != null && !position.settlementSource ? HISTORY_STEP : 1n;
  const gross = direction * (exitValue - entryValue) / (UNIT * step) * step;
  const exitFee = (exitValue * decimal(feeBps)) / (BPS * UNIT);
  const carry = (exposureTime * decimal(carryBpsPerHour)) / (BPS * BigInt(HOUR) * UNIT * UNIT);
  const costs = costSchedule && historicalCosts(costSchedule, { venue, symbol, market, side: position.side,
    entries: costEntries, exitTime, exitValue: convertQuote(exitValue / UNIT, observedFx(matched ? costSchedule : null, currency, exitTime)),
    gross, grossCurrency: currency });
  if (costs && costs.net == null) {
    return { ...heldExit(tr('時点別費用に不足があります。', 'Historical cost evidence is incomplete.')), gross: costs.gross == null ? null : displayValue(decimal(costs.gross)), costs };
  }
  const net = costs ? decimal(costs.net) : gross - entryFees - exitFee - carry;
  const actual = actualNetExact === undefined ? actualExitUsd(position, costSchedule, symbol) : actualNetExact;
  const difference = numeric(actual) ? net - decimal(actual) : null;
  return {
    status: 'reference',
    reason: '',
    net: displayValue(net),
    netExact: textAmount(net),
    gross: displayValue(costs ? decimal(costs.gross) : gross),
    actualNetExact: numeric(actual) ? textAmount(decimal(actual)) : null,
    entryFees: costs ? displayValue(-costs.lines.filter(l => l.kind === 'entry' && !l.inPrice && l.usd != null)
      .reduce((sum, l) => sum + decimal(l.usd), 0n)) : displayValue(entryFees),
    exitFee: costs ? -Number(costs.lines.find(l => l.kind === 'exit' && !l.inPrice)?.usd ?? 0) : displayValue(exitFee),
    carry: costs ? -displayValue(costs.lines.filter(l => !l.inPrice && ['funding','borrowing'].includes(l.kind))
      .reduce((sum, l) => sum + decimal(l.usd), 0n)) : displayValue(carry),
    ...(costs && { costs }),
    quantity: quantity ? displayValue(quantity) : null,
    exitPrice: displayValue(exitPrice),
    exitPriceExact: textAmount(exitPrice),
    exitTime,
    difference: difference == null ? null : displayValue(difference),
    differenceExact: difference == null ? null : textAmount(difference),
    assumptions: costs ? tr('時点別費用資料 · ', 'Historical cost schedule · ') + costs.source + ' · ' + costs.scope : oracle ? (position.native ? oracleNote(venue) : tr('取込約定と参照価格を使用。', 'Uses imported fills and reference prices. ')) +
      tr(` 最初の入口から${holdMinutes}分後以降の最初の確定5分足始値で一括決済。出口手数料${feeBps} bp、滑り${slippageBps} bp、保有費用${carryBpsPerHour} bp/時を仮定。出来高・流動性・清算は未反映。`,
        ` Full exit at the first closed 5-minute candle open at least ${holdMinutes} min after entry. Assumes a ${feeBps} bp exit fee, ${slippageBps} bp slippage and ${carryBpsPerHour} bp/h holding costs. Excludes volume, liquidity and liquidation.`)
      : tr(`新規・増玉の実約定と入口手数料を固定。全数量を最初の入口から${holdMinutes}分後以降の最初の5分足始値で一括決済。出口手数料${feeBps} bps、滑り${slippageBps} bps、各入口元本の保有費用${carryBpsPerHour} bps/時を仮定。流動性・清算は未反映。`, `Uses actual entry fills, additions and entry fees. Exits the full position at the first 5-minute candle open at least ${holdMinutes} min after entry. Assumes a ${feeBps} bp exit fee, ${slippageBps} bp slippage and ${carryBpsPerHour} bp/hour on each entry’s notional. Excludes liquidity and liquidation effects.`),
  };
}
