import { base58Bytes } from './solana-base58.js';
export { base58, base58Bytes } from './solana-base58.js';

export const PROGRAM = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
export const AUTHORITY = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';

export function validKey(value) {
  return (
    typeof value === 'string' &&
    /^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(value) &&
    base58Bytes(value, 44).length === 32
  );
}
