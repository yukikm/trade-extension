import { test } from 'node:test';
import assert from 'node:assert/strict';
import '../extension/history-market.js';
import { contextFromUrl } from '../extension/venue-context.js';
import { isOrderAsset } from '../extension/markets.js';

const { normalize, fromUrl, isTradingPage } = globalThis.PerpAtlasHistoryMarket;

test('newly listed tickers match across history, launcher and market selection', () => {
  for (const code of ['kPePe', '1000PEPE', 'HYPE', '1000WIF', 'SPX.v2', 'PRE_MARKET', 'TICKER-NEW', 'A'.repeat(32)]) {
    for (const prefix of ['https://app.bulk.trade/trade/@-USD', 'https://app.pacifica.fi/trade/@',
      'https://www.phoenix.trade/@', 'https://jup.ag/perps/short/USDC-@', 'https://gmtrade.xyz/trade/@-USD']) {
      const url = prefix.replace('@', code) + '/?symbol=SOL#BTC';
      assert.equal(isTradingPage(url), true, url);
      assert.equal(fromUrl(url), code.toUpperCase(), url);
      assert.equal(contextFromUrl(url)?.symbol, code.toUpperCase(), url);
      assert.equal(isOrderAsset(contextFromUrl(url)?.symbol), true, url);
      assert.equal(globalThis.PerpAtlasHistoryMarket.nativeSymbol(url), code === code.toUpperCase() ? code : null);
    }
  }
});

test('bare collateral and market selectors need page evidence and never default to a price feed', () => {
  for (const url of ['https://jup.ag/perps/long/BTC','https://jup.ag/perps/short/XYZ',
    'https://www.phoenix.trade/?symbol=SOL','https://app.pacifica.fi/trade']) {
    assert.ok(isTradingPage(url));
    assert.equal(fromUrl(url), null);
  }
  assert.equal(fromUrl('https://jup.ag/perps/long/XYZ-ABC'), 'ABC');
  assert.equal(fromUrl('https://jup.ag/perps/long/SOL'), 'SOL');
});

test('non-market routes, credentials, malformed and overlong labels are ignored', () => {
  for (const value of ['a b','x/xyz','.', 'abc..usd','..','a-','a~b','a'.repeat(33),'1','null!','',null,undefined,42])
    assert.equal(normalize(value), null);
  for (const value of ['https://jup.ag/swap/BTC-SOL','https://app.pacifica.fi/trade/BTC/SOL','https://app.pacifica.fi/trade/A%2FB',
    'https://app.bulk.trade.evil.example/trade/XYZ-USD','https://user@app.bulk.trade/trade/XYZ-USD',
    'https://www.phoenix.trade/docs','https://gmtrade.xyz:8443/trade/FUTURE-USD','http://app.bulk.trade/trade/BTC-USD']) {
    assert.equal(fromUrl(value), null);
    assert.equal(isTradingPage(value), false, value);
  }
});
