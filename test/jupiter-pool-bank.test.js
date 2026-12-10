import assert from 'node:assert/strict';
import test from 'node:test';
import { captureJupiterBank, jupiterBankFees, readJupiterBank } from '../extension/jupiter-pool-bank.js';
import { textAmount } from '../extension/decimal.js';
import { rpcFixture, slot } from './jupiter-pool-fixture.js';
import { compareBankReceipt } from '../extension/pool-quotes.js';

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

test('direct bank fee comparison preserves borrow scope and unavailable price impact on the imported receipt',async () => {
  const observation = await captureJupiterBank('SOL','short',rpcFixture());
  const state = readJupiterBank(observation,'SOL','short'), [quote] = jupiterBankFees(state,{notional:'100',compareNotional:'200'});
  const receipt = {account:'ACCOUNT',position:'POS',event:'FILL'};
  const scope = {venue:'jupiter',symbol:'SOL',side:'short',pool:'JLP',collateral:state.collateralMint};
  const p = {native:true,...scope,account:receipt.account,positionId:receipt.position,collateralMint:state.collateralMint,
    marketMint:'So11111111111111111111111111111111111111112',openedAt:state.at+1000,
    events:[{id:receipt.event,type:'usdFill',time:state.at+1000,sizeUsd:'100',price:'51',fee:'0.07',reportedFee:'0.08',borrow:'0.01'}]};
  assert.equal(compareBankReceipt(scope,state,quote,null,[p]).reason,'no_reference');
  const result = compareBankReceipt(scope,state,quote,receipt,[p]);
  assert.deepEqual(result.fields.openingFee,{estimated:'0.09',actual:'0.07',delta:'-0.02'});
  assert.deepEqual(result.fields.price,{estimated:null,actual:'51',delta:null});
  assert.deepEqual(result.fields.impactFee,{estimated:'0.01',actual:null,delta:null});
  assert.equal(compareBankReceipt(scope,state,quote,receipt,[p,p]).reason,'ambiguous');
});
