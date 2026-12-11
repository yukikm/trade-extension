import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import { readCandleNews, newsSessionKey } from '../extension/candle-news.js';
import { createMarketData } from '../server/market-data.js';
import { spotSeries } from '../extension/spot-series.js';

const start = Date.UTC(2026, 0, 2), bar = { start, minutes: 15 }, end = start + 900_000;
const article = { title: 'Original', source: 'Publisher', url: 'https://publisher.example/news',
  publishedAt: end, versionAvailableAt: end };
const beta = 'https://beta.example.org';
const code = 'news_' + 'a'.repeat(43);
const api = { permissions: { contains: async () => true }, storage: { session: {
  get: async () => ({ [newsSessionKey]: { origin: beta, code } }),
} } };

test('news sends only the selected public interval and strips unverified versions and links', async () => {
  for (const origin of ['http://127.0.0.1:8787', beta]) for (const symbol of Object.keys(spotSeries)) {
    const market = spotSeries[symbol].market;
    const result = await readCandleNews(symbol, bar, { api, origin, fetcher: async (href, options) => {
      const url = new URL(href);
      assert.equal(url.pathname, (origin === beta ? '/news' : '') + '/v1/markets/' + market + '/materials');
      assert.deepEqual(Object.fromEntries(url.searchParams), { from: String(start), to: String(end + 1), knownThrough: String(end) });
      assert.equal(options.headers.Authorization, origin === beta ? 'Bearer ' + code : undefined);
      assert.equal(options.body, undefined);
      assert.equal(options.redirect, 'error');
      return Response.json({ market, knownThrough: end, coverage: 'partial', freshness: 'fresh',
        gaps: [{ from: start, to: end }], data: [article, { ...article, publishedAt: end + 1 },
          { ...article, versionAvailableAt: end + 1 }, { ...article, url: 'http://invalid.example' }] });
    } });
    assert.deepEqual(result.articles, [article]);
    assert.deepEqual(result.gaps, [{ from: start, to: end }]);
  }
  for (const [http, status] of [[429, 'limited'], [503, 'unavailable'], [401, 'unauthorized']]) {
    assert.equal((await readCandleNews('SOL', bar, { api, origin: beta, fetcher: async () => new Response('', { status: http }) })).status, status);
  }
  const noSession = { ...api, storage: { session: { get: async () => ({}) } } };
  assert.equal((await readCandleNews('SOL', bar, { api: noSession, origin: beta, fetcher: assert.fail })).status, 'unauthorized');
});

const item = (title, time, path, updated) => ({ title, source_name: 'source', type: 'news', related_coin_ids: ['solana'],
  posted_at: new Date(time).toISOString(), url: 'https://publisher.example/' + path,
  ...(updated != null && { updated_at: new Date(updated).toISOString() }) });
const readMaterials = (market, when = end) => market('materials',
  new URLSearchParams({ from: start, to: end + 1, knownThrough: when }));

test('first-seen and observed corrected headlines never replace an earlier version at the historical cutoff', async () => {
  let now = end + 1000, title = 'Original';
  const market = createMarketData({ now: () => now, fetcher: async () => Response.json([
    item(title, end, 'original', end), item('Previously corrected', end - 1000, 'edited', end + 1),
    item('Too late', end + 1, 'future'), item('Earlier', start - 1000, 'older'),
  ]) });
  const read = () => market('materials', new URLSearchParams({ from: start, to: end + 1, knownThrough: end }));
  const before = await read();
  assert.deepEqual(before.data.map(i => i.title), ['Original']);
  assert.equal(before.coverage, 'partial');
  assert.deepEqual(before.gaps, [{ from: end - 1000, to: end - 999, reason: 'headline_version_unavailable' }]);
  now += 61_000;
  title = 'Updated';
  assert.deepEqual((await read()).data.map(i => i.title), ['Original']);
});

test('a cold cache cannot backdate an undated headline even after a process restart', async () => {
  let now = end, headline = 'Old';
  const create = () => createMarketData({ now: () => now, fetcher: async () => Response.json([
    item(headline, end - 1, 'story'), item('Dated', start, 'other', start),
  ]) });
  const warm = create();
  const initial = await readMaterials(warm);
  assert.equal(initial.data[1].availabilityBasis, 'observed');
  assert.equal(initial.data[1].versionAvailableAt, end);
  now += 61_000;
  headline = 'Correction';
  assert.deepEqual((await readMaterials(warm)).data.map(n => n.title), ['Dated', 'Old']);
  const cold = create();
  const historical = await readMaterials(cold);
  assert.deepEqual(historical.data.map(n => n.title), ['Dated']);
  assert.deepEqual(historical.gaps, [{ from: end - 1, to: end, reason: 'headline_version_unavailable' }]);
  const current = await readMaterials(cold, now);
  assert.deepEqual(current.data.map(n => [n.title, n.versionAvailableAt]), [['Dated', start], ['Correction', now]]);
});

test('broken publisher revision times keep a publication gap alongside independently dated stories', async () => {
  const broken = ['invalid', new Date(start - 1).toISOString(), new Date(end + 1).toISOString()];
  const market = createMarketData({ now: () => end, fetcher: async () => Response.json([
    item('Dated', start, 'verified', start),
    ...broken.map((updated_at, i) => ({ ...item('Unverified', start + 10 + i, 'broken-' + i), updated_at })),
  ]) });
  const result = await readMaterials(market);
  assert.deepEqual(result.data.map(n => n.title), ['Dated']);
  assert.equal(result.coverage, 'partial');
  assert.deepEqual(result.gaps, [{ from: start + 10, to: start + 13, reason: 'headline_version_unavailable' }]);
});

