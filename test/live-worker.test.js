import test from 'node:test';
import assert from 'node:assert/strict';
import { createLiveService } from '../extension/live-worker.js';
import { demoMarket, loadMarket } from '../extension/market.js';
import { reproducePlan } from '../extension/plan-evidence.js';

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
  assert.equal(first.validUntil, a.market.validUntil);
  assert.equal(first.current.takeProfit, 10);
  assert.equal(first.current.mean, null);
  for (const size of [first.current, first.comparison]) {
    assert.equal(size.wins, null);
    assert.equal(size.losses, null);
  }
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
    venue: 'pacifica', symbol: 'SOL', price: 101.5, priceKind: 'last-trade', source: 'Pacifica 公開約定履歴・最終約定値',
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

const phoenixFill = { marketSymbol: 'SOL', timestamp: new Date(start - 1000).toISOString(), price: '110.50' };
const phoenixBar = {
  time: Math.floor(start / barMs) * barMs - barMs,
  open: 100, high: 108, low: 99, close: 106, markClose: 102, isFinal: true,
};

function phoenixFixture(fills, bars = [phoenixBar]) {
  let now = start;
  const calls = [], plans = [];
  const service = createLiveService({
    clock: () => now,
    savePlan: async (plan) => plans.push(plan),
    fetcher: async (url, options) => {
      const { origin, pathname, searchParams } = new URL(url);
      calls.push(pathname);
      assert.equal(options.credentials, 'omit');
      if (origin === 'https://api.geckoterminal.com') return json({}, 429);
      assert.equal(origin, 'https://perp-api.phoenix.trade');
      if (pathname === '/v1/trades/SOL/fills') return json(fills);
      assert.equal(pathname, '/v1/candles_v2/SOL');
      assert.equal(searchParams.get('includePartial'), 'false');
      return json({
        symbol: 'SOL', timeframe: searchParams.get('timeframe'), from: Number(searchParams.get('from')),
        to: Number(searchParams.get('to')), bars,
      });
    },
  });
  return { service, calls, plans, advance: (ms) => { now += ms; } };
}

test('Phoenix sizes and saves from a fresh SOL fill, deduplicates tab reads and expires at source time', async () => {
  const f = phoenixFixture({
    data: [phoenixFill, { ...phoenixFill, price: '110.5' }, { ...phoenixFill, timestamp: new Date(start - 2000).toISOString() }],
    hasMore: true,
  });
  const [first, second] = await Promise.all([f.service.refresh('phoenix', 'a'), f.service.refresh('phoenix', 'b')]);
  assert.deepEqual(first.market, {
    venue: 'phoenix', symbol: 'SOL', price: 110.5, observedAt: start - 1000, fetchedAt: start, validUntil: start + 59_000,
    priceKind: 'last-trade', source: 'Phoenix Perp 公開約定履歴・最終約定値', candleTime: null,
  });
  assert.deepEqual(second.market, first.market);
  assert.match(first.historyError, /429/);
  const { estimate } = await f.service.estimate('phoenix', 'a', draft);
  assert.equal(estimate.notional, 221);
  assert.equal(estimate.compareNotional, 110.5);
  assert.match(estimate.usdAssumption, /1 USDC＝1 USD/);
  await f.service.save('a', estimate.id);
  assert.deepEqual(f.plans[0].quote, first.market);
  assert.equal(f.plans[0].usdAssumption, estimate.usdAssumption);
  assert.ok(f.plans[0].assumptions.includes(estimate.usdAssumption));
  assert.equal(f.calls.length, 3);
  await assert.rejects(f.service.estimate('phoenix', 'a', { ...draft, unit: 'USD' }), /SOL単位/);
  await assert.rejects(f.service.estimate('phoenix', 'a', { ...draft, unit: 'USDC' }), /単位/);
  f.advance(59_000);
  await assert.rejects(f.service.estimate('phoenix', 'a', draft), /価格を更新/);
  assert.equal((await f.service.refresh('phoenix', 'a')).market.price, phoenixBar.close);
});

test('Phoenix falls back to the finalized venue trade candle for stale, invalid, or ambiguous fills', async () => {
  for (const fills of [
    { data: [], hasMore: false },
    { data: [phoenixFill] },
    { data: [phoenixFill], hasMore: true },
    ...[
      [{ ...phoenixFill, timestamp: new Date(start - 60_000).toISOString() }],
      [{ ...phoenixFill, timestamp: new Date(start + 1).toISOString() }],
      [{ ...phoenixFill, marketSymbol: 'BTC' }],
      [{ ...phoenixFill, timestamp: '2026-12-07 12:01:59' }],
      [{ ...phoenixFill, price: '0' }],
      [phoenixFill, { ...phoenixFill, price: '112' }],
      [phoenixFill, { ...phoenixFill, timestamp: new Date(start).toISOString() }],
    ].map((data) => ({ data, hasMore: false })),
  ]) {
    const f = phoenixFixture(fills);
    const { market } = await f.service.refresh('phoenix', 'a');
    assert.equal(market.priceKind, 'candle-close');
    assert.match(market.source, /Phoenix Perp.*5分足終値/);
    assert.equal(market.price, phoenixBar.close);
    assert.equal(market.observedAt, phoenixBar.time + barMs);
    assert.equal(market.validUntil, phoenixBar.time + 2 * barMs);
  }
});

test('Phoenix rejects rolled-over fill dates and hours but accepts leap days and explicit UTC offsets', async () => {
  for (const [timestamp, utc, expected] of [
    ['2027-02-30T05:15:00Z', '2027-03-02T05:15:00Z', 'candle-close'],
    ['2027-02-29T14:15:00+09:00', '2027-03-01T05:15:00Z', 'candle-close'],
    ['2026-12-06T24:00:00Z', '2026-12-07T00:00:00Z', 'candle-close'],
    ['2028-02-29T14:15:00.125+09:00', '2028-02-29T05:15:00.125Z', 'last-trade'],
  ]) {
    const observedAt = Date.parse(utc);
    const now = observedAt + 1000;
    const time = Math.floor(now / barMs) * barMs - barMs;
    const f = phoenixFixture({ data: [{ ...phoenixFill, timestamp }], hasMore: false }, [{ ...phoenixBar, time }]);
    f.advance(now - start);
    const { market } = await f.service.refresh('phoenix', 'a');
    assert.equal(market.priceKind, expected, timestamp);
    assert.equal(market.observedAt, expected === 'last-trade' ? observedAt : time + barMs);
  }
});

test('Phoenix distinguishes fills within a millisecond and groups identical instants across offsets', async () => {
  const older = { ...phoenixFill, timestamp: '2026-12-07T12:01:59.123100Z', price: '92' };
  const latest = { ...phoenixFill, timestamp: '2026-12-07T21:01:59.1239+09:00' };
  const sameInstant = { ...latest, timestamp: '2026-12-07T12:01:59.123900Z' };
  const quote = async (data) => (await phoenixFixture({ data, hasMore: true }).service.refresh('phoenix', 'tab')).market;
  const market = await quote([latest, sameInstant, older]);
  assert.equal(market.priceKind, 'last-trade');
  assert.equal(market.price, 110.5);
  assert.equal(market.observedAt, Date.parse(latest.timestamp));
  assert.equal((await quote([latest, { ...sameInstant, price: '92' }, older])).priceKind, 'candle-close');
  assert.equal((await quote([older, latest])).priceKind, 'candle-close');
});

