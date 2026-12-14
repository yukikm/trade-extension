import { convertQuote, historicalCosts, matchesCostSchedule, observedFx, quoteCurrency } from './historical-costs.js';
import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';
import { replayNotes } from './plan-labels.js';
import { hasSpotRegime, matchesSpotRegime, spotFeatures } from './spot-regime.js';
import { findExit, historicalExitRule, usableReplayBar } from './replay-exit.js';
import { numeric, positive, positivePrice, decimal, textAmount, displayValue, BPS, UNIT } from './decimal.js';
const MINUTE = 60_000;
const BAR = 5 * MINUTE;
const HOUR = 60 * MINUTE;
const validTime = (value) => Number.isSafeInteger(value) && value >= 0 && value <= 8.64e15;

export function priceIndex(candles, asOf) {
  const versions = new Map();
  for (const bar of candles ?? []) {
    if (!bar || !validTime(bar.time) || bar.time % BAR !== 0 || bar.time + BAR > asOf) continue;
    const availableAt = bar.availableAt ?? bar.time + BAR;
    if (!validTime(availableAt) || availableAt > asOf) continue;
    if (!versions.has(bar.time)) versions.set(bar.time, new Map());
    const copies = versions.get(bar.time);
    const prior = copies.get(availableAt);
    if (prior === null) continue;
    const valid =
      [bar.open, bar.high, bar.low, bar.close].every(positivePrice) &&
      Number(bar.high) >= Math.max(bar.open, bar.close) &&
      Number(bar.low) <= Math.min(bar.open, bar.close);
    const conflict =
      prior && ['open', 'openExact', 'close', 'closeExact', 'high', 'low', 'volume'].some((key) => prior[key] !== bar[key]);
    copies.set(availableAt, valid && !conflict ? bar : null);
  }
  return {
    keys: () => versions.keys(),
    get(time, knownBy = asOf) {
      // A historical lookup can be earlier than the replay horizon. Even
      // an early provider stamp must never reveal the final, still-open bar.
      if (!(time + BAR <= knownBy)) return null;
      let newest = -Infinity;
      let selected = null;
      for (const [available, bar] of versions.get(time) ?? []) {
        if (available <= knownBy && available > newest) {
          newest = available;
          selected = bar;
        }
      }
      return selected;
    },
  };
}

export function candleContext({ spot, perp, time, venue, mode, asOf = Date.now() }) {
  const spotIndex = priceIndex(spot, asOf);
  const spotBar = spotIndex.get(time);
  const perpBar = priceIndex(perp, asOf).get(time);
  const volumeRatio = spotFeatures(spotIndex, time, asOf)?.volumeRatio ?? null;
  function change(bar, reference = bar, field = 'open') {
    if (!bar || !reference) return null;
    // The chart's numeric open and close may be equal even when the source
    // supplies different decimal prices. Subtract before converting to Number.
    const open = reference[field + 'Exact'] ?? reference[field], close = bar.closeExact ?? bar.close;
    if (!positivePrice(open) || !positivePrice(close) ||
        Number(open) !== Number(reference[field]) || Number(close) !== Number(bar.close)) return null;
    return displayValue(decimal(close) - decimal(open)) / Number(open) * 100;
  }
  // Compare closes of the same confirmed interval, never the latest available
  // spot point. USDC prices require a conversion before comparison with USD.
  const sameUnit = mode === 'demo' || (venue && quoteCurrency(venue) === 'USD');
  const traded = perpBar?.volume == null || Number(perpBar.volume) > 0;
  const spotSpreadPct = sameUnit && traded && perpBar?.isFinal !== false && spotBar?.isFinal !== false
    ? change(perpBar, spotBar, 'close') : null;
  return { time, spotChangePct: change(spotBar), perpChangePct: change(perpBar), volumeRatio, spotSpreadPct };
}

