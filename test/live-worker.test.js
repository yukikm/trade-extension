import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveService } from '../extension/live-worker.js';
import { demoMarket, loadMarket } from '../extension/market.js';

const barMs = 300_000;
const start = Date.UTC(2026, 11, 7, 12, 2);
const draft = { side: 'long', unit: 'SOL', value: 2, targetPct: 5, stopPct: 2, feeBps: 0, slippageBps: 0 };
const json = (data, status = 200) => Response.json(data, { status });

function replayWindow(until) {
  const source = demoMarket('bulk');
  const inRange = (bar) => bar.time >= until - 864 * barMs && bar.time < until;
  return { ...source, until, spot: source.spot.filter(inRange), perp: source.perp.filter(inRange) };
}

function sessionStorage() {
  const memory = new Map();
  const session = {
    async get(key) {
      return { [key]: structuredClone(memory.get(key)) };
    },
    async set(object) {
      for (const [key, value] of Object.entries(object)) memory.set(key, structuredClone(value));
    },
    async remove(key) {
      memory.delete(key);
    },
  };
  return { memory, session };
}

function fixture() {
  let time = start,
    serial = 0;
  const stored = [],
    urls = [];
  let ticker = { symbol: 'SOL-USD', lastPrice: '100', timestamp: time * 1_000_000 };
  const fetcher = async (url, options) => {
    urls.push(url);
    assert.equal(options.credentials, 'omit');
    const parsed = new URL(url);
    if (parsed.pathname.includes('/ticker/')) return json(ticker);
    if (parsed.hostname === 'api.geckoterminal.com') return json({}, 429);
    if (parsed.pathname.endsWith('/klines')) {
      const last = Math.floor(time / barMs) * barMs - barMs;
      return json([[last, 98, 99, 97, 99, 56]]);
    }
    throw Error('unrecognized endpoint');
  };
  const service = createLiveService({
    clock: () => time,
    fetcher,
    savePlan: async (p) => {
      stored.push(p);
    },
    uuid: () => 'est-' + ++serial,
  });
  return {
    service,
    fetcher,
    stored,
    urls,
    advance: (ms) => {
      time += ms;
    },
    ticker: (row) => {
      ticker = row;
    },
  };
}

test('ticker quotes survive spot outages; SOL size and half size follow the actual field without extra network', async () => {
  const f = fixture();
  const [a, b] = await Promise.all([f.service.refresh('bulk', 'tab-a'), f.service.refresh('bulk', 'tab-a')]);
  assert.equal(a.market.price, 100);
  assert.equal(b.market.priceKind, 'last-trade');
  assert.equal(a.market.fetchedAt, start);
  assert.equal(a.market.candleTime, null);
  assert.match(a.historyError, /429/);
  assert.equal(f.urls.length, 3);
  const first = (await f.service.estimate('bulk', 'tab-a', draft)).estimate;
  const changed = (await f.service.estimate('bulk', 'tab-a', { ...draft, value: 3 })).estimate;
  assert.equal(first.notional, 200);
  assert.equal(first.current.takeProfit, 10);
  assert.equal(first.current.mean, null);
  assert.equal(changed.current.takeProfit, 15);
  assert.equal(changed.comparison.takeProfit, 7.5);
  assert.equal(changed.current.stopLoss, -6);
  assert.equal(f.urls.length, 3);
  await assert.rejects(f.service.save('tab-b', changed.id));
  await assert.rejects(f.service.save('tab-a', first.id));
  await Promise.all([f.service.save('tab-a', changed.id), f.service.save('tab-a', changed.id)]);
  assert.equal(f.stored.length, 1);
  assert.equal(f.stored[0].inputValue, 3);
  assert.equal(f.stored[0].quote.priceKind, 'last-trade');
  f.advance(60_000);
  await assert.rejects(() => f.service.estimate('bulk', 'tab-a', draft), /価格を更新/);
});

test('invalid ticker identity falls back to a recent venue candle while strict market API still rejects missing spot', async () => {
  const f = fixture();
  f.ticker({ symbol: 'BTC-USD', lastPrice: 99999 });
  const result = await f.service.refresh('bulk', 'tab-a');
  assert.equal(result.market.price, 99);
  assert.equal(result.market.priceKind, 'candle-close');
  await assert.rejects(loadMarket('bulk', { now: start, fetcher: f.fetcher }), /429/);
  f.advance(10 * 60_000);
  await assert.rejects(() => f.service.estimate('bulk', 'scope', draft));
});