test('Phoenix cannot renew a market quote from a finalized candle with no trades', async () => {
  for (const activity of [{ volume: 0 }, { tradeCount: 0 }, { tradeCount: 0, volume: 12 }]) {
    const f = phoenixFixture({ data: [], hasMore: false }, [{ ...phoenixBar, ...activity }]);
    await assert.rejects(f.service.refresh('phoenix', 'tab'), /指値欄/);
    await assert.rejects(f.service.estimate('phoenix', 'tab', draft), /価格を更新/);
  }
});

test('Phoenix holds market estimates for partial, external or old candles and accepts an explicit limit price', async () => {
  const f = phoenixFixture({ data: [], hasMore: false }, [
    { ...phoenixBar, isFinal: false }, { ...phoenixBar, externalSource: 'other' },
    { ...phoenixBar, externalSource: false }, { ...phoenixBar, time: phoenixBar.time - barMs },
  ]);
  await assert.rejects(f.service.refresh('phoenix', 'a'), /指値欄/);
  await assert.rejects(f.service.estimate('phoenix', 'a', draft), /価格を更新/);
  const { estimate } = await f.service.estimate('phoenix', 'a', { ...draft, entryPrice: 80, entrySource: 'limit-field' });
  assert.equal(estimate.notional, 160);
  assert.equal(estimate.entrySource, '注文画面の指値欄');
  assert.equal(estimate.current.mean, null);
});

test('typed price and the venue limit field work independently of external access', async () => {
  const f = fixture();
  const a = (
    await f.service.estimate('gmtrade', 'scope', {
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
  assert.equal(a.validUntil, start + 120_000);
  assert.equal(a.evaluated, 0);
  await f.service.save('scope', a.id);
  assert.equal(f.stored[0].quote.priceKind, 'limit-field');
  assert.equal(f.urls.length, 0);
  const b = (await f.service.estimate('gmtrade', 'scope', { ...draft, entryPrice: 50 })).estimate;
  assert.match(b.entrySource, /パネル/);
  f.advance(120_000);
  await assert.rejects(f.service.save('scope', b.id));
});

test('SOL input keeps its fixed base quantity when entry slippage is nonzero; bad fields invalidate the previous plan', async () => {
  const f = fixture();
  const res = (await f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, slippageBps: 100 }))
    .estimate;
  assert.ok(Math.abs(res.current.takeProfit - (105 * 0.99 - 100 * 1.01) * 2) < 1e-8);
  assert.equal(res.current.takeProfit, 5.9);
  await assert.rejects(() =>
    f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, unit: 'margin' })
  );
  await assert.rejects(f.service.save('scope', res.id));
  for (const value of [-1, Infinity, NaN, 0, null, '2', true])
    await assert.rejects(() => f.service.estimate('bulk', 'scope', { ...draft, entryPrice: 100, value }));
});

test('typed base and USD sizes simulate either side on every venue without a quote or a linked ticket', async () => {
  const f = fixture();
  for (const venue of ['bulk', 'pacifica', 'phoenix', 'gmtrade', 'jupiter']) {
    for (const unit of ['SOL', 'USD']) {
      const value = unit === 'USD' ? 200 : 2;
      const side = unit === 'USD' ? 'short' : 'long';
      const { estimate } = await f.service.estimate(venue, venue, {
        ...draft, side, unit, value, manualSize: true, entryPrice: 100, entrySource: 'manual',
      });
      assert.equal(estimate.takeProfitPrice, side === 'long' ? 105 : 95);
      assert.equal(estimate.stopLossPrice, side === 'long' ? 98 : 102);
      assert.deepEqual([estimate.notional, estimate.compareNotional], [200, 100]);
      assert.deepEqual([estimate.current.takeProfit, estimate.current.stopLoss], [10, -4]);
      assert.deepEqual([estimate.comparison.takeProfit, estimate.comparison.stopLoss], [5, -2]);
      assert.equal(Object.hasOwn(estimate,'tenTrades'), false);
      assert.equal(estimate.positionComparison, undefined);
      assert.equal(estimate.assessment, null);
      assert.ok(!estimate.canWatchSubmission);
      await f.service.save(venue, estimate.id);
      const plan = f.stored.at(-1);
      assert.equal(plan.manualSize, true);
      assert.equal(plan.inputUnit, unit);
      assert.equal(plan.inputValue, value);
      assert.deepEqual(plan.exits, { takeProfit: 10, stopLoss: -4 });
      assert.equal(Object.hasOwn(plan, 'tenTrades'), false);
      assert.equal(plan.orderIntent, undefined);
      assert.equal(plan.account, undefined);
      assert.doesNotMatch(plan.assumptions.join(' '), /注文ボタン|order button/);
    }
  }
  assert.deepEqual(f.urls, []);
});

test('single-plan take profit can be negative after fees and holding costs', async () => {
  const { service } = fixture();
  const calculate = async overrides => (await service.estimate('bulk', 'tab', {
    ...draft, manualSize: true, entryPrice: 100, unit: 'USD', value: 10, targetPct: 3, stopPct: 2,
    ...overrides,
  })).estimate;
  const even = await calculate({});
  assert.equal(even.current.takeProfit, 0.3);
  assert.equal(even.current.stopLoss, -0.2);
  // A $0.10 price gain costs $0.0500 on entry and $0.0505 on exit.
  const costly = await calculate({ targetPct: 1, feeBps: 50 });
  assert.equal(costly.current.takeProfit, -0.0005);
  const withCarry = await calculate({ targetPct: 1, feeBps: 50, carryBpsPerHour: 50, holdMinutes: 15 });
  assert.equal(withCarry.current.takeProfit, -0.013);
  // A distance below the price's precision is not a usable target.
  assert.equal((await calculate({ targetPct: 1e-18 })).current.takeProfit, null);
});

