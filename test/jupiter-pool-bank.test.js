import assert from 'node:assert/strict';
import test from 'node:test';
import { captureJupiterBank, jupiterBankFees, readJupiterBank } from '../extension/jupiter-pool-bank.js';
import { textAmount } from '../extension/decimal.js';
import { jupiterMints } from '../extension/markets.js';

const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
const program = 'PERPHjGBqRHArX4DySjwM6UJHiR3sWAatqfdBS2qQJu';
const doves = 'DoVEsk76QybCEHQGzkvYPWLQu9gzNoZZZt3TPiL597e';
const now = Math.floor(Date.now()/1000) - 2, slot = 123456;
function key(address) {
  let n = 0n;
  for (const c of address) n = n * 58n + BigInt(alphabet.indexOf(c));
  return Buffer.from(n.toString(16).padStart(64,'0'),'hex');
}
function rpcFixture({ dynamic = false, wrongClock = false, wrongFeed = false, lag = 1 } = {}) {
  let calls = 0;
  return async (url, request) => {
    assert.equal(++calls,1); assert.equal(url, 'https://api.mainnet-beta.solana.com');
    const { method, params:[keys,config] } = JSON.parse(request.body);
    assert.equal(method,'getMultipleAccounts'); assert.deepEqual(config,{commitment:'finalized',encoding:'base64'});
    const pool = Buffer.alloc(144), clock = Buffer.alloc(40);
    pool.set([241,154,109,4,17,177,109,188]); pool.writeUInt32LE(3,8); pool.write('JLP',12);
    pool.writeUInt32LE(keys.length === 6 ? 2 : 1,15); pool.set(key(keys[2]),19);
    if(keys.length === 6) pool.set(key(keys[4]),51);
    clock.writeBigUInt64LE(BigInt(slot + Number(wrongClock))); clock.writeBigInt64LE(BigInt(now),32);
    const account = (buf, owner) => ({ owner, executable:false, data:[buf.toString('base64'),'base64'] });
    const records = [account(pool,program),account(clock,'Sysvar1111111111111111111111111111111111111')];
    for (let i = 2; i < keys.length; i+=2) {
      const stable = i === 4, custody = Buffer.alloc(1060), oracle = Buffer.alloc(91);
      custody.set([1,184,48,81,93,131,63,145]); custody.set(key(keys[0]),8);
      custody.set(key(stable ? 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v' : jupiterMints.SOL),40);
      custody.set(key(keys[wrongFeed ? i : i+1]),320);
      custody[104] = stable ? 6 : 9; custody[105] = Number(stable); custody[202] = 1;
      custody.writeUInt32LE(15,147); custody.writeBigUInt64LE(1_000_000_000_000n,151);
      custody.writeBigUInt64LE(stable ? 1_000_000_000n : 10_000_000_000n,222);
      custody.writeBigUInt64LE(1_000_000n,230); custody.writeBigUInt64LE(8n,296);
      custody.writeBigUInt64LE(100_000_000_000n,312);
      if (dynamic) {
        custody.writeBigInt64LE(BigInt(now-1),896); custody.writeBigInt64LE(300_000_000n,416+((now-1)%60)*8);
        custody.writeBigUInt64LE(1n,904); custody.writeFloatLE(2,912);
        custody.writeBigUInt64LE(100_000_000n,916); custody.writeBigUInt64LE(100n,924);
      }
      oracle.set([189,103,252,23,152,35,243,156]); oracle.writeBigUInt64LE(stable ? 1_000_000n : 50_000_000n,73);
      oracle.writeInt8(-6,81); oracle.writeBigInt64LE(BigInt(now-lag),82);
      records.push(account(custody,program),account(oracle,doves));
    }
    return Response.json({ jsonrpc:'2.0', id:1, result:{context:{slot},value:records} });
  };
}
test('one finalized read binds custodies, oracle and Clock for both BTC/SOL-style USD notionals',async () => {
  const capture = await captureJupiterBank('SOL','short',rpcFixture());
  const state = readJupiterBank(JSON.parse(JSON.stringify(capture)),'SOL','short');
  assert.equal(state.slot,slot); assert.equal(state.collateral,'USDC');
  assert.equal(textAmount(state.asset.price),'50'); assert.equal(textAmount(state.liquidity),'999');
  const pair = jupiterBankFees(state,{notional:'100',compareNotional:'200'});
  assert.deepEqual(pair,[{size:'100',fee:'0.09',impact:'0.01'},{size:'200',fee:'0.2',impact:'0.04'}]);
  assert.throws(()=>jupiterBankFees(state,{notional:'100',compareNotional:'100.0'}),/bank_size/);
  assert.throws(()=>jupiterBankFees(state,{notional:'0.0000001',compareNotional:'1'}),/bank_size/);
  assert.throws(()=>readJupiterBank(capture,'SOL','long'),/bank_layout/);
  assert.throws(()=>readJupiterBank(capture,'BTC','short'),/bank_layout/);
});
test('decodes fee buffer with bank time; rejects different slot, oracle and overdue publication',async () => {
  const capture = await captureJupiterBank('SOL','long',rpcFixture({dynamic:true}));
  const pair = jupiterBankFees(readJupiterBank(capture,'SOL','long'),{notional:'100',compareNotional:'200'});
  assert.deepEqual(pair,[{size:'100',fee:'0.25',impact:'0.17'},{size:'200',fee:'0.7',impact:'0.54'}]);
  await assert.rejects(captureJupiterBank('SOL','long',rpcFixture({wrongClock:true})),/bank_clock/);
  await assert.rejects(captureJupiterBank('SOL','long',rpcFixture({wrongFeed:true})),/bank_layout/);
  await assert.rejects(captureJupiterBank('SOL','long',rpcFixture({lag:16})),/bank_oracle/);
  capture.accounts.reverse();
  assert.throws(()=>readJupiterBank(capture,'SOL','long'),/bank_layout/);
});
