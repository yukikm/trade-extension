import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { convertV4MiniflareOptions, Miniflare, Response as EdgeResponse } from 'miniflare';
import { betaExtensionOrigin } from '../scripts/beta-identity.js';
import { selectEvidence, validPage } from '../extension/fundamentals.js';
import { openLocalCollection, startFundamentalsCollection } from '../server/fundamentals-local.js';
import { readFundamentalsLicense } from '../server/fundamentals-collection.js';

const minute = 60_000, hour = minute * 60;
const at = Date.UTC(2026,0,1,9,40);
const iso = ms => new Date(ms).toISOString();
const license = {
  scope: 'local', id: 'fixture', holder: 'test', verifiedAt: 1, expiresAt: Date.UTC(2100,0),
  rights: ['fetch','process','store','cache','display','externalAI','translate','derivatives','retention'],
  deliveryVerified: true, correctionsVerified: true, deletionsVerified: true,
  delayMs: 0, retentionMs: 48 * hour, deletionMs: minute, requestsPerDay: 7200,
  requestMicros: 1, dailyMicros: 7200, searchLimit: 30,
};
const environment = overrides => ({
  FUNDAMENTALS_SEARCH: '1', FUNDAMENTALS_AI: '1',
  FUNDAMENTALS_LICENSE: JSON.stringify({ ...license, ...overrides }),
  APCA_API_KEY_ID: 'offline-id', APCA_API_SECRET_KEY: 'offline-key',
});
const story = {
  id: 24899683, symbols: ['SOLUSD','ETHUSD'], source: 'benzinga',
  url: 'https://www.benzinga.com/crypto/fixture?utm_source=test',
  created_at: iso(at - minute), updated_at: '2026-01-01T09:39:58.123456789Z',
  headline: '<b>Solana</b> adopted for payments',
  summary: 'The company said it will use the network for payments for all of its merchants in the United States.',
};
const page = (news = [], next_page_token = null) => Response.json({ news, next_page_token });
const input = { version: 1, asset: 'SOL', bucketEnd: at + 80 * minute, hours: 25 };
const view = (result, time) => {
  const end = Math.floor(time / 300_000) * 300_000;
  return selectEvidence({ asset: 'SOL', start: end - 300_000, end, time }, result);
};
function setup(t, { path = ':memory:', config, feed = () => page() } = {}) {
  let clock = at;
  const env = environment(config), calls = [];
  const options = { now: () => clock, fetcher(url, init) {
    calls.push({ url, init });
    return feed(calls.length);
  } };
  let collection = openLocalCollection(env, path, options);
  t.after(() => collection.close());
  return {
    calls, env,
    poll(time, next) { clock = time; if (next) feed = next; return collection.poll(); },
    search(query = input) { return collection.search(query); },
    restart() { collection.close(); collection = openLocalCollection(env, path, options); },
  };
}

test('collection is disabled without explicit delivery, distribution, deletion, retention and cost attestations', async t => {
  for (const config of [{ deliveryVerified: false }, { correctionsVerified: false }, { deletionsVerified: false },
    { retentionMs: 0 }, { deletionMs: 1 }, { rights: ['fetch'] }, { scope: 'invite' }, { dailyMicros: 7199 },
    { requestsPerDay: 7199 }, { verifiedAt: at + 1 }, { expiresAt: at }, { id: '' }, { holder: '' }]) {
    const c = setup(t, { config });
    assert.equal(await c.poll(at), false);
    assert.equal(c.calls.length, 0);
    assert.throws(() => c.search(), { status: 403 });
  }
  const env = environment();
  assert.equal(readFundamentalsLicense(env, 'local', at).ai, true);
  assert.equal(readFundamentalsLicense(env, 'local', at).searchLimit, 12);
  delete env.FUNDAMENTALS_AI;
  assert.equal(readFundamentalsLicense(env, 'local', at).ai, false);
  delete env.FUNDAMENTALS_SEARCH;
  assert.equal(readFundamentalsLicense(env, 'local', at), null);
});