test('typed size can use a live quote but never supplies evidence for a matching native click', async () => {
  const f = fixture(), scope = '1:document';
  await f.service.refresh('bulk', scope);
  const typed = { ...draft, manualSize: true };
  const { estimate } = await f.service.estimate('bulk', scope, typed);
  const pending = await f.service.pendingDraft(scope, estimate.id);
  assert.equal(pending.manualSize, true);
  assert.equal(pending.quote.priceKind, 'last-trade');
  const action = {
    eventId: crypto.randomUUID(), estimateId: estimate.id, account: '1'.repeat(32), pdaIndex: 0, subaccount: 0,
    side: 'long', unit: 'SOL', value: 2, rawQuantity: '2', purpose: 'open', orderType: 'market', clickedAt: start,
  };
  assert.equal(await f.service.clickDraft(scope, action), null);
  assert.equal((await f.service.capture('bulk', scope, action, undefined, pending)).estimated, false);
  assert.equal(f.stored[0].capture.estimateId, null);
  for (const mixed of [
    { orderDraft: { ticket: { operation: 'open' } } }, { requestedUsd: '200' },
    { entryPrice: 100, entrySource: 'limit-field' }, { entrySource: 'manual' },
  ]) {
    await assert.rejects(f.service.estimate('bulk', scope, { ...typed, ...mixed }), /手入力/);
  }
  await assert.rejects(f.service.save(scope, estimate.id));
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
    const btc = { ...msg, path: '/trade/BTC-USD', draft: { ...msg.draft, unit: 'BTC' } };
    assert.equal((await send(btc)).estimate.notional, 202);
    const wrongChart = await send({type:'live-candle', path:btc.path, bar:{symbol:'SOL-USD'}});
    assert.equal(wrongChart.ok,false);
    assert.match(wrongChart.error,/確定足/);
    tab.url = 'https://app.bulk.trade/trade/DOGE-USD';
    const doge = { ...msg, path:'/trade/DOGE-USD', draft:{...msg.draft, unit:'DOGE'} };
    assert.equal((await send(doge)).estimate.notional, 202);
    tab.url = 'https://app.bulk.trade/trade/DOGE-USD-USD';
    for (const type of ['live-entry-save', 'live-guard', 'live-guard-invalidate', 'live-guard-settings',
      'live-intervention', 'live-candle', 'live-chart']) {
      const result = await send({ type, path: '/trade/DOGE-USD-USD' });
      assert.equal(result?.ok, false, type);
      assert.match(result.error, /市場/, type);
    }
    tab.url = 'https://app.bulk.trade/trade/DOGE-USD';
    assert.equal((await send({ ...btc, path: '/trade/DOGE-USD' })).ok, false);

    // A typed scenario can have the opposite side from the Jupiter URL.
    // Keep the size, direction and provenance in the tab receipt alone.
    const { session, memory } = sessionStorage();
    chrome.storage = { session };
    chrome.runtime.getURL = () => 'chrome-extension://' + id + '/';
    const path = '/perps/short/USDC-ETH';
    tab.url = sender.url = 'https://jup.ag' + path;
    const typed = await send({ ...msg, path, draft: { ...msg.draft, manualSize: true, unit: 'USD', value: 250 } });
    const handoff = await send({ type: 'live-analysis', path, id: typed.estimate.id, section: 'similar' });
    const url = new URL(handoff.url);
    assert.equal(url.searchParams.has('side'), false);
    assert.equal(url.hash, '#journal');
    const receipt = memory.get('perp-atlas/order-view/' + url.searchParams.get('order'));
    assert.equal(receipt.manualSize, true);
    assert.equal(receipt.values.side, 'long');
    assert.equal(receipt.values.notional, 250);
    assert.equal(receipt.values.compareNotional, 125);
    assert.equal(Object.hasOwn(typed.estimate,'tenTrades'), false);
    assert.doesNotMatch(JSON.stringify([...memory.values()]), /"tenTrades"/);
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
  // No document state survives. The shared perp window expires at the
  // next close, independently of the one-minute quote.
  assert.deepEqual([...memory.keys()], ['perp-atlas/public-history/bulk']);
  assert.equal(memory.get('perp-atlas/public-history/bulk').validUntil, Math.floor(start / barMs) * barMs + barMs);
});

test('a canceled refresh delayed by history storage cannot overwrite or erase the reopened panel quote', async () => {
  for (const oldPrice of [100, null]) {
    const { session } = sessionStorage();
    const writing = Promise.withResolvers(), resume = Promise.withResolvers();
    const set = session.set;
    session.set = async values => {
      await set(values);
      if (values['perp-atlas/public-history/bulk']?.requestedAt === start) {
        writing.resolve();
        await resume.promise;
      }
    };
    let now = start;
    const options = {
      session, clock: () => now,
      fetcher: async () => json({ symbol:'SOL-USD', lastPrice:now === start ? oldPrice : 200, timestamp:now * 1e6 }),
      load: async () => { throw Error('history unavailable'); },
    };
    const live = createLiveService(options), controller = new AbortController();
    const scope = '7:same-document';
    const old = live.refresh('bulk', scope, 'SOL', controller.signal);
    await writing.promise;
    controller.abort();
    now += 16_000;
    assert.equal((await live.refresh('bulk', scope)).market.price, 200);
    resume.resolve();
    await assert.rejects(old, { name:'AbortError' });
    for (const worker of [live, createLiveService(options)]) {
      assert.equal((await worker.estimate('bulk', scope, draft)).estimate.entryPrice, 200);
    }
  }
});

