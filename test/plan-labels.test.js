import test from 'node:test';
import assert from 'node:assert/strict';

// Exercise the same language change notification as the extension worker.
let onChange;
globalThis.chrome = { storage: { onChanged: { addListener(fn) { onChange = fn; } } } };
const { ready } = await import('../extension/i18n.js');
await ready;
delete globalThis.chrome;
const { planForDisplay } = await import('../extension/plan-labels.js');
const { replay } = await import('../extension/analysis.js');
const { dailyProjection } = await import('../extension/daily-pnl.js');

function language(value) {
  onChange({ 'perp-atlas/language': { newValue: value } }, 'local');
}

test('saved labels follow the exact ticker even outside the default suggestions', () => {
  language('en');
  const plan = { symbol:'1000PEPE', quote:{source:'BULK · 1000PEPE 無期限先物約定足・5分足終値'} };
  assert.equal(planForDisplay(plan).quote.source,'BULK · 1000PEPE perpetual trade candles · 5-minute close');
  assert.equal(planForDisplay({...plan,symbol:'PEPE'}).quote.source,plan.quote.source);
});

test('saved entry sources switch in both directions without replacing user text or quote data', () => {
  const labels = [
    ['注文画面の指値欄', 'Exchange limit price field'],
    ['パネルで指定した想定価格', 'Manual entry price'],
    ['BULK 公開ticker・最終約定値', 'BULK public ticker · last trade'],
    ['Pacifica 公開約定履歴・最終約定値', 'Pacifica public trades · last trade'],
    ['Phoenix Perp 公開約定履歴・最終約定値', 'Phoenix Perp public trades · last trade'],
    ['GMTrade SOL/USD オラクル参照価格（上下限の中間値）', 'GMTrade SOL/USD oracle reference price (midpoint)'],
    ['Jupiter Perps · Pyth SOL/USD オラクル価格足・5分足終値', 'Jupiter Perps · Pyth SOL/USD oracle candles · 5-minute close'],
    ['GMTrade · SOL/USD チャート参照価格足（出来高なし）・5分足終値', 'GMTrade · SOL/USD chart reference candles (no volume) · 5-minute close'],
    ...['BULK', 'Pacifica', 'Phoenix Perp'].map(name =>
      [name + ' · SOL 無期限先物約定足・5分足終値', name + ' · SOL perpetual trade candles · 5-minute close']),
  ];
  for (const [ja, en] of labels) {
    language('en');
    const plan = {
      quote: { source: ja, price: 41.24, observedAt: 1796673600000 },
      source: [ja], preset: { name: ja, version: 3 }, account: '注文画面の指値欄',
    };
    const original = structuredClone(plan);
    const view = planForDisplay(plan);
    assert.deepEqual(view, { ...original, quote: { ...original.quote, source: en } });
    assert.deepEqual(plan, original);
    language('ja');
    assert.deepEqual(planForDisplay(view), original);
  }
});

test('saved daily holds and combined replay reasons follow the selected language without recalculation', () => {
  const asOf = Date.UTC(2026, 11, 5, 23, 30);
  const inputs = { spot: [], perp: [], asOf, holdMinutes: 60, thresholdPct: 100, notional: 1000, compareNotional: 500 };
  const daily = { baseline: 15, timeZone: 'UTC', asOf, holdMinutes: 60 };
  for (const signalMode of ['threshold', 'similar', 'hourly']) {
    language('ja');
    const config = { ...inputs, signalMode, priceBasis: 'oracle' };
    const plan = { historyReason: replay(config).reason, dailyProjection: dailyProjection(daily) };
    assert.match(plan.historyReason, /期間を分けた評価/);
    assert.match(plan.dailyProjection.reason, /翌日/);
    language('en');
    const view = planForDisplay(plan);
    assert.equal(view.historyReason, replay(config).reason);
    assert.doesNotMatch(view.historyReason, /[ぁ-んァ-ヶ一-龠]/);
    assert.match(view.dailyProjection.reason, /midnight/);
    assert.equal(view.dailyProjection.baseline, 15);
    assert.equal(view.dailyProjection.current, null);
    language('ja');
    assert.deepEqual(planForDisplay(view), plan);
  }
});

test('known Phoenix settlement assumptions and history errors localize, unknown notes remain intact', () => {
  const legacy = { venue: 'phoenix', mode: 'live' };
  language('en');
  const en = planForDisplay({
    ...legacy, historyReason: 'CoinGecko の市場APIが HTTP 429 を返しました。 時間を空けて再試行してください。',
    dailyProjection: { reason: '評価できる過去の局面がないため保留' },
  });
  assert.match(en.usdAssumption, /1 USDC = 1 USD/);
  assert.equal(en.historyReason, 'CoinGecko market API returned HTTP 429. Wait a moment and try again.');
  assert.equal(en.dailyProjection.reason, 'No historical setups to evaluate');
  assert.deepEqual(planForDisplay({ venue: 'phoenix', mode: 'demo' }), { venue: 'phoenix', mode: 'demo' });
  language('ja');
  const ja = planForDisplay(en);
  assert.match(ja.usdAssumption, /1 USDC＝1 USD/);
  assert.match(ja.historyReason, /429 を返しました/);
  assert.equal(ja.dailyProjection.reason, '評価できる過去の局面がないため保留');
  language('en');
  assert.deepEqual(planForDisplay(ja), en);
  const untouched = {
    ...legacy, quote: { source: '自分の注文画面の指値欄' }, usdAssumption: '独自の為替換算',
    dailyProjection: { reason: '別の理由' },
    historyReason: '期間を分けた評価に十分な履歴がありません。 独自の記録',
  };
  assert.deepEqual(planForDisplay(untouched), untouched);
});

test('BTC and ETH pool errors saved on the live panel switch languages along with the market', async () => {
  const { loadMarket } = await import('../extension/market.js');
  for (const symbol of ['BTC', 'ETH']) {
    const errorFor = async lang => {
      language(lang);
      const now = Date.UTC(2026, 11, 5);
      const data = await loadMarket('bulk', { now, symbol, allowPerpOnly: true,
        fetcher: async url => url.includes('gecko') ? new Response('', { status: 429 }) :
          Response.json([[now - 300000, 100, 101, 99, 100, 1]]) });
      return data.historyError;
    };
    const ja = await errorFor('ja'), en = await errorFor('en');
    assert.match(en, /HTTP 429/);
    assert.equal(planForDisplay({ historyReason: ja }).historyReason, en);
    language('ja');
    assert.equal(planForDisplay({ historyReason: en }).historyReason, ja);
  }
});
