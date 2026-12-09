import { priceIndex } from './analysis.js';
import { BPS, UNIT, decimal, displayValue, numeric, positive, positivePrice } from './decimal.js';

const BAR = 300_000;
const HOUR = 3_600_000;
const held = (reason) => ({ status: 'held', reason, net: null, difference: null, assumptions: '' });

export function replayExit({
  position,
  perp = [],
  venue,
  symbol = 'SOL',
  holdMinutes,
  asOf = Date.now(),
  feeBps = 3.5,
  slippageBps = 2,
  carryBpsPerHour = 0,
}) {
  if (
    !position ||
    position.venue !== venue ||
    position.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '') !== symbol
  ) {
    return held('建玉に対応する取引所・銘柄の先物足がありません。');
  }
  if (
    !Number.isSafeInteger(holdMinutes) ||
    holdMinutes <= 0 ||
    holdMinutes % 5 !== 0 ||
    ![feeBps, slippageBps].every((value) => numeric(value) && value >= 0 && value < 10_000) ||
    !numeric(carryBpsPerHour)
  )
    return held('保有時間と仮定する費用を確認してください。');
  if (
    !['long', 'short'].includes(position.side) ||
    !Number.isSafeInteger(position.closedAt) ||
    position.closedAt > asOf
  ) {
    return held('評価時点までに確定した決済履歴が必要です。');
  }
  const entries = position.events.filter((e) => e.type === 'fill' && ['新規', '増玉'].includes(e.action));
  if (
    !entries.length ||
    entries.some((e) => !positivePrice(e.quantity) || !positivePrice(e.price) || !numeric(e.fee))
  ) {
    return held('全入口の数量・価格・手数料が必要です。');
  }
  const exitTime = Math.ceil((position.openedAt + holdMinutes * 60_000) / BAR) * BAR;
  if (entries.some((e) => e.time >= exitTime))
    return held('仮の決済時刻以降に増玉があります。全入口を固定できません。');
  if (exitTime + BAR > asOf) return held('仮の出口に使う5分足は評価時点で未確定です。');
  const bar = priceIndex(perp, asOf).get(exitTime);
  if (!bar) return { ...held('仮の出口に使う5分足を取得できていません。'), missingExitBarAt: exitTime };
  if (!positive(bar.volume)) return held('仮の出口に使う5分足の正の出来高を確認できません。');
  const direction = position.side === 'long' ? 1n : -1n;
  const exitPrice = (decimal(bar.open) * (BPS - direction * decimal(slippageBps))) / BPS;
  let quantity = 0n,
    entryValue = 0n,
    entryFees = 0n,
    exposureTime = 0n;
  for (const entry of entries) {
    const qty = decimal(entry.quantity);
    const value = (qty * decimal(entry.price)) / UNIT;
    quantity += qty;
    entryValue += value;
    entryFees += decimal(entry.fee);
    exposureTime += value * BigInt(exitTime - entry.time);
  }
  const exitValue = (exitPrice * quantity) / UNIT;
  const gross = direction * (exitValue - entryValue);
  const exitFee = (exitValue * decimal(feeBps)) / BPS;
  const carry = (exposureTime * decimal(carryBpsPerHour)) / (BPS * BigInt(HOUR));
  const net = gross - entryFees - exitFee - carry;
  const actual = position.netExact ?? position.net;
  return {
    status: 'reference',
    reason: '',
    net: displayValue(net),
    gross: displayValue(gross),
    entryFees: displayValue(entryFees),
    exitFee: displayValue(exitFee),
    carry: displayValue(carry),
    quantity: displayValue(quantity),
    exitPrice: displayValue(exitPrice),
    exitTime,
    difference: numeric(actual) ? displayValue(net - decimal(actual)) : null,
    assumptions: `新規・増玉の実約定と入口手数料を固定。全数量を最初の入口から${holdMinutes}分後以降の最初の5分足始値で一括決済。出口手数料${feeBps} bps、滑り${slippageBps} bps、各入口元本の保有費用${carryBpsPerHour} bps/時を仮定。流動性・清算は未反映。`,
  };
}