test('a later publisher timestamp confirms an unchanged headline for the same cutoff on warm and cold reads', async () => {
  let now = end + 1000, revision;
  const create = () => createMarketData({ now: () => now, fetcher: async () => Response.json([
    item('Same headline', start, 'story', revision),
  ]) });
  const warm = create();
  assert.equal((await readMaterials(warm)).data.length, 0);
  now += 61_000;
  revision = end - 1;
  const confirmed = await readMaterials(warm);
  assert.deepEqual(confirmed.data, (await readMaterials(create())).data);
  assert.equal(confirmed.data[0].versionAvailableAt, revision);
  assert.equal(confirmed.data[0].availabilityBasis, 'publisher_revision');
  assert.deepEqual(confirmed.gaps, []);
  assert.equal((await readMaterials(warm, revision - 1)).data.length, 0);
});

test('late revision evidence cannot cross the last observation of a different headline', async () => {
  let now = end + 1000, title = 'Earlier', revision;
  const market = createMarketData({ now: () => now, fetcher: async () => Response.json([
    item(title, start, 'story', revision),
  ]) });
  await readMaterials(market);
  now += 61_000;
  await readMaterials(market);
  const lastEarlier = now;
  now += 61_000;
  title = 'Current';
  await readMaterials(market);
  now += 61_000;
  revision = lastEarlier;
  const conflicting = await readMaterials(market, revision);
  assert.deepEqual(conflicting.data.map(n => n.title), ['Earlier']);
  now += 61_000;
  revision = lastEarlier + 1;
  const supported = await readMaterials(market, revision);
  assert.deepEqual(supported.data.map(n => [n.title, n.versionAvailableAt]), [['Current', revision]]);
  assert.deepEqual((await readMaterials(market, revision - 1)).data.map(n => n.title), ['Earlier']);
});

test('all full pages sharing the inclusive start must be read before marking the boundary complete', async () => {
  for (const mode of ['short-page', 'empty-page', 'rate-limited', 'page-limit']) {
    let pages = 0;
    const market = createMarketData({ now: () => end, fetcher: async url => {
      const page = Number(url.searchParams.get('page'));
      assert.equal(page, ++pages);
      if (mode === 'rate-limited' && page === 2) return new Response('', { status: 429 });
      const count = page === 3 && mode === 'short-page' ? 1 : page === 3 && mode === 'empty-page' ? 0 : 20;
      return Response.json(Array.from({ length: count }, (_, i) => item('At start', start, page + '-' + i, start)));
    } });
    const result = await readMaterials(market);
    if (mode.endsWith('-page')) {
      assert.equal(pages, 3);
      assert.equal(result.data.length, mode === 'short-page' ? 41 : 40);
      assert.equal(result.availableRange.from, start);
      assert.deepEqual(result.gaps, []);
      assert.equal(result.coverage, 'complete');
    } else {
      assert.equal(pages, mode === 'rate-limited' ? 2 : 20);
      assert.equal(result.data.length, mode === 'rate-limited' ? 20 : 400);
      assert.equal(result.availableRange.from, start + 1);
      assert.deepEqual(result.gaps, [{ from: start, to: start + 1,
        reason: mode === 'rate-limited' ? 'rate_limited' : 'page_limit' }]);
      assert.equal(result.coverage, 'partial');
    }
  }
});

test('selected-candle panel uses explicit requests and discards previous-market replies', async () => {
  const scope = { PerpAtlasI18n: { tr: (_, en) => en } };
  vm.runInNewContext(readFileSync(new URL('../extension/click-candle-ui.js', import.meta.url), 'utf8'), scope);
  const el = (tag, css, ...children) => ({ tag, children, className: css, setAttribute() {},
    append(...more) { this.children.push(...more); }, replaceChildren(...more) { this.children = more; } });
  const note = text => el('p', '', text);
  const button = (label, click) => Object.assign(el('button', '', label), { click });
  const nodes = node => [node, ...(node.children || []).flatMap(nodes)];
  const text = node => nodes(node).filter(i => typeof i === 'string').join(' ');
  let current = 'SOL', resolve, calls = 0;
  async function select(symbol) {
    const root = el('div', '');
    const render = scope.PerpAtlasCandle.create({ symbol, el, note, button, send: async (type, payload) => {
      if (type === 'live-candle') return { ok: false };
      assert.equal(type, 'live-candle-news'); assert.equal(payload.bar, bar);
      calls++;
      return new Promise(r => { resolve = r; });
    } });
    await render(root, bar, () => symbol === current, el('button', ''));
    return { root, click: nodes(root).find(n => n.id === 'candle-news').click };
  }
  const sol = await select('SOL');
  assert.equal(calls, 0);
  const first = sol.click();
  const solRead = resolve;
  current = 'BTC';
  const btc = await select('BTC');
  const next = btc.click();
  resolve({ status: 'ok', articles: [], gaps: [], coverage: 'complete' });
  await next;
  assert.match(text(btc.root), /No relevant articles/);
  solRead({ status: 'ok', articles: [article], coverage: 'complete', gaps: [] });
  await first;
  assert.doesNotMatch(text(sol.root) + text(btc.root), /Original/);
  for (const [status, match] of [['limited', /rate limit/], ['unavailable', /Could not retrieve/]]) {
    const pending = btc.click(); resolve({ status }); await pending;
    assert.match(text(btc.root), match);
  }
});
