import { tr } from './i18n.js';

export const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
export const AUTHORITY = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const ALPHABET = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';

export function base58Bytes(value, limit) {
  if (typeof value !== 'string' || !value.length || value.length > limit)
    throw new Error(tr('Base58データの長さが不正です。', 'Invalid Base58 data length.'));
  let number = 0n;
  for (const char of value) {
    const digit = ALPHABET.indexOf(char);
    if (digit < 0) throw new Error(tr('Base58以外の文字が含まれています。', 'The value contains invalid Base58 characters.'));
    number = number * 58n + BigInt(digit);
  }
  const bytes = [];
  while (number) {
    bytes.push(Number(number % 256n));
    number /= 256n;
  }
  for (let i = 0; value[i] === '1'; i++) bytes.push(0);
  return Uint8Array.from(bytes.reverse());
}

export function base58(bytes) {
  let result = '',
    n = 0n;
  for (const b of bytes) n = n * 256n + BigInt(b);
  while (n) {
    result = ALPHABET[Number(n % 58n)] + result;
    n /= 58n;
  }
  for (const b of bytes) {
    if (b !== 0) break;
    result = '1' + result;
  }
  return result;
}

export function validKey(value) {
  return (
    typeof value === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) &&
    base58Bytes(value, 44).length === 32
  );
}
