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
      prior && ['open', 'close', 'high', 'low', 'volume'].some((key) => prior[key] !== bar[key]);
    copies.set(availableAt, valid && !conflict ? bar : null);
  }
  return {
    keys: () => versions.keys(),
    get(time, knownBy = asOf) {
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

export function candleContext({ spot, perp, time, asOf = Date.now() }) {
  const spotIndex = priceIndex(spot, asOf);
  const spotBar = spotIndex.get(time);
  const perpBar = priceIndex(perp, asOf).get(time);
  const previous = Array.from({ length: 12 }, (_, i) => spotIndex.get(time - (i + 1) * BAR)?.volume);
  let volumeRatio = null;
  if (
    numeric(spotBar?.volume) &&
    spotBar.volume >= 0 &&
    previous.every((value) => numeric(value) && value >= 0)
  ) {
    previous.sort((a, b) => a - b);
    const median = (Number(previous[5]) + Number(previous[6])) / 2;
    if (median > 0) volumeRatio = spotBar.volume / median;
  }
  const change = (bar) => (bar ? 100 * (bar.close / bar.open - 1) : null);
  return { time, spotChangePct: change(spotBar), perpChangePct: change(perpBar), volumeRatio };
}

function tradeModel({
  side = 'long',
  notional = 1000,
  holdMinutes = 15,
  feeBps = 3.5,
  slippageBps = 2,
  carryBpsPerHour = 0,
}) {
  if (!['long', 'short'].includes(side)) throw new RangeError('方向を選択してください。');
  if (!positive(notional) || !decimal(notional)) throw new RangeError('想定元本は正の数で指定してください。');
  if (!Number.isSafeInteger(holdMinutes) || holdMinutes <= 0 || holdMinutes % 5 !== 0) {
    throw new RangeError('保有時間は5分の倍数で指定してください。');
  }
  if (![feeBps, slippageBps].every((v) => numeric(v) && v >= 0 && v < 10_000) || !numeric(carryBpsPerHour)) {
    throw new RangeError('費用設定を確認してください。');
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

function settlement(entry, exit, model) {
  const size = decimal(model.notional);
  const sign = BigInt(model.direction);
  const slip = sign * decimal(model.slippageBps);
  const proceeds = (size * decimal(exit) * (BPS - slip)) / (decimal(entry) * (BPS + slip));
  const gross = sign * (proceeds - size);
  const entryFee = -((size * decimal(model.feeBps)) / BPS);
  const exitFee = -((proceeds * decimal(model.feeBps)) / BPS);
  const carry = -((size * decimal(model.carryBpsPerHour) * BigInt(model.holdMinutes)) / (60n * BPS));
  return { gross, entryFee, exitFee, carry, net: gross + entryFee + exitFee + carry };
}

// The live form fixes SOL units even at a slipped entry. USD-sized simulations
// instead keep the quote value fixed. Reuse this basis when reviewing fees.
export function entryNotional(notional, unit, side, slippageBps) {
  if (unit !== 'SOL') return notional;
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
    return settlement(entryPrice, price, model);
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
  const meanOf = (amounts) => (amounts.length ? displayValue(sum(amounts) / BigInt(amounts.length)) : null);
  const mean = meanOf(sorted);
  const sumSquares = sorted.reduce((total, pnl) => total + (displayValue(pnl) - mean) ** 2, 0);
  return {
    notional: Number(notional),
    count: sorted.length,
    wins: wins.length,
    losses: losses.length,
    winMean: meanOf(wins),
    lossMean: meanOf(losses),
    mean,
    total: displayValue(sum(sorted)),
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

export function replay(options) {
  const { spot, perp, asOf = Date.now(), thresholdPct = 0.5 } = options;
  const model = tradeModel(options);
  const exitRule = historicalExitRule(options);
  const referencePrice = options.priceBasis === 'oracle';
  const compare = tradeModel({ ...model, notional: options.compareNotional ?? model.notional / 2 });
  if (!validTime(asOf) || !numeric(thresholdPct) || thresholdPct < 0) {
    throw new RangeError('評価時刻と変化率の条件を確認してください。');
  }
  const spotIndex = priceIndex(spot, asOf);
  const perpIndex = priceIndex(perp, asOf);
  const spotRange = bounds(spotIndex);
  const perpRange = bounds(perpIndex);
  const hold = model.holdMinutes * MINUTE;
  const firstDecision = Math.max(
    spotRange.first + 4 * BAR,
    Number.isFinite(perpRange.first) ? perpRange.first - BAR : -Infinity
  );
  const lastDecision = Math.min(
    spotRange.last + BAR,
    Number.isFinite(perpRange.last) ? perpRange.last + BAR : Infinity,
    asOf
  );
  const offset = 20 * MINUTE;
  const start = Math.ceil((firstDecision - offset) / HOUR) * HOUR + offset;
  const end = Math.floor((lastDecision - offset) / HOUR) * HOUR + offset;
  const slots = Math.max(0, (end - start) / HOUR + 1);
  const holdoutStart = slots ? start + Math.floor(slots * 0.7) * HOUR : null;
  const cases = [];
  let missingSpot = 0;
  let missingPerp = 0;
  let signals = 0;
  let pending = 0;
  const exclusions = { missingBar: 0, gap: 0, ambiguous: 0 };

  // Enumerate only hours with a candidate signal bar. Account for wholly missing hours below.
  let observed = 0;
  for (const t of spotIndex.keys()) {
    const time = t + BAR;
    if (time % HOUR !== offset || time < start || time > end) continue;
    observed++;
    const bars = Array.from({ length: 4 }, (_, i) => spotIndex.get(t - i * BAR, time));
    if (!bars.every(Boolean)) {
      missingSpot++;
      continue;
    }
    const oldClose = decimal(bars[3].close);
    const change = decimal(bars[0].close) - oldClose;
    if (BigInt(model.direction) * change * 100n * UNIT < decimal(thresholdPct) * oldClose) continue;
    const changePct = displayValue((change * 100n * UNIT) / oldClose);
    signals++;
    const entryTime = time + BAR;
    const entryBar = perpIndex.get(entryTime);
    if (entryTime + BAR > asOf || (exitRule.exitMode === 'time' && entryTime + hold + BAR > asOf)) {
      pending++;
      continue;
    }
    if (!usableReplayBar(entryBar, referencePrice)) {
      missingPerp++;
      exclusions.missingBar++;
      continue;
    }
    const entryPrice = entryBar.open;
    const exit = findExit(
      perpIndex,
      entryTime,
      entryTime + hold,
      entryPrice,
      exitRule,
      model.direction,
      asOf,
      referencePrice
    );
    if (exit.error === 'pending') {
      pending++;
      continue;
    }
    if (exit.error) {
      exclusions[exit.error]++;
      missingPerp++;
      continue;
    }
    const exitPrice = exit.price,
      exitTime = exit.time;
    const holdMinutes = (exitTime - entryTime) / MINUTE;
    const result = settlement(entryPrice, exitPrice, { ...model, holdMinutes });
    const comparison = settlement(entryPrice, exitPrice, { ...compare, holdMinutes });
    const cashflows = Object.fromEntries(
      Object.entries(result).map(([key, amount]) => [key, textAmount(amount)])
    );
    cases.push({
      time,
      entryTime,
      exitTime,
      entryPrice,
      exitPrice,
      changePct,
      exitReason: exit.reason,
      net: displayValue(result.net),
      comparisonNet: displayValue(comparison.net),
      cashflows,
      comparisonAmount: textAmount(comparison.net),
    });
  }
  missingSpot += slots - observed;
  cases.sort((a, b) => a.time - b.time);
  const current = summarize(
    cases.map((row) => decimal(row.cashflows.net)),
    model.notional
  );
  const comparison = summarize(
    cases.map((row) => decimal(row.comparisonAmount)),
    compare.notional
  );
  const training = summarize(
    cases.filter((row) => row.exitTime + BAR <= holdoutStart).map((row) => decimal(row.cashflows.net)),
    model.notional
  );
  const holdout = summarize(
    cases.filter((row) => row.time >= holdoutStart).map((row) => decimal(row.cashflows.net)),
    model.notional
  );
  const denominator = missingSpot + signals;
  const missingRate = denominator ? (denominator - cases.length) / denominator : null;
  const reasons = ['板・清算とサイズ別の執行を検証できず、表示基準も未校正のため参考試算です。'];
  if (referencePrice) reasons.push('オラクルの参照価格で全数量が約定すると仮定しています。取引高・実約定価格は未確認です。');
  if (training.count === 0 || holdout.count === 0) reasons.push('期間を分けた評価に十分な履歴がありません。');
  if (exclusions.missingBar) reasons.push('執行価格または出来高が不明な局面があります。');
  const reason = reasons.join(' ');
  return {
    current,
    comparison,
    training,
    holdout,
    cases,
    signals,
    evaluated: cases.length,
    missing: missingSpot + missingPerp,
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
      ...(referencePrice ? ['オラクル参照足の始値を仮の執行価格として使用。先物の約定出来高・サイズ別流動性は未確認。'] : []),
      'UTC毎時20分に確定済みの現物終値を15分前と比較し、25分の先物始値で入る。',
      exitRule.exitMode === 'time'
        ? model.holdMinutes + '分後の始値で決済。'
        : '入口始値を基準に利確幅 ' +
          exitRule.targetPct +
          '%・損切幅 ' +
          exitRule.stopPct +
          '%。5分足で到達を確認した次の足の始値で決済。未到達なら' +
          model.holdMinutes +
          '分で決済。両方に達した足・価格が水準を飛び越えた足・欠損は除外。',
      '片道手数料 ' +
        model.feeBps +
        ' bps・片道スリッページ ' +
        model.slippageBps +
        ' bps。両サイズとも同じ価格インパクトを仮定。',
      '資金調達・借入の純費用を元本の ' +
        model.carryBpsPerHour +
        ' bps/時と仮定。板の厚み、実際の約定可能性、清算は未反映。',
      '公表時刻の記録がない足は終了時に利用可能と仮定。後ろ30%の時刻を検証期間に使用。掲載値は固定条件による仮想損益（米ドル）。',
    ],
  };
}