function tradeModel({
  side = 'long',
  notional = 1000,
  holdMinutes = 15,
  feeBps = 3.5,
  slippageBps = 2,
  carryBpsPerHour = 0,
}) {
  if (!['long', 'short'].includes(side)) throw new RangeError(tr('方向を選択してください。', 'Choose a direction.'));
  if (!positive(notional) || !decimal(notional)) throw new RangeError(tr('想定元本は正の数で指定してください。', 'Enter a positive notional value.'));
  if (!Number.isSafeInteger(holdMinutes) || holdMinutes <= 0 || holdMinutes % 5 !== 0) {
    throw new RangeError(tr('保有時間は5分の倍数で指定してください。', 'Use a multiple of 5 minutes for the holding time.'));
  }
  if (![feeBps, slippageBps].every((v) => numeric(v) && v >= 0 && v < 10_000) || !numeric(carryBpsPerHour)) {
    throw new RangeError(tr('費用設定を確認してください。', 'Check the cost settings.'));
  }
  return {
    side,
    direction: side === 'long' ? 1 : -1,
    notional,
    holdMinutes,
    feeBps,
    slippageBps,
    carryBpsPerHour,
  };
}

function settlement(entry, exit, model, limitEntry = false) {
  const size = decimal(model.notional);
  const sign = BigInt(model.direction);
  const slip = sign * decimal(model.slippageBps);
  const proceeds = (size * decimal(exit) * (BPS - slip)) / (decimal(entry) * (limitEntry ? BPS : BPS + slip));
  const gross = sign * (proceeds - size);
  const entryFee = -((size * decimal(model.feeBps)) / BPS);
  const exitFee = -((proceeds * decimal(model.feeBps)) / BPS);
  const carry = -((size * decimal(model.carryBpsPerHour) * BigInt(model.holdMinutes)) / (60n * BPS));
  return { gross, entryFee, exitFee, carry, net: gross + entryFee + exitFee + carry };
}

// A USD order fixes its USD entry budget. Linear futures settle the native
// price difference at the exit FX, independently of changes to the principal.
function replayCosts(model, options, entryPrice, exitPrice, entryTime, exitTime, referencePrice) {
  const { venue, symbol, market, costSchedule } = options;
  const { side, direction } = model;
  const matched = matchesCostSchedule(costSchedule, venue, symbol, side, market) ? costSchedule : null;
  const currency = quoteCurrency(venue);
  const entryFx = observedFx(matched, currency, entryTime);
  const exitFx = observedFx(matched, currency, exitTime);
  const usd = decimal(model.notional);
  const sign = BigInt(direction), slip = sign * decimal(model.slippageBps);
  const enter = decimal(entryPrice) * (BPS + slip);
  const close = decimal(exitPrice) * (BPS - slip);
  let quantity = null, nativeEntry = null, nativeExit = null;
  if (entryFx) {
    const fx = decimal(entryFx.usdPerUnit);
    nativeEntry = usd * UNIT / fx;
    nativeExit = usd * UNIT * close / (fx * enter);
    if (!referencePrice) quantity = usd * UNIT * UNIT * BPS / (fx * enter);
  }
  const gross = close === enter ? 0n : nativeExit == null ? null : sign * (nativeExit - nativeEntry);
  const exitValue = convertQuote(nativeExit, exitFx);
  const missingQuoteFx = !entryFx || !exitFx;
  const detail = historicalCosts(costSchedule, { venue, symbol, side, market,
    entries: [{ time: entryTime, usd, quantity }], exitTime, exitValue, gross,
    grossCurrency: currency, missingQuoteFx });
  const asText = value => value == null ? null : textAmount(value);
  detail.inputs = { venue, symbol, side, ...(market && { market }), usd: textAmount(usd),
    entryPrice: String(entryPrice), exitPrice: String(exitPrice), entryQuote: asText(nativeEntry),
    exitQuote: asText(nativeExit), entryFx,
    quantity: asText(quantity), exitValue: asText(exitValue), missingQuoteFx };
  return detail;
}

// The live form fixes base units even at a slipped entry. USD-sized simulations
// instead keep the quote value fixed. Reuse this basis when reviewing fees.
export function entryNotional(notional, unit, side, slippageBps) {
  if (!isOrderAsset(unit) || ['USD', 'USDC', 'USDT'].includes(unit)) return notional;
  return notional * (1 + ((side === 'long' ? 1 : -1) * slippageBps) / 10_000);
}

export function scenarioSettlement(options) {
  const model = tradeModel(options);
  const { entryPrice, takeProfitPrice, stopLossPrice } = options;
  function atLevel(price, direction) {
    if (
      !positivePrice(price) ||
      !positivePrice(entryPrice) ||
      (decimal(price) - decimal(entryPrice)) * BigInt(direction) <= 0n
    )
      return null;
    return settlement(entryPrice, price, model, options.limitEntry === true);
  }
  return {
    takeProfit: atLevel(takeProfitPrice, model.direction),
    stopLoss: atLevel(stopLossPrice, -model.direction),
  };
}

