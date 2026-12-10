// Synthetic finalized Store TradeEvent transactions for Chromium regression tests.
const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const market = '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc';
const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo';
const authority = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const unit = 10n ** 20n;
function encode(bytes) {
  let value = BigInt('0x' + bytes.toString('hex')), result = '';
  while (value) {
    result = digits[Number(value % 58n)] + result;
    value /= 58n;
  }
  return result;
}

function tx(id, before, after, price, gross = 0n, { ownerByte = 3, positionByte = 4 } = {}) {
  const slot = 100 + id;
  const wire = Buffer.alloc(1248);
  Buffer.from('e445a52e51cb9a1dbddb7fd34ee661ee', 'hex').copy(wire);
  const data = wire.subarray(16);
  function write(offset, n, size = 16) {
    n = BigInt.asUintN(size * 8, BigInt(n));
    for (let i = 0; i < size; i++, n >>= 8n) data[offset + i] = Number(n & 255n);
  }
  data[0] = 1 | (before < after ? 4 : 0);
  write(8, id, 8);
  for (let i = 0; i < 7; i++) data.fill(i, 16 + i * 32, 48 + i * 32);
  data.fill(ownerByte, 112, 144);
  data.fill(positionByte, 144, 176);
  const pool = [...market].reduce((n, c) => 58n * n + BigInt(digits.indexOf(c)), 0n);
  Buffer.from(pool.toString(16).padStart(64, '0'), 'hex').copy(data, 80);
  write(240, Date.UTC(2026, 11, 1) / 1000 + 60 * id, 8);
  write(248, slot, 8);
  for (const [offset, trade, quantity] of [[256, before ? id - 1 : 0, before], [528, id, after]]) {
    write(offset, trade, 8);
    write(offset + 32, BigInt(quantity) * 10n ** 9n);
    write(offset + 64, BigInt(quantity) * 100n * unit);
  }
  write(944, 10n ** 14n);
  write(960, 10n ** 14n);
  write(976, BigInt(price) * 10n ** 11n);
  write(1024, gross);
  write(1056, 10000n);
  return {
    version: 0, slot,
    transaction: { signatures: [encode(Buffer.alloc(64, id))], message: { accountKeys: [program, authority] } },
    meta: { err: null, innerInstructions: [{ index: 1, instructions: [
      { programIdIndex: 0, accounts: [1], data: encode(wire) },
    ] }] },
  };
}

module.exports = { tx, encode, unit, program, authority, market };
