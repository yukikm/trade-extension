import test from 'node:test';
import assert from 'node:assert/strict';
import { createMarketServer } from '../server/market-api.js';

const step = 300_000;
const from = Date.UTC(2026, 11, 4);
const to = from + 2 * step;
const path = '/v1/markets/orca-sol-usdc/';
const bars = (knownThrough = to) =>
  path + 'bars?' + new URLSearchParams({ from, to, knownThrough, quote: 'USD', intervalMs: step });
const row = (start, close = 102, volume = 2) => [start / 1000, 100, 104, 98, close, volume];
const response = (payload) => Response.json(payload);
const candles = (...rows) => response({ data: { attributes: { ohlcv_list: rows } } });
async function server(t, options) {
  const api = createMarketServer({ now: () => to + 100, proKey: 'test-key', ...options });
  await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => api.close(resolve)));
  return (route, init) => fetch('http://127.0.0.1:' + api.address().port + route, init);
}
const jsonPost = (body) => ({
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify(body),
});

test('the generic CoinGecko key uses the Pro API and explicit plan keys take precedence', async (t) => {
  const names = ['COINGECKO_PRO_API_KEY', 'COINGECKO_DEMO_API_KEY', 'COINGECKO_API_KEY'];
  const saved = names.map((name) => process.env[name]);
  t.after(() => {
    names.forEach((name, i) => {
      if (saved[i] === undefined) delete process.env[name];
      else process.env[name] = saved[i];
    });
  });
  for (const name of names) delete process.env[name];
  process.env.COINGECKO_API_KEY = 'generic-key';
  for (const [name, value, host, header] of [
    ['COINGECKO_API_KEY', 'generic-key', 'pro-api.coingecko.com', 'x-cg-pro-api-key'],
    ['COINGECKO_DEMO_API_KEY', 'demo-key', 'api.coingecko.com', 'x-cg-demo-api-key'],
    ['COINGECKO_PRO_API_KEY', 'pro-key', 'pro-api.coingecko.com', 'x-cg-pro-api-key'],
  ]) {
    process.env[name] = value;
    let observed;
    const api = createMarketServer({
      fetcher: async (url, options) => {
        observed = [url.hostname, options.headers];
        return response([
          { id: 'solana', current_price: 99, total_volume: 1, last_updated: new Date(0).toISOString() },
        ]);
      },
    });
    await new Promise((resolve) => api.listen(0, '127.0.0.1', resolve));
    try {
      const result = await fetch('http://127.0.0.1:' + api.address().port + path + 'snapshot?quote=USD');
      assert.equal(result.status, 200);
      assert.deepEqual(observed, [host, { [header]: value }]);
    } finally {
      await new Promise((resolve) => api.close(resolve));
    }
  }
});

test('market API validates fields, duplicate arguments, boundaries and caller origin before upstream calls', async (t) => {
  const request = await server(t, { fetcher: () => assert.fail('should not call upstream') });
  for (const [route, status, code] of [
    [bars() + '&account=abc', 400, 'invalid_request'],
    [bars() + '&from=2', 400, 'invalid_request'],
    [bars().replace('USD', 'EUR'), 422, 'unsupported_series'],
    [bars().replace('intervalMs=300000', 'intervalMs=60000'), 422, 'unsupported_series'],
    [bars().replace('from=' + from, 'from=' + (from - 999 * step)), 400, 'invalid_request'],
    [bars().replace('from=' + from, 'from=' + (from + 1)), 400, 'invalid_request'],
    [bars(to + 101), 400, 'invalid_request'],
    [bars().replace('orca-sol-usdc', 'fake'), 404, 'unknown_market'],
  ]) {
    const result = await request(route);
    assert.equal(result.status, status);
    assert.equal((await result.json()).code, code);
  }
  assert.equal((await request(bars(), { headers: { origin: 'https://example.com' } })).status, 403);
});

test('concurrent cutoffs share a fetch, preserve zero volume, and exclude later bars', async (t) => {
  let count = 0;
  const request = await server(t, {
    fetcher: async (url, options) => {
      count++;
      assert.equal(url.host, 'pro-api.coingecko.com');
      assert.equal(url.searchParams.get('before_timestamp'), String(to / 1000 - 1));
      assert.equal(options.headers['x-cg-pro-api-key'], 'test-key');
      assert.equal(options.redirect, 'error');
      await new Promise((resolve) => setTimeout(resolve, 15));
      return candles(row(from, 99, 0), row(from + step));
    },
  });
  const [early, late] = await Promise.all(
    [bars(from + step), bars()].map(async (route) => (await request(route)).json())
  );
  assert.equal(count, 1);
  assert.equal(early.coverage, 'partial');
  assert.equal(early.data[0].volume, '0');
  assert.equal(early.data[0].availabilityBasis, 'assumed');
  assert.deepEqual(early.gaps, [{ from: from + step, to, reason: 'version_unavailable' }]);
  assert.equal(late.coverage, 'complete');
  assert.deepEqual(
    late.data.map((x) => x.startAt),
    [from, from + step]
  );
});

test('refresh preserves historical revision and excludes a later correction at earlier cutoff', async (t) => {
  let clock = to + 100,
    changed = false;
  const request = await server(t, {
    now: () => clock,
    fetcher: async () => candles(row(from, changed ? 103 : 99), row(from + step)),
  });
  await request(bars());
  changed = true;
  clock += 61000;
  const historical = await (await request(bars(clock - 1))).json();
  const current = await (await request(bars(clock))).json();
  assert.deepEqual(
    historical.data.filter((x) => x.startAt === from).map((x) => x.close),
    ['99']
  );
  const correction = current.data.find((x) => x.revision === 'r2');
  assert.equal(correction.close, '103');
  assert.equal(correction.availabilityBasis, 'observed');
  assert.equal(correction.availableAt, clock);
});