test('fixed pagination, precise timestamps, earliest validated observation and language/topic exclusions', async t => {
  const c = setup(t);
  assert.ok(await c.poll(at, n => n === 1 ? page([story], 'token&=') : page([story,
    { ...story, id: '2', headline: 'Solanaの決済が利用可能になりました。', summary: '利用を開始しました。' },
    { ...story, id: '3', url: 'https://benzinga.com@evil.example/abc' },
    { ...story, id: '4', source: 'other' },
  ])));
  assert.ok(await c.poll(at + minute, () => page([story])));
  const { url, init } = c.calls[0];
  const target = new URL(url);
  assert.equal(target.origin + target.pathname, 'https://data.alpaca.markets/v1beta1/news');
  assert.deepEqual(Object.fromEntries(target.searchParams), { symbols: 'BTCUSD,ETHUSD,SOLUSD', limit: '50',
    sort: 'asc', include_content: 'false', start: iso(at - hour), end: iso(at) });
  assert.equal(init.credentials, 'omit');
  assert.equal(init.redirect, 'manual');
  assert.equal(init.headers['APCA-API-SECRET-KEY'], 'offline-key');
  assert.equal(new URL(c.calls[1].url).searchParams.get('page_token'), 'token&=');
  const result = c.search();
  assert.equal(result.versions.length, 1);
  const [v] = result.versions;
  assert.equal(v.observedAt, iso(at));
  assert.equal(v.versionAvailableAt, v.observedAt);
  assert.equal(v.updatedAt, story.updated_at);
  assert.equal(v.headline, 'Solana adopted for payments');
  assert.equal(v.url, story.url.split('?')[0]);
  assert.deepEqual(result.exclusions.map(row => row.detail), ['language','version','source']);
  assert.equal(c.search({ ...input, asset: 'ETH' }).exclusions[0].detail, 'topic');
  assert.equal(view(result, at - 1).articles.length, 0);
  assert.equal(view(result, at).articles.length, 1);
  assert.equal(c.calls.length, 3);
});

test('foreign publishers are out of scope even when a correction has no summary', async t => {
  const c = setup(t);
  const foreign = { ...story, source: 'reuters', url: 'https://www.reuters.com/technology/solana-payments/' };
  assert.ok(await c.poll(at, () => page([story, { ...foreign, id: '2' }])));
  assert.ok(await c.poll(at + minute, () => page([{ ...foreign, updated_at: iso(at + 1), summary: null }])));
  const result = c.search();
  assert.deepEqual(result.exclusions, [
    { articleId: '2', knownAt: iso(at), reason: 'out_of_scope', detail: 'source' },
    { articleId: String(story.id), knownAt: iso(at + minute), reason: 'out_of_scope', detail: 'source' },
  ]);
  assert.equal(view(result, at).articles.length, 1);
  const current = view(result, at + minute);
  assert.equal(current.articles.length, 0);
  assert.equal(current.unverified, 0);
  assert.equal(current.excluded.source, 2);
});

test('changing only the contract holder purges the archive and restarts coverage', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const path = join(dir, 'private/history.db');
  const c = setup(t, { path });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.ok(await c.poll(at, () => page([story])));
  assert.ok(readFileSync(path).includes(story.summary));
  c.env.FUNDAMENTALS_LICENSE = environment({ holder: 'replacement' }).FUNDAMENTALS_LICENSE;
  c.restart();
  const result = c.search();
  assert.deepEqual(result.versions, []);
  assert.deepEqual(result.coveredIntervals, []);
  assert.equal(readFileSync(path).includes(story.summary), false);
  assert.ok(await c.poll(at + minute));
  assert.equal(c.search().versions[0].observedAt, iso(at + minute));
});

