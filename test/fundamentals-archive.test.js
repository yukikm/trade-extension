import test from 'node:test';
import assert from 'node:assert/strict';
import { createArchiveHeadlines } from '../server/fundamentals-archive.js';

const from = Date.UTC(2026, 2, 1, 8, 40), through = Date.UTC(2026, 2, 8, 8, 40);
const now = () => Date.UTC(2026, 3, 20);
const gmt = ms => new Date(ms).toISOString().slice(0, 19);
const source = 'crypto.news';
const article = (slug, title, at = through, edited = at) => ({
  title: { rendered: title }, link: 'https://crypto.news/' + slug + '/',
  date_gmt: gmt(at), modified_gmt: gmt(edited),
});
const zcash = article('zcash-researchers-announce-upgrade', 'Zcash researchers announce an upgrade', from, through);
const zec = article('market-update-this-week', 'Developers introduce a new ZEC wallet');
const unrelated = article('zcash-appears-in-slug-only', 'Bitcoin miners report higher output');

async function read(page, total = 1) {
  const calls = [];
  const search = createArchiveHeadlines(async (url, init) => {
    const request = new Request(url, init);
    const index = Number(new URL(request.url).searchParams.get('page') ?? 1);
    calls.push({ request, index });
    return Response.json(page(index), { headers: { 'X-WP-TotalPages': String(total) } });
  }, now);
  const rows = await search({ asset: 'ZEC', from, through, signal: new AbortController().signal });
  return { calls, rows };
}

test('archive matches Zcash and ZEC locally, deduplicates links and returns only display fields', async () => {
  const { rows } = await read(() => [
    { ...zcash, content: { rendered: 'Private test field' } }, zec, zcash, unrelated,
    article('report-on-another-token', 'A new token named ZECX enters the market'),
    article('investors-follow-another-project', 'Investors back the Zcashier project'),
  ]);
  assert.deepEqual(rows.toSorted((a, b) => a.publishedAt - b.publishedAt), [
    { title: zcash.title.rendered, source, url: zcash.link, publishedAt: from, revisedAt: through },
    { title: zec.title.rendered, source, url: zec.link, publishedAt: through },
  ]);
});

test('reusing a day index rechecks the asset and the precise cutoff for each selection', async () => {
  const search = createArchiveHeadlines(async () => Response.json([zec, zcash, unrelated]), now);
  const query = { asset: 'ZEC', from, through, signal: new AbortController().signal };
  assert.equal((await search(query)).length, 2);
  assert.deepEqual(await search({ ...query, through: through - 1 }), []);
  assert.deepEqual((await search({ ...query, asset: 'BTC' })).map(row => row.url), [unrelated.link]);
});

test('archive drops invalid dates, out-of-range publications and edits after the cutoff', async () => {
  const { rows } = await read(() => [
    article('early-release-from-zcash', 'Zcash releases a new wallet', from - 1000),
    article('late-release-from-zcash', 'Zcash releases a new wallet', through + 1000),
    article('news-edited-after-selection', 'Zcash announces an upgrade', from, through + 1000),
    article('inconsistent-edit-time-for-post', 'Zcash rolls out an upgrade', through, from),
    { ...zcash, date_gmt: '2026-02-30T12:00:00' },
    { ...zec, modified_gmt: 'invalid' },
  ]);
  assert.deepEqual(rows, []);
});

test('archive accepts direct HTTPS links on the exact publisher host only', async () => {
  const { rows } = await read(() => [
    'https://crypto.news.example.com/zcash-upgrade-announced/',
    'https://crypto.news@elsewhere.example/zcash-upgrade-announced/',
    'https://unchainedcrypto.com/zcash-upgrade-announced/',
    'http://crypto.news/zcash-upgrade-announced/',
    'https://crypto.news/', 'https://crypto.news/redirect/?to=elsewhere', 'javascript:alert(1)',
  ].map(link => ({ ...zcash, link })));
  assert.deepEqual(rows, []);
});

test('archive pages share only UTC days with the publisher and stop at the declared page count', async () => {
  const { calls, rows } = await read(index => index === 2 ? [zcash] : Array(100).fill(unrelated), 2);
  assert.deepEqual(calls.map(call => call.index), [1, 2]);
  assert.deepEqual(rows.map(row => row.url), [zcash.link]);
  for (const { request } of calls) {
    const url = new URL(request.url);
    assert.equal(url.origin + url.pathname, 'https://crypto.news/wp-json/wp/v2/posts');
    assert.equal(url.username + url.password + url.hash, '');
    assert.equal(request.method, 'GET');
    assert.equal(request.credentials, 'omit');
    assert.equal(request.redirect, 'manual');
    assert.equal(request.body, null);
    for (const header of ['authorization','cookie','x-api-key','x-cg-pro-api-key','x-cg-demo-api-key','cf-connecting-ip','origin','referer'])
      assert.equal(request.headers.get(header), null);
    const params = url.searchParams;
    assert.equal(params.get('per_page'), '100');
    const fields = params.get('_fields').split(',');
    for (const key of ['title', 'link', 'date_gmt', 'modified_gmt']) assert.ok(fields.includes(key));
    const utc = field => Date.parse(params.get(field).replace(/Z?$/, 'Z'));
    assert.equal(utc('after'), Date.UTC(2026, 2, 1));
    assert.equal(utc('before'), Date.UTC(2026, 2, 9));
    const outbound = JSON.stringify([Object.fromEntries(params), Object.fromEntries(request.headers)]);
    assert.doesNotMatch(outbound, /zec|zcash|08:40|bearer/i);
    for (const value of [from, through, from / 1000, through / 1000]) assert.ok(!outbound.includes(String(value)));
  }
});

test('archive bounds the number of requests even for a very large published page count', async () => {
  const { calls } = await read(() => Array(100).fill(unrelated), 999);
  assert.deepEqual(calls.map(call => call.index), [1, 2, 3, 4, 5, 6, 7, 8]);
});
