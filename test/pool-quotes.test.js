import assert from 'node:assert/strict';
import test from 'node:test';
import { archiveReceiptFields, parsePoolQuotes, poolFill, poolPair } from '../extension/pool-quotes.js';
import { textAmount, decimal } from '../extension/decimal.js';
import { jupiterMints } from '../extension/markets.js';

const at = Date.UTC(2026, 10, 8), slot = 3445;
const collateral = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';
const receipt = { event: 'fill-1', account: 'user-1', position: 'pos-1' };
const scope = { version:1, symbol:'SOL', side:'long', operation:'open', source:'Synthetic test' };
const inputs = { notional:'100', compareNotional:'200', side:'long' };
const jupQuote = n => ({ slot, side:'long', sizeUsdDelta:String(n * 1e6), positionSizeUsd:String(n * 1e6),
  averagePriceUsd:String((n + 1) * 1e6), openFeeUsd:'60000', priceImpactFeeUsd:'10000' });
const jupArchive = () => ({ ...scope, venue:'jupiter', pool:'JLP', marketMint:jupiterMints.SOL, collateral,
  snapshots:[{ at, slot, oracleUsdPerUnit:'101', availableLiquidityUsd:'200', quotes:[{...jupQuote(100),receipt},jupQuote(200)] }] });
const parse = d => parsePoolQuotes(JSON.stringify(d), d.venue, d.symbol);

const gmPool = 'BwN2FWixP5JyKjJNyD1YcRKN1XhgvFtnzrPrkfyb4DkW';
const usd = n => BigInt(n) * 10n ** 20n;
const oracleRaw = 10n ** 13n;
function gmQuote(n, side, impact) {
  const raw = usd(n), atoms = raw/oracleRaw + (side === 'long' ? 1n : -1n) * usd(impact)/oracleRaw;
  return { slot, side, beforeSizeInTokens:'0', beforeSizeUsd:'0', sizeDeltaUsd:String(raw),
    sizeDeltaInTokens:String(atoms), executionPrice:String(raw/atoms), priceImpactValue:String(usd(impact)),
    feeCollateralAtoms:'890', collateralPricePerAtom:'100000000000000' };
}
function gmArchive(side = 'long') {
  return { ...scope, venue:'gmtrade', pool:gmPool, side, collateral:'USDC', snapshots:[{ at, slot,
    indexMinPerAtom:String(oracleRaw), indexMaxPerAtom:String(oracleRaw), availableLiquidityUsd:'450',
    quotes:[{...gmQuote(100, side, -1),receipt},gmQuote(200, side, 2)] }] };
}

test('compares two Jupiter USD sizes from the identical bank, preserving the original fee disclosures', () => {
  const archive = parse(jupArchive()), pair = poolPair(archive, at, inputs);
  assert.deepEqual(pair.quotes.map(q => [q.quantity,textAmount(q.size),textAmount(q.price),textAmount(q.fee),textAmount(q.impact)]),
    [[undefined,'100','101','0.06','0.01'],[undefined,'200','201','0.06','0.01']]);
  assert.equal(poolPair(archive, at, {...inputs, compareNotional:'100.000'}).reason, 'same_size');
  assert.equal(poolPair(archive, at-1, inputs).reason, 'state');
  assert.equal(poolPair(archive, at+1, inputs).reason, 'state');
  assert.equal(poolPair(archive, at, {...inputs, side:'short'}).reason, 'state');
  assert.equal(poolPair(archive, at, {...inputs, compareNotional:'201'}).reason, 'size');
  const limited = jupArchive(); limited.snapshots[0].availableLiquidityUsd = '199.999999999999999999';
  assert.equal(poolPair(parse(limited), at, inputs).reason, 'liquidity');
});

test('GMTrade replays token atoms and execution-price rounding with positive and negative impact on both sides', () => {
  for (const side of ['long','short']) {
    const src = gmArchive(side), archive = parse(src), { quotes } = poolPair(archive,at,{...inputs,side});
    assert.equal(textAmount(quotes[0].quantity),side === 'long' ? '990000000' : '1010000000');
    assert.equal(textAmount(quotes[0].impact),'-1');
    assert.equal(textAmount(quotes[0].fee),'0.00089');
    src.snapshots[0].quotes[0].executionPrice = String(BigInt(src.snapshots[0].quotes[0].executionPrice)+1n);
    assert.throws(() => parse(src));
  }
});

test('GMTrade requires one exact collateral price per snapshot, even when the fee is zero', () => {
  const src = gmArchive(), snapshot = src.snapshots[0];
  const price = 10n ** 20n;
  snapshot.quotes[0].collateralPricePerAtom = String(price);
  snapshot.quotes[1].collateralPricePerAtom = '0' + price;
  assert.doesNotThrow(() => parse(src));
  const next = gmArchive().snapshots[0];
  next.at++;
  next.slot++;
  for (const q of next.quotes) { q.slot = next.slot; delete q.receipt; }
  src.snapshots.push(next);
  snapshot.quotes.push({...gmQuote(300,'long',0),feeCollateralAtoms:'0',collateralPricePerAtom:String(price)});
  assert.doesNotThrow(() => parse(src));
  snapshot.quotes[2].collateralPricePerAtom = String(price+1n);
  assert.throws(() => parse(src));
});