test('invalid or conflicting bars stay gaps and a later 429 serves the last success with original times', async (t) => {
  let clock = to + 100,
    limited = false;
  const request = await server(t, {
    now: () => clock,
    fetcher: async () =>
      limited
        ? new Response(null, { status: 429, headers: { 'retry-after': '90' } })
        : candles(row(from), row(from + step, 99), row(from + step, 102)),
  });
  const old = await (await request(bars())).json();
  limited = true;
  clock += 62_000;
  const stale = await (await request(bars())).json();
  assert.equal(stale.freshness, 'stale');
  assert.equal(stale.failureReason, 'rate_limited');
  assert.equal(stale.coverage, 'partial');
  assert.equal(old.fetchedAt, stale.fetchedAt);
  assert.equal(old.expiresAt, stale.expiresAt);
  assert.deepEqual(stale.gaps, [{ from: from + step, to, reason: 'conflicting_revision' }]);
  const miss = await request(bars().replace('from=' + from, 'from=' + (from - step)));
  assert.equal(miss.status, 429);
  assert.equal(miss.headers.get('retry-after'), '90');
  assert.equal((await miss.json()).lastSuccessAt, null);
});

test('bars collect shorter upstream pages and mark ranges after timeout', async (t) => {
  let n = 0;
  const request = await server(t, {
    fetcher: async () => {
      n++;
      if (n === 1) return candles(row(from + step));
      throw new DOMException('test', 'TimeoutError');
    },
  });
  const body = await (await request(bars())).json();
  assert.equal(n, 2);
  assert.equal(body.coverage, 'partial');
  assert.equal(body.data.length, 1);
  assert.deepEqual(body.gaps, [{ from, to: from + step, reason: 'source_timeout' }]);
});

test('snapshot distinguishes coin aggregate from a specific perp; news filters symbol, links and publication time', async (t) => {
  const article = (when, title, extra = {}) => ({
    related_coin_ids: ['solana'],
    type: 'news',
    posted_at: new Date(when).toISOString(),
    source_name: 'Publisher',
    title,
    url: 'https://example.org/' + title,
    ...extra,
  });
  const request = await server(t, {
    fetcher: async (url) => {
      if (url.pathname.endsWith('/news'))
        return response([
          article(from - 1, 'older'),
          article(from + step, 'included'),
          article(from + step + 1, 'future'),
          article(from, 'unrelated', { related_coin_ids: ['bitcoin'] }),
          article(from, 'bad', { url: 'javascript:alert(1)' }),
        ]);
      return response([
        {
          id: 'solana',
          current_price: 1e-7,
          total_volume: 3000000000,
          last_updated: new Date(to).toISOString(),
        },
      ]);
    },
  });
  const snap = await (await request(path + 'snapshot?quote=USD')).json();
  assert.deepEqual(
    snap.data.map((x) => x.value),
    ['0.0000001', '3000000000']
  );
  assert.equal(snap.gaps[0].reason, 'contract_unmapped');
  const args = new URLSearchParams({ from, to: from + step + 1, knownThrough: from + step });
  const news = await (await request(path + 'materials?' + args)).json();
  assert.equal(news.coverage, 'complete');
  assert.deepEqual(
    news.data.map((x) => x.title),
    ['included']
  );
});

test('commentary is opt-in, rejects unknown metrics and only returns evidence present in the request', async (t) => {
  const input = {
    market: 'orca-sol-usdc',
    asOf: to,
    metrics: { spotReturnPct: '0.43', baselineBarCount: 12 },
  };
  const disabled = await server(t, { commentaryEnabled: false, fetcher: () => assert.fail('disabled') });
  assert.equal(
    (await (await disabled('/v1/commentaries', jsonPost(input))).json()).code,
    'commentary_disabled'
  );
  let count = 0;
  const prompts = [];
  const request = await server(t, {
    commentaryEnabled: true,
    modelKey: 'test-model-key',
    fetcher: async (url, opts) => {
      assert.equal(url, 'https://api.openai.com/v1/chat/completions');
      assert.equal(opts.headers.authorization, 'Bearer test-model-key');
      const { messages } = JSON.parse(opts.body);
      prompts.push(messages[0].content);
      const passed = JSON.parse(messages[1].content);
      assert.deepEqual(passed, input);
      count++;
      const evidence = count === 1 ? ['arbitrary'] : ['spotReturnPct'];
      return response({
        choices: [{ message: { content: JSON.stringify({ text: '現物価格は上昇しました。', evidence }) } }],
      });
    },
  });
  assert.equal(
    (await request('/v1/commentaries', jsonPost({ ...input, metrics: { ...input.metrics, orderId: 1 } })))
      .status,
    400
  );
  assert.equal(count, 0);
  assert.equal((await request('/v1/commentaries', jsonPost(input))).status, 503);
  const ok = await request('/v1/commentaries', jsonPost(input));
  assert.equal(ok.status, 200);
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.deepEqual((await ok.json()).evidence, ['spotReturnPct']);
  for (const language of ['en', 'en, arbitrary']) {
    const post = jsonPost(input);
    post.headers['accept-language'] = language;
    assert.equal((await request('/v1/commentaries', post)).status, 200);
  }
  assert.match(prompts[2], /in English/);
  assert.match(prompts[1], /日本語/);
  assert.equal(prompts[3], prompts[1]);
});