export function scenario(options) {
  const { takeProfit, stopLoss } = scenarioSettlement(options);
  return {
    takeProfit: takeProfit ? displayValue(takeProfit.net) : null,
    stopLoss: stopLoss ? displayValue(stopLoss.net) : null,
  };
}

function summarize(values, notional) {
  const sorted = [...values].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  const losses = sorted.filter((v) => v < 0n);
  const wins = sorted.filter((v) => v > 0n);
  const sum = (amounts) => amounts.reduce((total, amount) => total + amount, 0n);
  const meanOf = (amounts) => amounts.length ? displayValue(sum(amounts) / BigInt(amounts.length)) : null;
  const total = sum(sorted);
  const mean = sorted.length ? displayValue(total / BigInt(sorted.length)) : null;
  const sumSquares = sorted.reduce((total, pnl) => total + (displayValue(pnl) - mean) ** 2, 0);
  return {
    notional: Number(notional),
    count: sorted.length,
    wins: wins.length,
    losses: losses.length,
    winMean: meanOf(wins),
    lossMean: meanOf(losses),
    mean,
    totalExact: textAmount(total),
    total: displayValue(total),
    worstDecileMean: meanOf(sorted.slice(0, Math.ceil(sorted.length / 10))),
    standardDeviation: sorted.length > 1 ? Math.sqrt(sumSquares / (sorted.length - 1)) : null,
  };
}

function bounds(index) {
  let first = Infinity;
  let last = -Infinity;
  for (const time of index.keys()) {
    first = Math.min(first, time);
    last = Math.max(last, time);
  }
  return { first, last };
}

// A missing signal is different from a known non-match. In both modes the
// signal uses only revisions available when that historical decision was made.
export function signalAt(index, time, reference, direction, thresholdPct) {
  const t = time - BAR;
  if (reference) {
    const features = spotFeatures(index, t, time);
    if (!hasSpotRegime(features)) return null;
    if (!matchesSpotRegime(reference, features)) return { match: false };
    const bar = index.get(t, time);
    const open = decimal(bar.open);
    return {
      match: true,
      changePct: displayValue(((decimal(bar.close) - open) * 100n * UNIT) / open),
      volumeRatio: features.volumeRatio,
    };
  }
  const bars = Array.from({ length: 4 }, (_, i) => index.get(t - i * BAR, time));
  if (!bars.every(Boolean)) return null;
  const oldClose = decimal(bars[3].close);
  const change = decimal(bars[0].close) - oldClose;
  return {
    match: BigInt(direction) * change * 100n * UNIT >= decimal(thresholdPct) * oldClose,
    changePct: displayValue((change * 100n * UNIT) / oldClose),
  };
}