test('BULK validates the source clock and expires near-expiry tickers at the observation deadline', async () => {
  for (const timestamp of [undefined, (start - 60_000) * 1e6, (start + 1000) * 1e6]) {
    const f = fixture();
    f.ticker({ symbol: 'SOL-USD', lastPrice: 120, timestamp });
    assert.equal((await f.service.refresh('bulk', 'tab')).market.priceKind, 'candle-close');
  }
  const f = fixture();
  const observedAt = start - 59_000;
  f.ticker({ symbol: 'SOL-USD', lastPrice: 120, timestamp: String(BigInt(observedAt) * 1_000_000n) });
  const first = (await f.service.refresh('bulk', 'tab')).market;
  assert.equal(first.observedAt, observedAt);
  assert.equal(first.validUntil, start + 1000);
  f.advance(1000);
  assert.equal((await f.service.refresh('bulk', 'tab')).market.priceKind, 'candle-close');
});

test('Pacifica takes the latest timestamped SOL fill and reuses it across tabs until its source deadline', async () => {
  let now = start, reads = 0;
  const observedAt = start - 59_000;
  const service = createLiveService({
    clock: () => now,
    fetcher: async (url, options) => {
      assert.equal(url, 'https://api.pacifica.fi/api/v1/trades?symbol=SOL');
      assert.equal(options.credentials, 'omit');
      reads++;
      return json({ success: true, data: [
        { event_type: 'fulfill_taker', price: '103', created_at: observedAt - 200 },
        { event_type: 'fulfill_maker', price: '101.50', created_at: observedAt },
        { event_type: 'fulfill_taker', price: '101.5', created_at: observedAt },
      ] });
    },
    load: async () => { throw new Error('履歴取得失敗'); },
  });
  const [a, b] = await Promise.all([service.refresh('pacifica', 'a'), service.refresh('pacifica', 'b')]);
  assert.deepEqual(a.market, {
    venue: 'pacifica', price: 101.5, priceKind: 'last-trade', source: 'Pacifica 公開約定履歴・最終約定値',
    observedAt, fetchedAt: start, validUntil: start + 1000, candleTime: null,
  });
  assert.deepEqual(a.market, b.market);
  assert.equal((await service.estimate('pacifica', 'a', draft)).estimate.notional, 203);
  assert.equal(reads, 1);
  now += 1000;
  await assert.rejects(service.estimate('pacifica', 'a', draft), /価格を更新/);
  await assert.rejects(service.refresh('pacifica', 'a'), /履歴取得失敗/);
  assert.equal(reads, 2);
});

test('Pacifica falls back to a confirmed SOL candle for stale, invalid, or ambiguous last trades', async () => {
  const fill = { event_type: 'fulfill_taker', price: '111', created_at: start };
  const until = Math.floor(start / barMs) * barMs;
  for (const data of [
    [],
    [{ ...fill, created_at: start - 60_000 }],
    [{ ...fill, created_at: start + 1 }],
    [{ ...fill, created_at: undefined }],
    [{ ...fill, symbol: 'BTC' }],
    [{ ...fill, event_type: 'cancel' }],
    [{ ...fill, price: '0' }],
    [fill, { ...fill, price: '112' }],
  ]) {
    const service = createLiveService({
      clock: () => start,
      fetcher: async () => json({ success: true, data }),
      load: async () => ({
        perp: [{ time: until - barMs, close: 97 }], until, perpFetchedAt: start, perpSource: 'Pacifica',
      }),
    });
    const { market } = await service.refresh('pacifica', 'a');
    assert.equal(market.priceKind, 'candle-close');
    assert.equal(market.price, 97);
    assert.equal(market.observedAt, until);
  }
});

test('Pacifica renews at the bar boundary and retries a delayed or failed update', async () => {
  const boundary = Date.UTC(2026, 11, 7, 12, 5);
  let now = boundary - 10_000;
  let reads = 0;
  const service = createLiveService({
    clock: () => now,
    fetcher: async () => json({ success: false }, 503),
    load: async (_venue, options) => {
      reads++;
      const until = Math.floor(options.now / barMs) * barMs;
      if (reads === 3) throw new Error('temporary outage');
      const time = until - (reads === 2 ? 2 : 1) * barMs;
      return {
        perp: [{ time, close: 100 }], until, perpFetchedAt: now, perpSource: 'Pacifica',
        historyError: reads === 2 ? '現物足の取得制限' : null,
      };
    },
  });
  const refresh = () => service.refresh('pacifica', 'tab');
  assert.equal((await refresh()).market.validUntil, boundary);
  now = boundary;
  await assert.rejects(refresh(), /新しい約定価格/);
  assert.equal(reads, 2);
  now += 15_000;
  await assert.rejects(refresh(), /temporary outage/);
  now += 10_000;
  assert.equal((await refresh()).market.validUntil, boundary + barMs);
  assert.equal(reads, 4);
});

