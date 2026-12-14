import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { contextFromUrl, dashboardUrl } from '../extension/venue-context.js';

test('launcher transmits only the recognized venue and route market', () => {
  for (const [url, venue, symbol, side] of [
    ['https://app.bulk.trade/trade/SOL-USD?ref=abc', 'bulk', 'SOL'],
    ['https://app.pacifica.fi/trade/kBONK/', 'pacifica', 'KBONK'],
    ['https://jup.ag/perps/long/BTC', 'jupiter', undefined],
    ['https://jup.ag/perps/short/ETH', 'jupiter', undefined],
    ['https://jup.ag/perps/long/SOL-BTC', 'jupiter', 'BTC', 'long'],
    ['https://jup.ag/perps/short/USDC-ETH', 'jupiter', 'ETH', 'short'],
    ['https://jup.ag/perps/short/ETH-ETH', 'jupiter', 'ETH', 'short'],
    ['https://jup.ag/perps/long/BTC-BTC', 'jupiter', 'BTC', 'long'],
    ['https://jup.ag/perps/long/FAKE-BTC', 'jupiter', undefined],
    ['https://gmtrade.xyz/trade/ETH-USD/', 'gmtrade', 'ETH'],
    ['https://gmtrade.xyz/trade/ETH-USDT', 'gmtrade', undefined],
    ['https://trade.gmtrade.xyz/trade/ETH-USD', 'gmtrade', undefined],
    ['https://jup.ag/perps/short/SOL', 'jupiter', 'SOL', 'short'],
    ['https://jup.ag/perps/long/SOL-SOL', 'jupiter', 'SOL', 'long'],
    ['https://jup.ag/perps/short/USDC-SOL', 'jupiter', 'SOL', 'short'],
    ['https://jup.ag/perps/short/BTC-SOL', 'jupiter', undefined],
    ['https://gmtrade.xyz/?symbol=SOL', 'gmtrade', undefined],
    ['https://www.phoenix.trade/', 'phoenix', undefined],
    ['https://www.phoenix.trade/SOL/?ref=abc', 'phoenix', 'SOL'],
    ['https://www.phoenix.trade/?symbol=SOL', 'phoenix', undefined],
    ['https://www.phoenix.trade/markets/SOL', 'phoenix', undefined],
    ['https://www.phoenix.trade/BTC', 'phoenix', 'BTC'],
    ['https://app.phoenix.trade/SOL', 'phoenix', undefined],
    ['https://app.bulk.trade/positions', 'bulk', undefined],
  ]) {
    const context = contextFromUrl(url);
    assert.equal(context.venue, venue);
    assert.equal(context.symbol, symbol);
    const target = new URL(dashboardUrl('chrome-extension://abc/', context));
    assert.equal(target.pathname, '/dashboard.html');
    assert.equal(target.searchParams.get('side'), side ?? null);
    assert.deepEqual(
      [...target.searchParams.keys()],
      ['venue', ...(symbol ? ['symbol'] : []), ...(side ? ['side'] : [])]
    );
  }
});

test('unsupported pages use the standalone dashboard', () => {
  for (const url of [
    undefined,
    '',
    'chrome://extensions',
    'http://app.bulk.trade/',
    'https://app.bulk.trade:8443/',
    'https://app.bulk.trade.example.com/',
    'https://jup.ag/swap/SOL',
    'https://jup.ag/perps-earn',
    'https://www.phoenix.trade/learn/something',
  ]) {
    assert.equal(contextFromUrl(url), null);
  }
  assert.equal(dashboardUrl('chrome-extension://abc/', null), 'chrome-extension://abc/dashboard.html');
});

