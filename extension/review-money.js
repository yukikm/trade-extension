import { numeric } from './decimal.js';

const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', signDisplay: 'never' });
const zero = usd.format(0);

// Keep numeric stats for calculations. Older snapshots only have these fields.
export function reviewAmounts(stats) {
  return stats.exact ? { ...stats, ...stats.exact } : stats;
}

// P&L and deltas are signed. Costs, balances and prices don't need a plus.
export function reviewUsd(raw, signed = true) {
  if (!numeric(raw)) return '—';
  const value = Number(raw);
  const sign = value < 0 ? '-' : signed && value > 0 ? '+' : '';
  // Intl can round a decimal string directly. Converting through Number first
  // can move it across a half-cent boundary or lose whole dollars.
  const amount = usd.format(raw);
  return sign + (value && amount === zero ? '<$0.01' : amount);
}

const nativeQuote = new Intl.NumberFormat('en-US', { maximumFractionDigits: 8, signDisplay: 'never' });

export function executionAmount(result, raw, signed = true) {
  if (!result?.automatic || result.quote !== 'USDC') return reviewUsd(raw, signed);
  if (!numeric(raw)) return '—';
  const value = Number(raw), amount = nativeQuote.format(raw);
  const sign = value < 0 ? '-' : signed && value > 0 ? '+' : '';
  return sign + (value && amount === '0' ? '<0.00000001' : amount) + ' USDC';
}