test('a delayed read of an expired draft cannot erase the next estimate for the tab', async () => {
  const { session } = sessionStorage();
  let now = start;
  const service = createLiveService({ session, clock: () => now });
  const scope = '71:first-document';
  const input = { ...draft, entryPrice: 100 };
  const first = (await service.estimate('bulk', scope, input)).estimate;
  now = first.validUntil;
  const reading = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const get = session.get;
  session.get = async key => {
    const snapshot = await get(key);
    if (key.endsWith('/pending')) {
      reading.resolve();
      await resume.promise;
    }
    return snapshot;
  };
  const expired = assert.rejects(service.pendingDraft(scope, first.id), /試算を更新/);
  await reading.promise;
  const calculating = service.estimate('bulk', scope, { ...input, value: 7 });
  await new Promise(resolve => setImmediate(resolve));
  resume.resolve();
  await expired;
  const { estimate } = await calculating;
  assert.equal((await service.pendingDraft(scope, estimate.id)).inputValue, 7);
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

test('live replay separates entry modes in the cache and freezes the reference and both sized period means', async () => {
  const until = Math.floor(start / barMs) * barMs;
  const data = replayWindow(until);
  const { session } = sessionStorage();
  const plans = [];
  const options = {
    clock: () => start, session, fetcher: fixture().fetcher, load: async () => data,
    savePlan: async plan => plans.push(plan),
  };
  const service = createLiveService(options);
  const scope = '1:doc';
  await service.refresh('bulk', scope);
  const calculate = async input => (await service.estimate('bulk', scope, { ...draft, ...input })).estimate;
  const first = await calculate({});
  assert.equal(first.signalMode, 'threshold');
  assert.equal(first.reference, null);
  assert.equal(first.evaluated, 11);
  const similar = await calculate({ signalMode: 'similar', compareRatio: 2, thresholdPct: null });
  assert.equal(similar.reference.time, until - barMs);
  assert.equal(similar.reference.move, -1);
  assert.ok(similar.reference.volumeRatio >= 1);
  assert.equal(similar.evaluated, 193);
  assert.equal(similar.current.mean * 2, similar.comparison.mean);
  const resumed = createLiveService(options);
  await resumed.save(scope, similar.id);
  const [plan] = plans;
  assert.equal(plan.signalMode, 'similar');
  assert.equal(plan.thresholdPct, 0.5);
  assert.deepEqual(plan.reference, similar.reference);
  assert.equal(plan.results.evaluated, similar.evaluated);
  assert.equal(similar.asOf, until);
  assert.deepEqual(similar.results, plan.results);
  assert.equal(plan.results.cases, undefined);
  for (const segment of Object.values(plan.results.split)) {
    assert.ok(segment.count > 0);
    assert.equal(segment.comparisonMean, segment.mean * 2);
  }
  assert.ok(plan.assumptions.some(text => text.includes('中央値')));
  const changed = await calculate({ signalMode: 'similar', value: 4, thresholdPct: 99 });
  assert.equal(changed.current.mean, similar.comparison.mean);
  assert.deepEqual((await calculate({ signalMode: 'threshold' })).current, first.current);
  const latest = await calculate({ signalMode: 'similar' });
  await assert.rejects(calculate({ signalMode: 'unknown' }), /入口条件/);
  await assert.rejects(service.save(scope, latest.id), /更新/);
});

test('the inline comparison only receives aggregate evidence, without account or trade identifiers', async () => {
  const until = Math.floor(start / barMs) * barMs;
  const service = createLiveService({
    clock: () => start, fetcher: fixture().fetcher, load: async () => replayWindow(until),
    readSimilar: async () => ({
      similarSnapshot: {
        matchedRows: [{ id: 'private-trade', account: 'private-account' }],
        stats: { count: 1, wins: 1, exact: { total: '9.805', mean: '9.805', tailMean: '9.805' } },
        coverage: { eligible: 5, available: 4, matched: 1 },
        tradeOnly: true,
      },
    }),
  });
  await service.refresh('bulk', 'tab');
  const { estimate } = await service.estimate('bulk', 'tab', draft);
  assert.deepEqual(estimate.similar, {
    count: 1, wins: 1, tradeOnly: true, total: '+$9.81', mean: '+$9.81', tail: '+$9.81',
    eligible: 5, available: 4, matched: 1,
  });
  assert.doesNotMatch(JSON.stringify(estimate), /private-account|private-trade/);
});

test('half-cent replay means agree across the order panel and saved periods; daily downside needs matched settlements', async () => {
  const until = Math.floor(start / barMs) * barMs;
  const data = replayWindow(until);
  // Identical $100 fills. A 41 bp fee on each side costs $0.205 per $25 order.
  data.perp = data.perp.map(row => ({ ...row, open: 100, high: 100, low: 100, close: 100 }));
  const service = createLiveService({
    clock: () => start, fetcher: fixture().fetcher, load: async () => data,
  });
  await service.refresh('bulk', 'tab');
  const { estimate } = await service.estimate('bulk', 'tab', {
    ...draft, unit: 'USD', value: 25, feeBps: 41, compareRatio: 2, signalMode: 'similar',
    dailyPnl: 0, dailyTimeZone: 'UTC',
  });
  const plan = await service.pendingDraft('tab', estimate.id);
  for (const key of ['mean', 'lossMean', 'worstDecileMean']) {
    assert.equal(estimate.current[key], -0.205);
    assert.equal(estimate.comparison[key], -0.41);
  }
  assert.equal(estimate.current.winMean, null);
  assert.ok(estimate.evaluated > 0);
  for (const size of [estimate.current, estimate.comparison]) {
    assert.equal(size.wins, 0);
    assert.equal(size.losses, estimate.evaluated);
  }
  const { estimate: flat } = await service.estimate('bulk', 'tab', { ...draft, signalMode: 'similar' });
  assert.equal(flat.evaluated, estimate.evaluated);
  for (const size of [flat.current, flat.comparison]) {
    assert.equal(size.wins, 0);
    assert.equal(size.losses, 0);
  }
  assert.equal(estimate.dailyProjection.current, null);
  assert.match(estimate.dailyProjection.reason,/独立評価/);
  for (const part of Object.values(plan.results.split)) {
    assert.equal(part.mean, plan.mean);
    assert.equal(part.comparisonMean, plan.comparisonMean);
  }
});

test('repeating price ratios are settled at the actual order sizes before period aggregation', async () => {
  const until = Math.floor(start / barMs) * barMs;
  const spot = Array.from({ length: 48 }, (_, i) => ({
    time: until - (48 - i) * barMs, open: 150, high: 151, low: 149, close: i % 4 === 3 ? 151 : 149, volume: 1,
  }));
  const perp = spot.map((bar, i) => ({ ...bar, open: i % 4 === 1 ? 150 : 151 }));
  const service = createLiveService({
    clock: () => start, fetcher: fixture().fetcher, load: async () => ({ until, spot, perp }),
  });
  await service.refresh('bulk', 'tab');
  for (const value of [1000, 150.75]) {
    const { estimate } = await service.estimate('bulk', 'tab', {
      ...draft, unit: 'USD', value, compareRatio: 3, holdMinutes: 5, signalMode: 'similar',
    });
    assert.equal(estimate.evaluated, 8);
    for (const size of [estimate.current, estimate.comparison]) {
      assert.equal(size.wins, 8);
      assert.equal(size.losses, 0);
    }
    if (value === 1000) continue;
    const plan = await service.pendingDraft('tab', estimate.id);
    assert.equal(plan.mean, 1.005);
    for (const part of Object.values(plan.results.split)) {
      assert.deepEqual(part.exact, { mean: '1.005', comparisonMean: '3.015' });
    }
  }
});

test('live similar replay expires at the next spot close and cannot reuse old bars after a missed refresh', async () => {
  const until = Math.floor(start / barMs) * barMs;
  let now = until + barMs - 1000;
  const plans = [];
  const service = createLiveService({
    clock: () => now, fetcher: async () => json({}, 503),
    load: async () => replayWindow(Math.floor(now / barMs) * barMs),
    savePlan: async plan => plans.push(plan),
  });
  const scope = '1:doc';
  const manual = { ...draft, signalMode: 'similar', entryPrice: 100 };
  const calculate = async () => (await service.estimate('bulk', scope, manual)).estimate;
  await service.refresh('bulk', scope);
  const first = await calculate();
  assert.equal(first.validUntil, until + barMs);
  await service.save(scope, first.id);
  now = first.validUntil;
  const action = { eventId: crypto.randomUUID(), estimateId: first.id, clickedAt: now - 1,
    account: '11111111111111111111111111111111', pdaIndex: 0, subaccount: 0,
    side: 'long', unit: 'SOL', value: 2, purpose: 'open', signalMode: 'similar' };
  await service.capture('bulk', scope, action);
  assert.deepEqual(plans[1].reference, first.reference);
  assert.equal(plans[1].signalMode, 'similar');
  await service.capture('bulk', scope, { ...action, eventId: crypto.randomUUID(), clickedAt: now });
  assert.equal(plans[2].status, 'no-estimate');
  assert.equal(plans[2].signalMode, 'similar');
  assert.equal(plans[2].reference, undefined);
  await assert.rejects(service.save(scope, first.id), /更新/);
  const stale = await calculate();
  assert.equal(stale.reference, null);
  assert.equal(stale.current.mean, null);
  assert.equal(stale.current.takeProfit, first.current.takeProfit);
  assert.match(stale.historyReason, /再取得/);
  await service.refresh('bulk', scope);
  assert.equal((await calculate()).reference.time, until);
});

test('automatic schedules use coverage, preserve the selected evidence and respect explicit rules', async () => {
  const until = Math.floor(start / barMs) * barMs;
  for (const sample of ['missing spot','sufficient','too little history']) {
    const data = replayWindow(until);
    if (sample !== 'sufficient') data.spot.pop();
    if (sample === 'too little history') data.perp = data.perp.slice(-12);
    let saved;
    const service = createLiveService({
      clock:() => start, fetcher:fixture().fetcher, load:async () => data,
      savePlan:async row => { saved = row; },
    });
    await service.refresh('bulk','tab');
    const input = {...draft, signalMode:'similar', exitMode:'bracket', autoHourly:true};
    const run = async changes => (await service.estimate('bulk','tab',{...input,...changes})).estimate;
    const estimate = await run({});
    const fallback = sample !== 'sufficient';
    assert.equal(estimate.signalMode, sample === 'too little history' ? 'quarterHourly' : fallback ? 'hourly' : 'similar');
    assert.equal(estimate.fallbackFromSimilar, fallback ? 0 : undefined);
    assert.equal(estimate.evaluated >= 10, sample !== 'too little history');
    assert.ok(estimate.evaluated > 0);
    await service.save('tab',estimate.id);
    assert.equal(saved.signalMode,estimate.signalMode);
    assert.equal(saved.mean,estimate.current.mean);
    assert.deepEqual(saved.results,estimate.results);
    if (fallback) {
      const scheduled = await run({signalMode:estimate.signalMode,autoHourly:false});
      assert.deepEqual(scheduled.current,estimate.current);
      assert.deepEqual(scheduled.results,estimate.results);
      assert.equal((await run({autoHourly:false})).signalMode,'similar');
    }
  }
});

test('a spot outage allows scheduled perp replay across worker restarts, bounded by the current close', async () => {
  const { session } = sessionStorage();
  const until = Math.floor(start / barMs) * barMs;
  let now = start, online = true;
  // Hourly entries all lose and the denser schedule is profitable. The
  // automatic choice still stops at the first sufficiently populated sample.
  const rows = Array.from({length:864}, (_, i) =>
    [until - (864-i) * barMs, i % 12 === 1 ? 98 : i % 3 === 1 ? 102 : 100, 102, 97, 98, 1]);
  const options = {
    session, clock:() => now, readPreset:async () => null,
    fetcher:async url => {
      if (url.includes('geckoterminal.com')) return json({}, 429);
      if (online && url.includes('/klines')) return json(rows);
      return json({}, 503);
    },
  };
  const input = {...draft, unit:'USD', value:200, manualSize:true, entryPrice:101, holdMinutes:30,
    exitMode:'bracket', signalMode:'similar', autoHourly:true};
  const run = async (worker, changes) => (await worker.estimate('bulk','tab',{...input,...changes},'BTC')).estimate;
  const worker = createLiveService(options);
  const refresh = await worker.refresh('bulk','tab','BTC');
  assert.match(refresh.historyError, /429/);
  const first = await run(worker);
  assert.equal(first.spotUnavailable, true);
  assert.equal(first.noTradedBars, false);
  assert.equal(first.fallbackFromSimilar, 0);
  assert.equal(first.signalMode, 'hourly');
  assert.equal(first.evaluated, 72);
  assert.equal(first.current.losses, 72);
  assert.ok((await run(worker,{signalMode:'quarterHourly'})).current.mean > 0);
  assert.equal(first.terms.holdMinutes, 30);
  assert.equal(first.stopLossPrice, 101 * 0.98);
  assert.equal(first.takeProfitPrice, 101 * 1.05);
  for (const change of [{autoHourly:false}, {ruleId:'saved'}, {signalMode:'threshold'}]) {
    const held = await run(worker,change);
    assert.equal(held.results,null);
    assert.equal(held.historyReason,refresh.historyError);
  }
  now += 30_000;
  online = false;
  const resumed = createLiveService(options);
  await assert.rejects(resumed.refresh('bulk','second','BTC'));
  const restored = await run(resumed);
  assert.deepEqual(restored.results,first.results);
  assert.equal(restored.spotUnavailable,true);
  assert.equal((await run(resumed,{signalMode:'hourly',autoHourly:false})).evaluated,72);
  now = until + barMs;
  for (const current of [resumed,createLiveService(options)]) {
    const stale = await run(current);
    assert.equal(stale.results,null);
    assert.equal(stale.spotUnavailable,false);
    assert.equal(stale.noTradedBars,false);
  }
});

test('non-overlapping spot and sparse perp bars keep the entered order and a reproducible 15-minute reference', async () => {
  const until = Math.floor(start / barMs) * barMs;
  const rows = Array.from({length:48}, (_, i) => [until - (48-i) * barMs, i % 3 === 1 ? 102 : 100, 103, 100, 102, 1]);
  let saved;
  const worker = createLiveService({
    clock:() => start, savePlan:async record => { saved = record; },
    fetcher:async url => {
      if (url.includes('geckoterminal.com')) return json({data:{attributes:{
        ohlcv_list:[[(until - 49 * barMs) / 1000, 100, 101, 99, 100, 10]],
      }}});
      if (url.includes('/klines')) return json(rows);
      return json({},503);
    },
  });
  const refresh = await worker.refresh('bulk','tab');
  assert.match(refresh.historyError,/同時刻/);
  const input = {...draft, side:'short', entryPrice:103, holdMinutes:60, signalMode:'similar',
    autoHourly:true, exitMode:'bracket', targetPct:4, stopPct:2};
  const run = async changes => (await worker.estimate('bulk','tab',{...input,...changes})).estimate;
  assert.equal((await run({signalMode:'hourly'})).evaluated,4);
  const reference = await run({signalMode:'quarterHourly'});
  const result = await run();
  assert.equal(result.fallbackFromSimilar,0);
  assert.equal(result.signalMode,'quarterHourly');
  assert.equal(result.evaluated,16);
  assert.equal(result.current.losses,16);
  assert.deepEqual(result.terms,reference.terms);
  assert.deepEqual(result.results,reference.results);
  await worker.save('tab',result.id);
  assert.equal(saved.signalMode,'quarterHourly');
  assert.equal((await reproducePlan(saved)).state,'matched');
});

test('zero or unreported volume cannot manufacture fills or suppress oracle reference prices', async () => {
  const until = Math.floor(start / barMs) * barMs;
  for (const [priceBasis,volume] of [['trade',0],['trade',null],['oracle',null]]) {
    const data = replayWindow(until);
    data.spot.pop();
    data.priceBasis = priceBasis;
    data.perp = data.perp.map(bar => ({...bar,volume}));
    const worker = createLiveService({clock:() => start, load:async () => data, fetcher:fixture().fetcher});
    await worker.refresh('bulk','tab');
    const {estimate} = await worker.estimate('bulk','tab',{...draft,signalMode:'similar',autoHourly:true});
    assert.equal(estimate.noTradedBars,priceBasis === 'trade');
    assert.equal(estimate.evaluated,priceBasis === 'trade' ? 0 : 72);
    assert.equal(estimate.signalMode,priceBasis === 'trade' ? 'similar' : 'hourly');
    assert.equal(estimate.fallbackFromSimilar,priceBasis === 'trade' ? undefined : 0);
  }
});

test('an incomplete latest spot candle holds similar replay until the missing bar is refreshed', async () => {
  const until = Math.floor(start / barMs) * barMs;
  let now = start;
  const service = createLiveService({
    clock: () => now, fetcher: async () => json({}, 503),
    load: async () => {
      const data = replayWindow(until);
      if (now === start) data.spot.pop();
      return data;
    },
  });
  const calculate = async () => (await service.estimate('bulk', 'tab', { ...draft, signalMode: 'similar' })).estimate;
  await service.refresh('bulk', 'tab');
  const missing = await calculate();
  assert.equal(missing.reference, null);
  assert.equal(missing.evaluated, 0);
  assert.equal(missing.current.mean, null);
  assert.match(missing.historyReason, /現物5分足/);
  now += 15_000;
  await service.refresh('bulk', 'tab');
  assert.equal((await calculate()).reference.time, until - barMs);
});

test('refresh retries incomplete volume windows before the next close and then reuses the complete window', async () => {
  const until = Math.floor(start / barMs) * barMs;
  for (const damage of [
    spot => spot.splice(-13, 1),
    spot => { spot.at(-1).volume = null; },
    spot => { spot.at(-6).volume = null; },
  ]) {
    let now = start, reads = 0;
    const service = createLiveService({
      clock: () => now, fetcher: async () => json({}, 503),
      load: async () => {
        const data = replayWindow(until);
        if (++reads === 1) damage(data.spot);
        return data;
      },
    });
    const refresh = async () => {
      await service.refresh('bulk', 'tab');
      return (await service.estimate('bulk', 'tab', { ...draft, signalMode: 'similar' })).estimate;
    };
    assert.equal((await refresh()).reference, null);
    now += 14_999;
    assert.equal((await refresh()).reference, null);
    assert.equal(reads, 1);
    now++;
    assert.equal((await refresh()).reference.time, until - barMs);
    now += 15_000;
    assert.ok((await refresh()).evaluated > 0);
    assert.equal(reads, 2);
  }
});

test('a single refresh spanning a close renews the window even when its ticker is still valid', async () => {
  const boundary = Math.floor(start / barMs) * barMs + barMs;
  let now = boundary - 1_000;
  const service = createLiveService({
    clock: () => now,
    fetcher: async () => json({ symbol: 'SOL-USD', lastPrice: '100', timestamp: now * 1e6 }),
    load: async (_venue, { now: requestedAt }) => {
      now = boundary;
      return replayWindow(Math.floor(requestedAt / barMs) * barMs);
    },
  });
  const { market } = await service.refresh('bulk', 'tab');
  assert.equal(market.priceKind, 'last-trade');
  const { estimate } = await service.estimate('bulk', 'tab', { ...draft, signalMode: 'similar' });
  assert.equal(estimate.reference.time, boundary - barMs);
});

test('a market request spanning a close shares the new window with the next tab, never the previous one', async () => {
  const boundary = Math.floor(start / barMs) * barMs + barMs;
  let now = boundary - 1_000;
  const awaitingOldBars = Promise.withResolvers();
  const release = Promise.withResolvers();
  const reads = [];
  const service = createLiveService({
    clock: () => now,
    fetcher: async () => json({ symbol: 'SOL-USD', lastPrice: '100', timestamp: now * 1e6 }),
    load: async (_venue, { now: requestedAt }) => {
      const until = Math.floor(requestedAt / barMs) * barMs;
      reads.push(until);
      if (until < boundary) {
        awaitingOldBars.resolve();
        await release.promise;
      }
      return replayWindow(until);
    },
  });
  const before = service.refresh('bulk', 'tab-a');
  await awaitingOldBars.promise;
  now = boundary;
  const after = service.refresh('bulk', 'tab-b');
  await new Promise(resolve => setImmediate(resolve));
  const pendingReads = [...reads];
  release.resolve();
  await Promise.all([before, after]);
  assert.deepEqual(pendingReads, [boundary - barMs, boundary]);
  assert.deepEqual(reads, [boundary - barMs, boundary]);
  for (const tab of ['tab-a', 'tab-b']) {
    const { estimate } = await service.estimate('bulk', tab, { ...draft, signalMode: 'similar' });
    assert.equal(estimate.reference.time, boundary - barMs);
  }
});

test('a failed or perp-only refresh in another tab cannot reauthorize the expired replay window', async () => {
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
  assert.equal(initial.validUntil, until + barMs);
  assert.equal((await estimate(service)).current.mean, null);

  const resumed = createLiveService(options);
  response = 'perp-only';
  const partial = await resumed.refresh('bulk', 'tab-b');
  assert.equal(partial.market.price, 120);
  assert.equal(partial.historyError, 'spot unavailable');
  assert.equal((await estimate(resumed, 'tab-b')).evaluated, 0);
  assert.equal((await estimate(createLiveService(options))).current.mean, null);

  now = until + 2 * barMs;
  assert.equal((await estimate(resumed)).current.mean, null);
  assert.equal((await estimate(createLiveService(options))).evaluated, 0);
});

test('native activations fix the verified account, click time and exact snapshot independently of manual saves', async () => {
  const account = '11111111111111111111111111111111';
  let now = start;
  const rows = new Map();
  const service = createLiveService({clock:()=>now, savePlan:async record=>{
    if (rows.has(record.id)) throw new DOMException('duplicate', 'ConstraintError');
    rows.set(record.id, structuredClone(record));
  }, readPlan:async id=>rows.get(id)});
  const {estimate} = await service.estimate('bulk', '1:document', {...draft, inputRevision:4, source:'manual', entryPrice:100});
  await service.save('1:document', estimate.id);
  now += 500;
  const action = {eventId:crypto.randomUUID(), estimateId:estimate.id, side:'long', unit:'SOL', value:2, account,
    purpose:'increase', orderType:'limit', clickedAt:now, rawQuantity:'2.00', ruleRevision:'one', ruleVersion:2, timeZone:'UTC',
    pdaIndex:0, subaccount:0, dailyLimit:'10', lossThreshold:'', cooldownMs:0};
  const confirmation = {route:'bulk.order-button.v1',activation:'enter-click',decision:'pass',observedAt:now-10};
  Object.assign(action, {confirmation, documentId:'document', inputRevision:4});
  assert.equal(estimate.inputRevision, 4);
  const first = await service.capture('bulk','1:document',action);
  assert.equal(first.estimated, true);
  const p = rows.get(first.id);
  assert.equal(p.account, account);
  assert.equal(p.capture.ruleVersion, 2);
  assert.deepEqual(p.capture.confirmation,{...confirmation,documentId:'document',inputRevision:4,pdaIndex:0,subaccount:0});
  await assert.rejects(service.capture('bulk','1:document',{...action,inputRevision:5}), /操作ID/);
  await assert.rejects(service.capture('bulk','1:document',{...action,ruleVersion:3}), /操作ID/);
  assert.equal(p.time, now);
  assert.equal(p.asOf, start);
  assert.equal(p.capture.estimateId, estimate.id);
  assert.equal(p.capture.rawQuantity, '2.00');
  assert.equal(p.capture.orderType, 'limit');
  await assert.rejects(service.capture('bulk','1:document',{...action,orderType:'market'}), /操作ID/);
  await assert.rejects(service.capture('bulk','1:document',{...action,rawQuantity:'2.000000000000000001'}), /操作ID/);
  assert.equal(p.subaccount, null);
  assert.equal(p.savedAt, undefined);
  assert.equal(rows.get(estimate.id).capture, undefined);
  const retry = await service.capture('bulk','1:document',{...action, estimateId:null});
  assert.deepEqual(retry, first);
  const repeated = await service.capture('bulk','1:document',{...action,eventId:crypto.randomUUID()});
  assert.notEqual(repeated.id, first.id);
  assert.equal(rows.size, 3);
  await assert.rejects(service.capture('bulk','1:document',{...action,value:3}), /操作ID/);
  await assert.rejects(service.capture('bulk','1:document',{...action,signalMode:'similar'}), /操作ID/);
  for (const [scope, change] of [['1:other-doc',{}], ['1:document',{side:'short'}], ['1:document',{value:3}],
    ['1:document',{estimateId:null}], ['1:document',{rawQuantity:'2.000000000000000001'}], ['1:document',{inputRevision:5}], ['1:document',{purpose:'close'}]]) {
    const result = await service.capture('bulk',scope,{...action,...change,eventId:crypto.randomUUID()});
    assert.equal(result.estimated, false);
    assert.equal(rows.get(result.id).status, 'no-estimate');
    assert.equal(rows.get(result.id).exits, undefined);
  }
  await assert.rejects(service.capture('bulk','1:document',{...action,subaccount:1}), /確認/);
  const other = await service.estimate('bulk', '1:document', { ...draft, unit: 'USD', entryPrice: 50000 }, 'BTC');
  const mismatch = await service.capture('bulk', '1:document', {
    ...action, eventId: crypto.randomUUID(), unit: 'USD', estimateId: other.estimate.id,
  });
  assert.equal(mismatch.estimated, false);
  assert.equal(rows.get(mismatch.id).quote, undefined);
});

test('a bound BULK limit survives a missing or mismatched estimate and cannot change on retry', async () => {
  const rows = new Map();
  const service = createLiveService({ clock: () => start, savePlan: async plan => {
    if (rows.has(plan.id)) throw new DOMException('duplicate', 'ConstraintError');
    rows.set(plan.id, plan);
  }, readPlan: async id => rows.get(id) });
  const scope = '7:document';
  const { estimate } = await service.estimate('bulk', scope, { ...draft, entrySource: 'limit-field', entryPrice: 105 });
  const action = { eventId: crypto.randomUUID(), estimateId: estimate.id, clickedAt: start,
    account: '11111111111111111111111111111111', pdaIndex: 0, subaccount: 0,
    side: 'long', unit: 'SOL', value: 2, rawQuantity: '2', purpose: 'open', orderType: 'limit', limitPrice: '105.00' };
  const first = await service.capture('bulk', scope, action);
  assert.equal(first.estimated, true);
  assert.equal(rows.get(first.id).capture.limitPrice, '105.00');
  await assert.rejects(service.capture('bulk', scope, { ...action, limitPrice: '106' }), /操作ID/);
  for (const estimateId of [estimate.id, null]) {
    const result = await service.capture('bulk', scope, { ...action, eventId: crypto.randomUUID(),
      estimateId, limitPrice: '106' });
    assert.equal(result.estimated, false);
    assert.equal(rows.get(result.id).capture.limitPrice, '106');
  }
  for (const change of [{ orderType: 'market' }, { orderType: undefined }, { limitPrice: '0' }, { limitPrice: 'invalid' }]) {
    const result = await service.capture('bulk', scope, { ...action, ...change, eventId: crypto.randomUUID() });
    assert.equal(rows.get(result.id).capture.limitPrice, undefined);
  }
});

test('a native click uses the estimate valid at activation even if its receipt expires before worker delivery', async () => {
  let now = start;
  const service = createLiveService({ clock: () => now, savePlan: async () => {} });
  const scope = '7:document';
  const { estimate } = await service.estimate('bulk', scope, { ...draft, entryPrice: 100 });
  const action = { eventId: crypto.randomUUID(), estimateId: estimate.id, clickedAt: estimate.validUntil - 1,
    account: '11111111111111111111111111111111', pdaIndex: 0, subaccount: 0,
    side: 'long', unit: 'SOL', value: 2, purpose: 'open' };
  now = estimate.validUntil + 500;
  assert.equal((await service.capture('bulk', scope, action)).estimated, true);
  assert.equal((await service.capture('bulk', scope, {
    ...action, eventId: crypto.randomUUID(), clickedAt: estimate.validUntil,
  })).estimated, false);
  await assert.rejects(service.save(scope, estimate.id));
});

test('the applied stored preset version certifies the rule conditions while native quantity and side may change', async () => {
  const terms = {...draft, holdMinutes:15, carryBpsPerHour:0, thresholdPct:0.5, exitMode:'time'};
  const rule = {id:'["bulk","live","test",2]', name:'test', version:2, venue:'bulk', mode:'live',
    draft:{...terms, side:'short', notional:300, compareNotional:100}};
  const saved = [];
  const service = createLiveService({clock:()=>start,readPreset:async()=>rule,savePlan:p=>saved.push(p)});
  const input = {...terms, ruleId:rule.id, entryPrice:100, compareRatio:1/3, value:7};
  const calc = async (venue, draft) => (await service.estimate(venue,'1:doc',draft)).estimate;
  let estimate = await calc('bulk',input);
  await service.save('1:doc',estimate.id);
  const expected = {id:rule.id, name:'test', version:2,
    conditions:{compareRatio:1/3, thresholdPct:0.5, holdMinutes:15, feeBps:0, slippageBps:0, carryBpsPerHour:0,
      exitMode:'time', targetPct:5, stopPct:2}};
  assert.deepEqual(saved[0].preset, expected);
  estimate = await calc('bulk',{...input, side:'short', value:11});
  assert.deepEqual(estimate.preset, expected);
  await service.capture('bulk','1:doc',{eventId:crypto.randomUUID(), estimateId:estimate.id, clickedAt:start,
    account:'11111111111111111111111111111111', pdaIndex:0, subaccount:0, side:'short', unit:'SOL', value:11, purpose:'open'});
  assert.deepEqual(saved[1].preset, expected);
  const noEstimate = {eventId:crypto.randomUUID(), estimateId:null, clickedAt:start,
    account:'11111111111111111111111111111111', pdaIndex:0, subaccount:0, side:'long', unit:'SOL', value:3, purpose:'open',
    ruleId:rule.id, ruleInputs:input};
  await service.capture('bulk','1:doc',noEstimate);
  assert.equal(saved[2].status, 'no-estimate');
  assert.deepEqual(saved[2].preset, expected);
  await service.capture('bulk','1:doc',{...noEstimate,eventId:crypto.randomUUID(),ruleInputs:{...input,compareRatio:0.5}});
  assert.equal(saved[3].preset, null);
  await service.capture('bulk','1:doc',{...noEstimate,eventId:crypto.randomUUID(),signalMode:'similar'});
  assert.equal(saved[4].signalMode, 'similar');
  assert.equal(saved[4].preset, null);
  for (const change of [{ruleId:undefined}, {ruleId:'test'}, {ruleId:'["bulk","live","test",1]'},
    {compareRatio:0.34}, {holdMinutes:30}, {signalMode:'similar'}, {exitMode:'bracket'}, {targetPct:7}, {stopPct:3},
    {carryBpsPerHour:1}, {thresholdPct:1}, {feeBps:2}, {slippageBps:1}]) {
    assert.equal((await calc('bulk',{...input,...change})).preset, null);
  }
  assert.equal((await calc('pacifica',input)).preset, null);
});

test('manual plan uses the save action time, separate from the estimate and any later retry', async () => {
  const f = fixture();
  await f.service.refresh('bulk', 'tab');
  const { estimate } = await f.service.estimate('bulk', 'tab', draft);
  f.advance(40_000);
  await f.service.save('tab', estimate.id);
  f.advance(1_000);
  await f.service.save('tab', estimate.id);
  assert.equal(f.stored.length, 1);
  assert.equal(f.stored[0].time, start + 40_000);
  assert.equal(f.stored[0].savedAt, start + 40_000);
  assert.equal(f.stored[0].asOf, start);
});

test('BTC and ETH keep distinct ticker, replay, and session receipts when the worker restarts', async () => {
  const { session, memory } = sessionStorage();
  const until = Math.floor(start / barMs) * barMs;
  const prices = { BTC: 50000, ETH: 2000 };
  const reads = [], windows = [], stored = [];
  const options = {
    session, clock: () => start,
    fetcher: async url => {
      reads.push(url);
      const symbol = new URL(url).pathname.split('/').at(-1);
      return json({ symbol, lastPrice: prices[symbol.split('-')[0]], timestamp: start * 1e6 });
    },
    load: async (exchange, { symbol }) => {
      windows.push(symbol);
      const window = replayWindow(until);
      return { ...window, exchange, symbol, spotSource: symbol + ' spot', perpSource: symbol + ' perp' };
    },
    savePlan: async plan => stored.push(plan),
  };
  const live = createLiveService(options);
  const [btc, eth, second] = await Promise.all([
    live.refresh('bulk', '11:btc', 'BTC'),
    live.refresh('bulk', '12:eth', 'ETH'),
    live.refresh('bulk', '13:btc', 'BTC'),
  ]);
  assert.equal(reads.length, 2);
  assert.deepEqual(windows.sort(), ['BTC', 'ETH']);
  assert.deepEqual(btc.market, second.market);
  assert.equal(btc.market.price, 50000);
  assert.equal(eth.market.price, 2000);
  assert.equal(btc.market.symbol, 'BTC');
  assert.ok(memory.has('perp-atlas/public-history/bulk/BTC'));
  assert.ok(memory.has('perp-atlas/public-history/bulk/ETH'));
  const resumed = createLiveService(options);
  for (const [symbol, scope] of [['BTC', '11:btc'], ['ETH', '12:eth']]) {
    const { estimate } = await resumed.estimate('bulk', scope, { ...draft, unit: symbol, value: 0.02 }, symbol);
    assert.equal(estimate.notional, prices[symbol] * 0.02);
    assert.equal(estimate.current.takeProfit, estimate.notional * 0.05);
    assert.ok(estimate.evaluated > 0);
    await resumed.save(scope, estimate.id);
    const plan = stored.at(-1);
    assert.equal(plan.symbol, symbol);
    assert.equal(plan.inputUnit, symbol);
    assert.equal(plan.quote.symbol, symbol);
    assert.deepEqual(plan.source.slice(1), [symbol + ' spot', symbol + ' perp']);
  }
  assert.equal(reads.length, 2);
  await assert.rejects(resumed.estimate('bulk', '11:btc', { ...draft, unit: 'USD' }, 'ETH'), /価格を更新/);
  await assert.rejects(resumed.estimate('bulk', '11:btc', draft, 'BTC'), /単位/);
  await assert.rejects(resumed.refresh('bulk', '11:btc', 'BTC?secret'), /対象外/);
  assert.equal(reads.length, 2);
});

test('cross-market ticker and candle responses cannot supply a BTC quote or a replay', async () => {
  const until = Math.floor(start / barMs) * barMs;
  for (const [venue, wrong] of [
    ['bulk', { symbol: 'SOL-USD', lastPrice: 99, timestamp: start * 1e6 }],
    ['phoenix', { data: [phoenixFill], hasMore: false }],
    ['pacifica', { success: true, data: [{ symbol: 'ETH', price: '99', created_at: start, event_type: 'fulfill_maker' }] }],
  ]) {
    const urls = [];
    const service = createLiveService({
      clock: () => start, fetcher: async url => { urls.push(url); return json(wrong); },
      load: async () => ({ ...replayWindow(until), exchange: venue, symbol: 'ETH' }),
    });
    await assert.rejects(service.refresh(venue, venue, 'BTC'), /市場/);
    assert.equal(urls.length, 1);
    assert.match(urls[0], /BTC/);
    await assert.rejects(service.estimate(venue, venue, { ...draft, unit: 'BTC' }, 'BTC'), /価格を更新/);
    const manual = await service.estimate(venue, venue, { ...draft, unit: 'BTC', entryPrice: 50000 }, 'BTC');
    assert.equal(manual.estimate.current.mean, null);
    assert.match(manual.estimate.historyReason, /市場/);
  }
});

test('a late earlier route cannot overwrite a same-tab ETH quote with BTC', async () => {
  const { promise, resolve } = Promise.withResolvers();
  const live = createLiveService({
    clock: () => start,
    fetcher: async url => {
      const btc = url.includes('BTC');
      if (btc) await promise;
      return json({ symbol: btc ? 'BTC-USD' : 'ETH-USD', lastPrice: btc ? 50000 : 2000, timestamp: start * 1e6 });
    },
    load: async () => { throw new Error('offline'); },
  });
  const old = live.refresh('bulk', '5:btc', 'BTC');
  await live.refresh('bulk', '5:eth', 'ETH');
  resolve();
  await assert.rejects(old, /移動/);
  const { estimate } = await live.estimate('bulk', '5:eth', { ...draft, unit: 'ETH' }, 'ETH');
  assert.equal(estimate.entryPrice, 2000);
  assert.equal(estimate.notional, 4000);
});

test('fallback close keeps the evaluated bar boundary and the actual public response receipt time', async () => {
  const until = Math.floor(start / barMs) * barMs;
  let now = start;
  const service = createLiveService({ clock: () => now, fetcher: async input => {
    const url = new URL(input);
    if (url.pathname.includes('/ticker/')) return json({}, 503);
    if (url.hostname === 'api.geckoterminal.com') return json({}, 503);
    assert.equal(url.pathname, '/api/v1/klines');
    assert.equal(Number(url.searchParams.get('endTime')), until - 1);
    now += 1_200;
    return json([[until - barMs, 100, 102, 98, 101, 2], [until, 101, 104, 99, 103, 2]]);
  } });
  const { market } = await service.refresh('bulk', 'tab-a');
  assert.equal(market.priceKind, 'candle-close');
  assert.equal(market.price, 101);
  assert.equal(market.observedAt, until);
  assert.equal(market.fetchedAt, start + 1_200);
});
