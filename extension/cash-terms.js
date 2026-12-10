import { decimal, numeric, textAmount, UNIT } from './decimal.js';

const plain = value => typeof value === 'string' && value.length <= 160 && value.trim() === value && !!value;
const exact = value => numeric(value) ? decimal(value, { exact: true }) : null;
const ledgerStep = 10n ** 12n; // 18 places in the normalized position ledger.

// Optional denomination of a normalized fee or payment, in original units.
// An observed rate is usable only at the receipt time and with an identified market.
export function cashTerms(raw, time, amount) {
  if (!raw || !/^[A-Z0-9][A-Z0-9._-]{0,31}$/.test(raw.currency) || typeof raw.currency !== 'string' ||
      !Number.isInteger(raw.decimals) || raw.decimals < 0 || raw.decimals > 18 ||
      exact(amount) == null || exact(amount) % 10n ** BigInt(30 - raw.decimals)) throw Error('Invalid cash currency or decimal precision.');
  const { currency, decimals } = raw;
  let conversion = { kind: 'missing', rate: null, source: 'USD conversion unavailable' };
  const input = raw.conversion;
  if (currency === 'USD') conversion = { kind: 'reported', rate: '1', source: 'USD denomination' };
  else if (input && input.kind !== 'missing') {
    const rate = exact(input.rate);
    if (!['fixed','observed'].includes(input.kind) || !plain(input.source) || !(rate > 0n) ||
        (input.kind === 'observed' && (!plain(input.market) || input.time !== time)))
      throw Error('Invalid conversion rate, source, market or observation time.');
    conversion = { kind: input.kind, rate: textAmount(rate), source: input.source,
      ...(input.kind === 'observed' && { market: input.market, time }) };
  }
  return { currency, decimals, conversion };
}

export function convertedCost(amount, terms) {
  if (!terms || terms.currency === 'USD') return amount;
  const original = exact(amount), rate = exact(terms.conversion.rate);
  if (original === 0n) return '0';
  if (rate === null || original === null) return null;
  const product = original * rate;
  // Preserve the original when the normalized ledger cannot represent the
  // exact USD result. A rounding convention for that currency was not supplied.
  return product % (UNIT * ledgerStep) ? null : textAmount(product / UNIT);
}

export function receiptTerms(event, amount) {
  if (event.cash) return event.cash;
  const decimals = (String(amount).split('.')[1] ?? '').length;
  if (event.venue === 'pacifica' && event.importSource === 'exchange') return {
    currency: 'USDC', decimals,
    conversion: { kind: 'fixed', rate: '1', source: 'Pacifica USDC settlement · 1 USDC = 1 USD assumption' },
  };
  return { currency: 'USD', decimals, conversion: { kind: 'reported', rate: '1',
    source: event.importSource === 'exchange' && event.venue === 'bulk' ? 'BULK USD receipts' : 'Normalized USD ledger' } };
}