export function replay(options) {
  const { spot, perp, asOf = Date.now(), thresholdPct = 0.5, signalMode = 'threshold' } = options;
  if (!['threshold', 'similar'].includes(signalMode)) throw new RangeError(tr('局面の選び方を確認してください。', 'Check the entry signal.'));
  const similar = signalMode === 'similar';
  const model = tradeModel(options);
  const exitRule = historicalExitRule(options);
  const referencePrice = options.priceBasis === 'oracle';
  const compare = tradeModel({ ...model, notional: options.compareNotional ?? model.notional / 2 });
  if (!validTime(asOf) || (!similar && (!numeric(thresholdPct) || thresholdPct < 0))) {
    throw new RangeError(tr('評価時刻と変化率の条件を確認してください。', 'Check the evaluation time and price change threshold.'));
  }
  const spotIndex = priceIndex(spot, asOf);
  const perpIndex = priceIndex(perp, asOf);
  // Freeze executions at each candle's close in both modes. Later corrections
  // must not move a trigger or leak from the holdout into the training sample.
  const executions = { get: (time) => perpIndex.get(time, time + BAR) };
  // An order receipt can span several candles. Preserve confirmed zero trade
  // volume at the same cutoff used by the replay for each interval.
  const zeroTradeBars = new Set();
  if (options.priceBasis == null || options.priceBasis === 'trade') {
    for (const time of perpIndex.keys()) {
      const volume = executions.get(time)?.volume;
      if (volume === 0 || (typeof volume === 'string' && /^0+(?:\.0+)?$/.test(volume))) zeroTradeBars.add(time);
    }
  }
  const latest = similar ? spotFeatures(spotIndex, Math.floor(asOf / BAR) * BAR - BAR, asOf) : null;
  const fixed = similar && options.frozenReference;
  if (fixed && (!hasSpotRegime(fixed) || !validTime(fixed.time) || fixed.time + BAR > asOf))
    throw new RangeError('Invalid frozen reference');
  const reference = fixed || (hasSpotRegime(latest) ? latest : null);
  const signalDirection = options.signalSide === 'long' ? 1 : options.signalSide === 'short' ? -1 : model.direction;
  const spotRange = bounds(spotIndex);
  const hold = model.holdMinutes * MINUTE;
  // Both strategies pick candidates from spot observations alone. Missing
  // future execution bars affect settlement, never the decision or its split.
  const firstDecision = spotRange.first + (similar ? 13 : 4) * BAR;
  // The latest closed spot candle is the reference, never a historical
  // candidate. Do not fall back to the threshold rule if that candle is missing.
  const lastDecision = similar
    ? (fixed ? Math.floor(asOf / BAR)*BAR - BAR : reference?.time ?? -Infinity)
    : Math.min(spotRange.last + BAR, asOf);
  const offset = similar ? 0 : 20 * MINUTE;
  const interval = similar ? BAR : HOUR;
  const start = Math.ceil((firstDecision - offset) / interval) * interval + offset;
  const end = Math.floor((lastDecision - offset) / interval) * interval + offset;
  const slots = Math.max(0, (end - start) / interval + 1);
  const holdoutStart = slots ? start + Math.floor(slots * 7 / 10) * interval : null;
  const cases = [], receiptCases = [], orderSignals = [], decisions = [], costEvidence = [];
  let missingSpot = 0;
  let missingPerp = 0;
  let signals = 0;
  let pending = 0;
  const exclusions = { missingBar: 0, gap: 0, ambiguous: 0 };

  // Count wholly missing decision bars below, without iterating over large gaps.
  let observed = 0;
  for (const t of spotIndex.keys()) {
    const time = t + BAR;
    if (time % interval !== offset || time < start || time > end) continue;
    observed++;
    const decision = { time, outcome:'missingSpot' };
    decisions.push(decision);
    const signal = signalAt(spotIndex, time, reference, signalDirection, thresholdPct);
    if (!signal) {
      missingSpot++;
      continue;
    }
    if (!signal.match) { decision.outcome = 'noSignal'; continue; }
    signals++;
    const entryTime = time + BAR;
    // The spot signal exists even if later candles cannot price the trade.
    const window = {time, entryTime, exitTime:entryTime + hold, unresolvedExit:exitRule.exitMode !== 'time'};
    orderSignals.push(window);
    const entryBar = executions.get(entryTime);
    if (entryTime + BAR > asOf || (exitRule.exitMode === 'time' && entryTime + hold + BAR > asOf)) {
      decision.outcome = 'pending';
      pending++;
      continue;
    }
    // A time exit is known at the signal. The user's terminal order records can
    // establish the actual outcome even if the candle has no executed volume.
    if (exitRule.exitMode === 'time' && entryBar) receiptCases.push({
      time, entryTime, exitTime: entryTime + hold, entryPrice: entryBar.open,
      ...(entryBar.openExact != null && { entryPriceExact: entryBar.openExact }),
    });
    if (!usableReplayBar(entryBar, referencePrice)) {
      decision.outcome = 'missingBar';
      missingPerp++;
      exclusions.missingBar++;
      continue;
    }
    const entryPrice = entryBar.open;
    const exit = findExit(
      executions,
      entryTime,
      entryTime + hold,
      entryPrice,
      exitRule,
      model.direction,
      asOf,
      referencePrice
    );
    if (exit.error === 'pending') {
      decision.outcome = 'pending';
      pending++;
      continue;
    }
    if (exit.error) {
      decision.outcome = exit.error;
      exclusions[exit.error]++;
      missingPerp++;
      continue;
    }
    const exitPrice = exit.price,
      exitTime = exit.time;
    window.exitTime = exitTime;
    window.unresolvedExit = false;
    if (exitRule.exitMode !== 'time') receiptCases.push({ time, entryTime, exitTime, entryPrice,
      ...(entryBar.openExact != null && { entryPriceExact: entryBar.openExact }) });
    const holdMinutes = (exitTime - entryTime) / MINUTE;
    const result = settlement(entryPrice, exitPrice, { ...model, holdMinutes });
    const comparison = settlement(entryPrice, exitPrice, { ...compare, holdMinutes });
    if (options.costSchedule) {
      const exitBar = executions.get(exitTime);
      const entering = entryBar.openExact ?? entryPrice, closing = exitBar.openExact ?? exitPrice;
      if (!positivePrice(entering) || !positivePrice(closing) ||
          Number(entering) !== Number(entryPrice) || Number(closing) !== Number(exitPrice)) {
        decision.outcome = 'missingBar';
        exclusions.missingBar++;
        missingPerp++;
        continue;
      }
      const pair = [model, compare].map(size => replayCosts(size, options, entering, closing,
        entryTime, exitTime, referencePrice));
      const [current, compared] = pair.map(({ lines, ...summary }) => summary);
      costEvidence.push({ time, entryTime, exitTime, current, comparison: compared });
      if (pair.some(x => x.net == null)) { decision.outcome = 'cost'; exclusions.cost = (exclusions.cost || 0) + 1; continue; }
      pair.forEach((details, i) => {
        const cash = i ? comparison : result;
        const sum = kinds => details.lines.filter(l => !l.inPrice && kinds.includes(l.kind))
          .reduce((v, l) => v + decimal(l.usd), 0n);
        Object.assign(cash, { gross: decimal(details.gross), entryFee: sum(['entry']), exitFee: sum(['exit']),
          carry: sum(['funding','borrowing']), net: decimal(details.net) });
      });
    }
    const cashflows = Object.fromEntries(
      Object.entries(result).map(([key, amount]) => [key, textAmount(amount)])
    );
    decision.outcome = 'evaluated';
    cases.push({
      time,
      entryTime,
      exitTime,
      entryPrice,
      exitPrice,
      changePct: signal.changePct,
      ...(similar ? { volumeRatio: signal.volumeRatio } : {}),
      exitReason: exit.reason,
      net: displayValue(result.net),
      comparisonNet: displayValue(comparison.net),
      cashflows,
      comparisonAmount: textAmount(comparison.net),
    });
  }
  missingSpot += slots - observed;
  cases.sort((a, b) => a.time - b.time);
  orderSignals.sort((a, b) => a.time - b.time);
  function summarizeBoth(rows) {
    return [
      summarize(rows.map((row) => decimal(row.cashflows.net)), model.notional),
      summarize(rows.map((row) => decimal(row.comparisonAmount)), compare.notional),
    ];
  }
  const [current, comparison] = summarizeBoth(cases);
  const [training, trainingComparison] = summarizeBoth(cases.filter((row) => row.exitTime + BAR <= holdoutStart));
  const [holdout, holdoutComparison] = summarizeBoth(cases.filter((row) => row.time >= holdoutStart));
  const denominator = missingSpot + signals;
  const missingRate = denominator ? (denominator - cases.length) / denominator : null;
  const reasons = [tr(...replayNotes.estimate)];
  if (similar && !reference) {
    reasons.unshift(tr(...replayNotes.reference));
  } else if (similar && slots === missingSpot) {
    reasons.unshift(tr(...replayNotes.history));
  } else if (similar && !signals) {
    reasons.unshift(tr(...replayNotes.unmatched));
  } else if (similar && !cases.length) {
    reasons.unshift(tr(...replayNotes.pending));
  }
  if (referencePrice) reasons.push(tr(...replayNotes.oracle));
  if (training.count === 0 || holdout.count === 0) reasons.push(tr(...replayNotes.split));
  if (exclusions.cost) reasons.push(tr('時点別費用が不足する局面 ', 'Setups with incomplete historical costs · ') + exclusions.cost);
  if (exclusions.missingBar) reasons.push(tr(...replayNotes.price));
  const reason = reasons.join(' ');
  return {
    current,
    comparison,
    training,
    trainingComparison,
    holdout,
    holdoutComparison,
    signalMode,
    reference,
    orderSignals,
    // Times absent between the endpoints are missing spot observations.
    decisions: decisions.sort((a,b) => a.time-b.time),
    cases,
    zeroTradeBars,
    receiptCases: receiptCases.sort((a, b) => a.time - b.time),
    ...(options.costSchedule && { costEvidence }),
    signals,
    evaluated: cases.length,
    missing: missingSpot + missingPerp + (exclusions.cost || 0),
    missingSpot,
    missingPerp,
    missingRate,
    pending,
    slots,
    exclusions,
    exitRule,
    period: { start: slots ? start : null, end: slots ? end : null, holdoutStart },
    status: 'held',
    reason,
    assumptions: [
      ...(referencePrice ? [tr('オラクル参照足の始値を仮の執行価格として使用。先物の約定出来高・サイズ別流動性は未確認。', 'Uses the opening oracle price as a simulated fill. Perp volume and liquidity by order size are unverified.')] : []),
      ...(similar ? [
        tr('現物5分足の騰落方向と出来高区分（直前12本の中央値以上・未満）を基準足と比較。5分ごとに判定し、判定の5分後に先物始値で入る。', 'Every 5 minutes, compare the spot candle’s direction and volume with the reference. Volume is grouped above or at the median of the prior 12 candles, or below it. Enter at the perp open 5 minutes later.'),
        tr('保有期間が重なる局面も別々に試算。連続して売買した成績ではありません。', 'Overlapping positions count separately. These results do not represent sequential trades.'),
      ] : [tr('UTC毎時20分に確定済みの現物終値を15分前と比較し、25分の先物始値で入る。', 'At 20 minutes past each UTC hour, compare the latest closed spot price with its value 15 minutes earlier. Enter at the perp open 5 minutes later.')]),
      tr('先物は各足の終了までに公表された値を使用。', 'Perp prices must be available by candle close.'),
      ...([spot, perp].some(rows => rows?.some(bar => bar && bar.time + BAR <= asOf &&
        (bar.availableAt == null || bar.availabilityBasis === 'assumed')))
        ? [tr('参考試算 · 配信時刻が不明な足は終了時に利用できたと仮定。実際の配信時刻は証明対象外です。',
          'Reference estimate · Bars without publication times are assumed available at close. Actual delivery is outside the proof.')] : []),
      exitRule.exitMode === 'time'
        ? tr(model.holdMinutes + '分後の始値で決済。', 'Exit at the candle open after ' + model.holdMinutes + ' minutes.')
        : tr('入口始値を基準に利確幅 ', 'Take profit at ') +
          exitRule.targetPct +
          tr('%・損切幅 ', '% and stop at ') +
          exitRule.stopPct +
          tr('%。5分足で到達を確認した次の足の始値で決済。未到達なら', '% from the entry open. Exit at the next candle’s open after a 5-minute candle confirms a hit. Otherwise exit after ') +
          model.holdMinutes +
          tr('分で決済。両方に達した足・価格が水準を飛び越えた足・欠損は除外。', ' minutes. Excludes missing candles, gaps across a level and candles that hit both levels.'),
      options.costSchedule ? tr('時点別費用資料 · ', 'Historical cost schedule · ') + options.costSchedule.source :
      tr('片道手数料 ', 'Fee per side ') +
        model.feeBps +
        tr(' bps・片道スリッページ ', ' bps · Slippage per side ') +
        model.slippageBps +
        tr(' bps。両サイズとも同じ価格インパクトを仮定。', ' bps. Assumes the same price impact for both sizes.'),
      options.costSchedule ? tr('適用条件 · ', 'Applied terms · ') + options.costSchedule.scope +
        tr(' ／ 手入力の滑り ', ' / Manual slippage ') + model.slippageBps + ' bp' :
      tr('資金調達・借入の純費用を元本の ', 'Net funding and borrowing cost on notional is ') +
        model.carryBpsPerHour +
        tr(' bps/時と仮定。板の厚み、実際の約定可能性、清算は未反映。', ' bps/hour. Excludes market depth, fill certainty and liquidation.'),
      tr('公表時刻の記録がない足は終了時に利用可能と仮定。後ろ30%の時刻を検証期間に使用。掲載値は固定条件による仮想損益（米ドル）。', 'Assumes candles without publication times were available at close. The last 30% of the timeline is reserved for validation. Results are simulated in USD under fixed assumptions.'),
    ],
  };
}