test('refuses a changed slot, duplicate time or size, wrong pool or mint, blended entry, missing state and future record', () => {
  for (const change of [d=>d.snapshots[0].quotes[0].slot++, d=>d.snapshots.push(d.snapshots[0]),
    d=>d.snapshots[0].quotes.push(d.snapshots[0].quotes[0]), d=>d.pool='another-pool', d=>d.marketMint=jupiterMints.BTC,
    d=>d.snapshots[0].quotes[0].positionSizeUsd='200000000', d=>delete d.snapshots[0].oracleUsdPerUnit,
    d=>d.snapshots[0].at=Date.now()+10000]) { const src = jupArchive(); change(src); assert.throws(()=>parse(src)); }
  const gm = gmArchive(); gm.collateral='WBTC'; assert.throws(()=>parse(gm));
});

test('matches only the explicit scoped local opening receipt and withholds old, ambiguous or file imports', () => {
  const archive = parse(jupArchive()), { quotes, snapshot } = poolPair(archive,at,inputs);
  const position = { native:true, venue:'jupiter', account:'user-1',positionId:'pos-1',symbol:'SOL', side:'long',
    marketMint:jupiterMints.SOL, collateralMint:collateral, openedAt:at + 1000,
    events:[{ type:'usdFill',id:'fill-1',time:at+1000,sizeUsd:'100',price:'102',reportedFee:'0.1' }] };
  const match = ps => poolFill(archive, snapshot, quotes[0], ps);
  assert.equal(match([position]).price,'102');
  for(const [patch, reason] of [[{account:'user-2'},'receipt_missing'], [{positionId:'another-pos'},'receipt_missing'],
    [{collateralMint:undefined},'collateral'], [{side:'short'},'receipt_missing'], [{importSource:'file'},'source']])
    assert.equal(match([{...position,...patch}]).reason,reason);
  assert.equal(match([position,position]).reason,'ambiguous');
  assert.equal(match([]).reason,'no_history');
  assert.equal(poolFill(archive,snapshot,quotes[1],[]).reason,'no_reference');
  const gm = parse(gmArchive()), pair = poolPair(gm,at,inputs), quote = pair.quotes[0];
  const p = { native:true, venue:'gmtrade', historySource:'rpc', account:'user-1', position:'pos-1',symbol:'SOL', side:'long',
    market:gmPool, openedAt:at, events:[{ id:'fill-1', time:at, market:gmPool, slot, action:'新規', beforeAtoms:'0', beforeUsd:'0',
      afterUsd:'100', executionPerAtom:textAmount(quote.price), feeOracle:{token:'short'}, fees:{order:{valueUsd:'0.00089'}} }] };
  const actual = poolFill(gm,pair.snapshot,quote,[p]); assert.equal(decimal(actual.price),quote.price);
  assert.equal(poolFill(gm,pair.snapshot,quote,[{...p,historySource:'file'}]).reason,'source');
});

test('archive comparison uses the disclosed opening fee, not borrow or a second impact adjustment', () => {
  const archive = parse(jupArchive()), { quotes:[quote], snapshot } = poolPair(archive,at,inputs);
  const p = { native:true, venue:'jupiter', account:'user-1',positionId:'pos-1',symbol:'SOL', side:'long',
    marketMint:jupiterMints.SOL, collateralMint:collateral, openedAt:at,
    events:[{type:'usdFill',id:'fill-1',time:at,sizeUsd:'100',price:'100.999999',
      reportedFee:'0.1',fee:'0.07',borrow:'0.03'}] };
  const compare = positions => archiveReceiptFields(archive,quote,poolFill(archive,snapshot,quote,positions));
  assert.deepEqual(compare([p]), {
    price:{estimated:'101',actual:'100.999999',delta:'-0.000001'},
    openingFee:{estimated:'0.06',actual:'0.07',delta:'0.01'},
    impactFee:{estimated:'0.01',actual:null,delta:null},
  });
  delete p.events[0].fee;
  assert.equal(compare([p]).openingFee.delta,null);
  assert.equal(compare([]),null);
});

test('GMTrade archive differences retain token units and a one-atom price change', () => {
  const archive = parse(gmArchive()), { quotes:[quote], snapshot } = poolPair(archive,at,inputs);
  const event = { id:'fill-1', time:at, market:gmPool, slot, action:'新規', beforeAtoms:'0', beforeUsd:'0',
    afterUsd:'100', afterAtoms:'989999999', executionPerAtom:textAmount(quote.price+10n**10n), impact:'-1.01',
    feeOracle:{token:'short'}, fees:{order:{valueUsd:'0.00088',atoms:'880'}} };
  const p = { native:true, venue:'gmtrade', historySource:'indexer', account:'user-1', position:'pos-1',
    symbol:'SOL', side:'long',market:gmPool, openedAt:at, events:[event] };
  const fields = archiveReceiptFields(archive,quote,poolFill(archive,snapshot,quote,[p]));
  assert.equal(fields.price.delta,'0.00000000000000000001');
  assert.equal(fields.impact.delta,'-0.01');
  assert.equal(fields.fee.delta,'-0.00001');
  assert.equal(fields.feeAtoms.delta,'-10');
  assert.equal(fields.quantity.delta,'-1');
});
