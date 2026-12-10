export const numeric = (value) =>
  (typeof value === 'number' ||
    (typeof value === 'string' &&
      value.length <= 128 &&
      /^[-+]?(?:\d+(?:\.\d*)?|\.\d+)(?:e[-+]?\d+)?$/i.test(value))) &&
  Number.isFinite(Number(value));
export const positive = (value) => numeric(value) && Number(value) > 0;
export const positivePrice = (value) => positive(value) && decimal(value) > 0n;

// Keep the source digits of a native nanosecond timestamp before converting to milliseconds.
export function timestampDigits(key, value, context) {
  return key === 'timestamp' && typeof value === 'number' && !Number.isSafeInteger(value)
    ? context?.source ?? null : value;
}
export function millisecondsFromNanoseconds(value) {
  if (typeof value !== 'string' && !Number.isSafeInteger(value)) return NaN;
  const digits = String(value);
  return /^\d{1,20}$/.test(digits) ? Number(BigInt(digits) / 1_000_000n) : NaN;
}

// Fixed-point decimal USD. Executions retain 30 decimal places through aggregation.
export const PRECISION = 30n;
export const UNIT = 10n ** PRECISION;
export const BPS = 10_000n * UNIT;
export function decimal(value, { exact = false } = {}) {
  const [mantissa, exponent = '0'] = String(value).toLowerCase().split('e');
  const [whole, cents = ''] = mantissa.split('.');
  const coefficient = BigInt(whole + cents);
  const power = PRECISION + BigInt(exponent) - BigInt(cents.length);
  if (coefficient === 0n) return 0n;
  if (power >= 0n) return coefficient * 10n ** power;
  if (power < -BigInt(mantissa.length)) return exact ? null : 0n;
  const divisor = 10n ** -power;
  return exact && coefficient % divisor !== 0n ? null : coefficient / divisor;
}
export function textAmount(value, places = Number(PRECISION)) {
  const digits = (value < 0n ? -value : value).toString().padStart(places + 1, '0');
  const suffix = digits.slice(-places).replace(/0+$/, '');
  return (value < 0n ? '-' : '') + digits.slice(0, -places) + (suffix ? '.' + suffix : '');
}
export const displayValue = (value) => Number(textAmount(value));
