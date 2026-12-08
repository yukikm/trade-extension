export const numeric = (value) =>
  (typeof value === 'number' ||
    (typeof value === 'string' &&
      value.length <= 128 &&
      /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value))) &&
  Number.isFinite(Number(value));
export const positive = (value) => numeric(value) && Number(value) > 0;
export const positivePrice = (value) => positive(value) && decimal(value) > 0n;

// Fixed-point decimal USD. Executions retain 30 decimal places through aggregation.
const PRECISION = 30n;
export const UNIT = 10n ** PRECISION;
export const BPS = 10_000n * UNIT;
export function decimal(value) {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, cents = ''] = mantissa.split('.');
  const coefficient = BigInt(whole + cents);
  const power = PRECISION + BigInt(exponent) - BigInt(cents.length);
  if (coefficient === 0n || power < -BigInt(mantissa.length)) return 0n;
  return power >= 0n ? coefficient * 10n ** power : coefficient / 10n ** -power;
}
export function textAmount(value) {
  const digits = (value < 0n ? -value : value).toString().padStart(Number(PRECISION) + 1, '0');
  const suffix = digits.slice(-Number(PRECISION)).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + digits.slice(0, -Number(PRECISION)) + (suffix ? '.' + suffix : '');
}
export const displayValue = (value) => Number(textAmount(value));
