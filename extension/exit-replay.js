import { nativeCashPostings } from './native-cash-postings.js';
import { receiptTerms } from './cash-terms.js';
import { historicalCosts, matchesCostSchedule } from './historical-costs.js';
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
  costSchedule,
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
      const nativeFee = nativeFees.get(event.id);
      const exchange = position.native || event.importSource === 'exchange';
      const original = position.native ? nativeFee?.originalAmount :
        numeric(event.originalCost ?? entry.fee) ? textAmount(-decimal(event.originalCost ?? entry.fee)) : null;
      const terms = position.native ? nativeFee : receiptTerms(event, event.originalCost ?? entry.fee);
      let signedUsd = position.native ? nativeFee?.usdAmount : fee == null ? null : textAmount(-fee);
      let conversion = terms?.conversion;
      if (terms && terms.currency !== 'USD' && conversion?.kind !== 'observed') {
        const fx = matched && costSchedule.fx.get(terms.currency + ':' + entry.time);
        signedUsd = original === '0' ? '0' : fx && numeric(original)
          ? textAmount(decimal(original) * decimal(fx.usdPerUnit) / UNIT) : null;
        conversion = fx ? { kind: 'observed', time: entry.time, rate: fx.usdPerUnit, source: fx.source } : null;
      }
      costEntries.push({ time: entry.time, subMs: entry.subMs ?? event.subMs, usd: value / UNIT,
        quantity: usd ? null : qty, fixedFee: numeric(signedUsd) ? -decimal(signedUsd) : null,
        original, terms: terms && { currency: terms.currency, conversion },
        feeSource: venue + ' · ' + (nativeFee?.field || event.importSource || 'journal'),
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
    entries: costEntries, exitTime, exitValue: exitValue / UNIT, gross });
  if (costs && costs.net == null) {
    return { ...heldExit(tr('時点別費用に不足があります。', 'Historical cost evidence is incomplete.')), gross: displayValue(gross), costs };
  }
  const net = costs ? decimal(costs.net) : gross - entryFees - exitFee - carry;
  const actual = settlement.netExact ?? settlement.net;
  const difference = numeric(actual) ? net - decimal(actual) : null;
  return {
    status: 'reference',
    reason: '',
    net: displayValue(net),
    netExact: textAmount(net),
    gross: displayValue(gross),
    entryFees: costs ? -displayValue(costs.lines.filter(l => l.kind === 'entry' && l.usd != null)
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