test('typed price and the venue limit field work independently of external access', async () => {
  const f = fixture();
  const a = (
    await f.service.estimate('jupiter', 'scope', {
      ...draft,
      side: 'short',
      unit: 'USD',
      value: 250,
      entryPrice: 50,
      entrySource: 'limit-field',
    })
  ).estimate;
  assert.equal(a.current.takeProfit, 12.5);
  assert.equal(a.current.stopLoss, -5);
  assert.match(a.entrySource, /指値欄/);
  assert.equal(a.evaluated, 0);
  await f.service.save('scope', a.id);
  assert.equal(f.stored[0].quote.priceKind, 'limit-field');
  assert.equal(f.urls.length, 0);
  const b = (await f.service.estimate('jupiter', 'scope', { ...draft, entryPrice: 50 })).estimate;
  assert.match(b.entrySource, /パネル/);
  f.advance(120_000);
  await assert.rejects(f.service.save('scope', b.id));
});

test('SOL input keeps its fixed base quantity when entry slippage is nonzero; bad fields invalidate the previous plan', async () => {
  const f = fixture();
  const res = (await f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, slippageBps: 100 }))
    .estimate;
  assert.ok(Math.abs(res.current.takeProfit - (105 * 0.99 - 100 * 1.01) * 2) < 1e-8);
  await assert.rejects(() =>
    f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, unit: 'margin' })
  );
  await assert.rejects(f.service.save('scope', res.id));
  for (const value of [-1, Infinity, NaN, 0, null, '2', true])
    await assert.rejects(() => f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, value }));
});

test('toolbar installs the declared scripts once in a pre-install tab; SPA save/estimate requests verify the current path', async () => {
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const tab = { id: 7, url: 'https://app.bulk.trade/trade/SOL-USD' };
  let click,
    handle,
    installed = false,
    sends = 0,
    injections = 0;
  const files = ['live-binding.js', 'live-direction.js', 'content.js'];
  globalThis.chrome = {
    runtime: {
      id,
      getManifest: () => ({ content_scripts: [{ js: files }] }),
      onMessage: {
        addListener: (fn) => {
          handle = fn;
        },
      },
    },
    action: {
      onClicked: {
        addListener: (fn) => {
          click = fn;
        },
      },
    },
    tabs: {
      get: async () => tab,
      sendMessage: async (tabId, message, frame) => {
        sends++;
        assert.equal(tabId, 7);
        assert.deepEqual(frame, { frameId: 0 });
        assert.equal(message.type, 'show-analysis-panel');
        if (!installed) throw Error('No receiving end');
      },
      create: async () => assert.fail('opening the toolbar should keep the user in the same tab'),
    },
    scripting: {
      executeScript: async (request) => {
        assert.deepEqual(request, { target: { tabId: 7, frameIds: [0] }, files });
        injections++;
        installed = true;
      },
    },
  };
  try {
    await import('../extension/background.js?test=live');
    await Promise.all([click(tab), click(tab)]);
    assert.equal(injections, 1);
    assert.equal(sends, 2);
    const sender = { id, tab: { id: 7 }, frameId: 0, documentId: 'document-1', url: tab.url };
    const send = (msg, from = sender) =>
      new Promise((resolve) => {
        const waiting = handle(msg, from, resolve);
        if (waiting !== true) resolve(null);
      });
    const msg = { type: 'live-estimate', path: '/trade/SOL-USD', draft: { ...draft, entryPrice: 101 } };
    assert.equal((await send(msg)).estimate.entryPrice, 101);
    assert.equal(await send(msg, { ...sender, frameId: 2 }), null);
    tab.url = 'https://app.bulk.trade/trade/BTC-USD';
    assert.equal((await send(msg)).ok, false);
    assert.equal((await send({ ...msg, path: '/trade/BTC-USD' })).ok, false);
  } finally {
    delete globalThis.chrome;
  }
});

