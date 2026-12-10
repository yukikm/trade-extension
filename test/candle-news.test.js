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

test('first-seen and observed corrected headlines never replace an earlier version at the historical cutoff', async () => {
  let now = end + 1000, title = 'Original';
  const item = (title, time, path, updated) => ({ title, source_name: 'source', type: 'news', related_coin_ids: ['solana'],
    posted_at: new Date(time).toISOString(), url: 'https://publisher.example/' + path,
    ...(updated && { updated_at: new Date(updated).toISOString() }) });
  const market = createMarketData({ now: () => now, fetcher: async () => Response.json([
    item(title, end, 'original'), item('Previously corrected', end - 1000, 'edited', end + 1),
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