test('MV3 launcher host allowlist and context parser match', () => {
  const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
  assert.equal(manifest.manifest_version, 3);
  const { matches } = manifest.content_scripts[0];
  assert.deepEqual(manifest.web_accessible_resources, [{ resources:['panel.html'], matches }]);
  const ancestors = manifest.content_security_policy.extension_pages.match(/frame-ancestors ([^;]+)/)[1];
  assert.deepEqual(ancestors.split(' '), matches.map(pattern => new URL(pattern).origin));
  for (const pattern of manifest.content_scripts[0].matches) {
    const probe = pattern.replace('/*', pattern.includes('jup.ag') ? '/perps' : '/');
    assert.ok(contextFromUrl(probe), pattern);
  }
});

test('service worker binds the launcher to the top-level sender and an internal page', async () => {
  let handleMessage;
  let handleAction;
  const tabs = [];
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const base = 'chrome-extension://' + id + '/';
  globalThis.chrome = {
    runtime: {
      id,
      getURL: () => base,
      onMessage: {
        addListener(f) {
          handleMessage = f;
        },
      },
    },
    action: {
      onClicked: {
        addListener(f) {
          handleAction = f;
        },
      },
    },
    tabs: { create: async (options) => tabs.push(options.url) },
  };
  try {
    await import('../extension/background.js');
    const sender = { id, frameId: 0, tab: { id: 1 }, url: 'https://jup.ag/swap?ref=private' };
    const message = { type: 'open-analysis', path: '/perps/short/USDC-ETH', url: 'https://example.com/' };
    for (const altered of [
      { id: 'other' },
      { frameId: 2 },
      { tab: null },
      { url: 'https://fake.example/' },
    ]) {
      handleMessage(message, { ...sender, ...altered }, () => {});
    }
    assert.deepEqual(tabs, []);
    const result = await new Promise((resolve) => {
      assert.equal(handleMessage(message, sender, resolve), true);
    });
    assert.deepEqual(result, { opened: true, url: base + 'dashboard.html?venue=jupiter&symbol=ETH&side=short' });
    await handleAction({ id: 1, url:'https://app.bulk.trade/trade/SOL-USD' });
    assert.deepEqual(tabs, [], 'a failed injection on a trading page cannot open a tab');
    await handleAction({ url: 'chrome://settings' });
    assert.deepEqual(tabs, [base + 'dashboard.html']);

    const screen = { ...sender, documentId:'trading', url:'https://jup.ag/perps/short/USDC' };
    const openConnections = {type:'open-analysis', path:'/perps/short/USDC', section:'connections', screenSymbol:'1000PEPE'};
    const request = (changes = {}, source = screen) => new Promise(resolve => {
      handleMessage({...openConnections, ...changes}, source, resolve);
    });
    let probe = { documentId:'trading', result:'1000PEPE' };
    let reads = 0;
    chrome.scripting = { executeScript:async ({ target, world, args }) => {
      reads++;
      assert.equal(world, 'ISOLATED');
      assert.deepEqual(target, {tabId:1, documentIds:['trading']});
      assert.deepEqual(args, ['jupiter', openConnections.path, null]);
      return [probe];
    }};
    for (const type of ['live-guard', 'live-estimate', 'live-account-permission', 'live-save', 'live-analysis'])
      assert.deepEqual(await request({type}), {ok:false});
    assert.deepEqual(await request({type:'live-candle-replay', id:'draft'}), {ok:false});
    assert.deepEqual(await request({screenSymbol:'../other'}), {ok:false});
    assert.deepEqual(await request({}, sender), {ok:false});
    assert.equal(reads, 0);
    assert.deepEqual(await request(), {opened:true,
      url:base + 'dashboard.html?venue=jupiter&symbol=1000PEPE&side=short&view=connections'});
    probe = { documentId:'different', result:'1000PEPE' };
    assert.deepEqual(await request(), {ok:false});
    probe = { documentId:'trading', result:'PEPE' };
    assert.deepEqual(await request(), {ok:false});
    assert.deepEqual(tabs, [base + 'dashboard.html']);
  } finally {
    delete globalThis.chrome;
  }
});