test('tag retirement survives a restart, including loss of all tags followed by re-registration', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const path = join(dir, 'private/history.db');
  const c = setup(t, { path });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const update = (m, symbols) => c.poll(at + m * minute,
    () => page([{ ...story, symbols, updated_at: iso(at + m * minute - 1) }]));
  assert.ok(await update(0, ['SOLUSD']));
  c.restart();
  assert.ok(await update(40, ['ETHUSD']));
  assert.ok(await update(55, ['SOLUSD']));
  assert.ok(await update(56, []));
  assert.ok(await update(57, ['SOLUSD']));
  const result = c.search();
  assert.equal(view(result, at + 23 * minute).articles[0].ref, 'F1');
  assert.equal(view(result, at + 50 * minute).articles.length, 0);
  assert.equal(view(result, at + 55 * minute).articles.length, 1);
  assert.equal(view(result, at + 56 * minute).articles.length, 0);
  assert.equal(view(result, at + 57 * minute).articles.length, 1);
  assert.equal(new Set(result.versions.map(v => v.versionHash)).size, 3);
  c.env.FUNDAMENTALS_DELETIONS = '["24899683"]';
  assert.equal(c.search().versions.length, 0);
  assert.ok(c.search().gaps.some(g => g.reason === 'deleted'));
  assert.ok(await update(58, ['SOLUSD']));
  assert.equal(c.search().versions.length, 0);
  assert.equal(readFileSync(path).includes(story.summary), false);
});

test('clock rollback, failed/empty rounds, delays and retention are permanent evidence boundaries', async t => {
  const c = setup(t, { config: { retentionMs: 5 * minute } });
  assert.ok(await c.poll(at, () => page([story])));
  assert.ok(await c.poll(at + minute, () => page()));
  assert.equal(await c.poll(at + 2 * minute, () => new Response('', { status: 503 })), false);
  assert.ok(await c.poll(at + 3 * minute, () => page()));
  assert.equal(await c.poll(at + 2 * minute), false);
  assert.ok(await c.poll(at + 4 * minute));
  assert.deepEqual(c.search().coveredIntervals.map(g => [g.from,g.to]), [
    [at, at + minute + 1], [at + 3 * minute, at + 3 * minute + 1], [at + 4 * minute, at + 4 * minute + 1],
  ]);
  assert.ok(await c.poll(at + 6 * minute));
  assert.equal(c.search().versions.length, 0);
  assert.ok(await c.poll(at + 7 * minute));
  const cut = at + 6 * minute + 123;
  assert.equal(c.search({ ...input, bucketEnd: cut }).coveredIntervals.at(-1).to, cut + 1);

  const delayed = setup(t, { config: { delayMs: 15 * minute } });
  assert.ok(await delayed.poll(at));
  assert.equal(new URL(delayed.calls[0].url).searchParams.get('end'), iso(at - 15 * minute));
  assert.deepEqual(delayed.search().coveredIntervals, []);
  assert.ok(await delayed.poll(at + 15 * minute));
  assert.equal(delayed.search().coveredIntervals.at(-1).to, at + 1);
});

test('failed pagination never publishes partial versions, and 429 persists through restart', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'feed-'));
  const path = join(dir, 'private/history.db');
  const c = setup(t, { path });
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  assert.equal(await c.poll(at, () => page([story], 'same')), false);
  assert.equal(c.calls.length, 2);
  assert.equal(await c.poll(at + minute, n => page([story], String(n))), false);
  assert.equal(c.calls.length, 7);
  assert.equal(await c.poll(at + 2 * minute, () => page([{ ...story, created_at: 'invalid' }])), false);
  assert.equal(await c.poll(at + 3 * minute, () => new Response(null, { status: 429, headers: { 'Retry-After':'120' } })), false);
  c.restart();
  assert.equal(await c.poll(at + 4 * minute, () => page()), false);
  assert.equal(c.calls.length, 9);
  assert.equal(c.search().versions.length, 0);
  assert.deepEqual(c.search().coveredIntervals, []);
  assert.ok(await c.poll(at + 5 * minute));
  await c.poll(at + 6 * minute, () => page([story]));
  assert.ok(readFileSync(path).includes(story.summary));
  startFundamentalsCollection({}, path).close();
  assert.equal(readFileSync(path).includes(story.summary), false);
});