test('a suspended MV3 worker can save its exact pending plan and reuse only its unexpired document quote', async () => {
  const { memory, session } = sessionStorage();
  let time = start,
    counter = 0;
  const stored = [];
  const f = fixture();
  const options = {
    clock: () => time,
    session,
    fetcher: f.fetcher,
    savePlan: async (p) => stored.push(p),
    uuid: () => String(++counter),
  };
  const original = createLiveService(options);
  const scope = '71:first-document';
  await original.refresh('bulk', scope);
  const initial = (await original.estimate('bulk', scope, draft)).estimate;
  time += 35_000;
  const resumed = createLiveService(options);
  await assert.rejects(resumed.save('71:other-document', initial.id));
  await resumed.save(scope, initial.id);
  assert.equal(stored[0].exits.takeProfit, initial.current.takeProfit);
  await createLiveService(options).save(scope, initial.id);
  assert.equal(stored.length, 1);
  const changed = (await resumed.estimate('bulk', scope, { ...draft, value: 4 })).estimate;
  assert.equal(changed.current.takeProfit, 20);
  assert.equal(f.urls.length, 3);
  time += 26_000;
  await assert.rejects(resumed.save(scope, changed.id));
  await assert.rejects(resumed.estimate('bulk', scope, draft));
  await resumed.closeTab(71);
  assert.deepEqual([...memory.keys()], ['perp-atlas/public-history/bulk']);
});

test('a resumed worker can recalculate history with new terms without fetching again', async () => {
  const { session } = sessionStorage();
  const until = Math.floor(start / barMs) * barMs;
  let now = start;
  let reads = 0;
  const options = {
    clock: () => now,
    session,
    fetcher: fixture().fetcher,
    load: async () => {
      reads++;
      return replayWindow(until);
    },
  };
  const before = createLiveService(options);
  await before.refresh('bulk', 'tab');
  const first = (await before.estimate('bulk', 'tab', draft)).estimate;
  assert.ok(first.evaluated > 0);
  const changed = { ...draft, side: 'short', value: 3, feeBps: 2 };
  const expected = (await before.estimate('bulk', 'tab', changed)).estimate;
  const after = createLiveService(options);
  const actual = (await after.estimate('bulk', 'tab', changed)).estimate;
  assert.ok(expected.evaluated > 0);
  assert.equal(actual.evaluated, expected.evaluated);
  assert.deepEqual(actual.current, expected.current);
  assert.equal(reads, 1);
  now = until + 2 * barMs;
  const expired = (await createLiveService(options).estimate('bulk', 'tab', { ...changed, entryPrice: 100 }))
    .estimate;
  assert.equal(expired.current.mean, null);
});

test('a failed or perp-only refresh in another tab preserves replay until its original deadline', async () => {
  const { session } = sessionStorage();
  const until = Math.floor(start / barMs) * barMs;
  let now = until + barMs - 1000;
  let response = 'complete';
  const options = {
    clock: () => now,
    session,
    fetcher: async () => json({}, 503),
    load: async () => {
      if (response === 'complete') return replayWindow(until);
      if (response === 'failed') throw Error('venue unavailable');
      return {
        until: until + barMs, perp: [{ time: until, close: 120 }], perpFetchedAt: now,
        perpSource: 'BULK', spot: [], historyError: 'spot unavailable',
      };
    },
  };
  const service = createLiveService(options);
  await service.refresh('bulk', 'tab-a');
  const manual = { ...draft, entryPrice: 120 };
  const estimate = async (worker, scope = 'tab-a') => (await worker.estimate('bulk', scope, manual)).estimate;
  const initial = await estimate(service);
  assert.ok(initial.evaluated > 0);

  now = until + barMs;
  response = 'failed';
  await assert.rejects(service.refresh('bulk', 'tab-b'), /venue unavailable/);
  await assert.rejects(service.estimate('bulk', 'tab-a', draft), /価格を更新/);
  assert.equal((await estimate(service)).current.mean, initial.current.mean);

  const resumed = createLiveService(options);
  response = 'perp-only';
  const partial = await resumed.refresh('bulk', 'tab-b');
  assert.equal(partial.market.price, 120);
  assert.equal(partial.historyError, 'spot unavailable');
  assert.equal((await estimate(resumed, 'tab-b')).evaluated, initial.evaluated);
  assert.equal((await estimate(createLiveService(options))).current.mean, initial.current.mean);

  now = until + 2 * barMs;
  assert.equal((await estimate(resumed)).current.mean, null);
  assert.equal((await estimate(createLiveService(options))).evaluated, 0);
});