test('scheduled Worker collection and search share observed versions over a private SQLite DO', async t => {
  const cfg = JSON.parse(readFileSync(new URL('../server/worker/wrangler.jsonc', import.meta.url)));
  const { outputFiles } = await build({ entryPoints: ['server/worker/index.js'], write: false, bundle: true,
    format: 'esm', platform: 'neutral', external: ['cloudflare:*', 'node:*'] });
  const user = randomUUID(), code = 's'.repeat(43);
  const hash = createHash('sha256').update(code).digest('hex');
  const requests = [];
  const mf = new Miniflare(convertV4MiniflareOptions({
    modules: true, script: outputFiles[0].text, cf: false,
    compatibilityDate: cfg.compatibility_date, compatibilityFlags: cfg.compatibility_flags,
    durableObjects: Object.fromEntries(cfg.durable_objects.bindings.map(b => [b.name, { className: b.class_name, useSQLite: true }])),
    bindings: { ...environment({ scope: 'invite' }), FUNDAMENTALS_INVITE_HASHES: JSON.stringify([{ user, hash }]) },
    async outboundService(req) {
      requests.push(req.url);
      const ts = Date.parse(new URL(req.url).searchParams.get('end'));
      return EdgeResponse.json({ news: [{ ...story, created_at: iso(ts - 1), updated_at: iso(ts - 1) }], next_page_token: null });
    },
  }));
  t.after(() => mf.dispose());
  const worker = await mf.getWorker();
  assert.equal((await worker.scheduled()).outcome, 'ok');
  const send = async (path, body, token) => {
    const result = await mf.dispatchFetch('https://test.example/v2/fundamentals/' + path, {
      method: 'POST', body: JSON.stringify(body), headers: { origin: betaExtensionOrigin, 'content-type': 'application/json',
        ...(token ? { authorization: 'Bearer ' + token } : {}) },
    });
    assert.equal(result.status, 200);
    return result.json();
  };
  const { token } = await send('pair', { code });
  const query = { ...input, bucketEnd: Math.ceil(Date.now() / hour) * hour };
  const result = await send('search', query, token);
  assert.equal(requests.length, 1);
  assert.ok(validPage(query, result));
  assert.equal(result.versions[0]?.articleId, String(story.id));
});

test('ambiguous, incomplete and reversed corrections stop use of prior text at their first observation', async t => {
  const c = setup(t);
  assert.ok(await c.poll(at, () => page([story])));
  assert.ok(await c.poll(at + minute, () => page([{ ...story, updated_at: iso(at + 100), summary: '' }])));
  assert.ok(await c.poll(at + 2 * minute, () => page([{ ...story, updated_at: iso(at + 50) }])));
  assert.ok(await c.poll(at + 3 * minute, () => page([{ ...story, updated_at: iso(at + 500) },
    { ...story, updated_at: iso(at + 501) }])));
  const result = c.search();
  assert.equal(result.exclusions.length, 3);
  assert.equal(view(result, at + minute - 1).articles.length, 1);
  for (let i = 1; i <= 3; i++) {
    const selection = view(result, at + i * minute);
    assert.equal(selection.articles.length, 0);
    assert.equal(selection.unverified, 1);
  }
});

test('commit uses completion time, and expiry or revocation during pagination discards the entire round', async t => {
  let clock = at;
  const env = environment();
  const c = openLocalCollection(env, ':memory:', { now: () => clock, fetcher() {
    clock += 100;
    if (clock > at + minute) env.FUNDAMENTALS_SEARCH = '0';
    return page([story]);
  } });
  t.after(() => c.close());
  assert.ok(await c.poll());
  assert.equal(c.search(input).versions[0].observedAt, iso(at + 100));
  clock = at + minute;
  assert.equal(await c.poll(), false);
  assert.throws(() => c.search(input), { status: 403 });
  env.FUNDAMENTALS_SEARCH = '1';
  assert.equal(c.search(input).versions.length, 0);
});
