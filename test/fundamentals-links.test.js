import test from 'node:test';
import assert from 'node:assert/strict';
import { validOriginalUrl } from '../extension/fundamentals.js';
import { createArticleLinks } from '../server/fundamentals-links.js';

const date = '2026-04-02T11:00:00Z';
const headline = 'Ether developers announce new network upgrade';
const article = overrides => ({ source:'cryptobriefing', type:'story', headline,
  url:null, createdAt:date, versionAvailableAt:date, ...overrides });
const url = 'https://decrypt.co/123456/ether-developers-announce-new-network-upgrade';
const rss = (link, at = date) => new Response('<rss><channel><item><title><![CDATA[' + headline +
  ']]></title><pubDate>' + at + '</pubDate><link><![CDATA[' + link + ']]></link></item></channel></rss>');
const signal = new AbortController().signal;

test('public RSS matches use the source URL, require the same publisher and keep the input untouched', async () => {
  let now = Date.parse(date), reads = 0;
  const add = createArticleLinks(async (feed, init) => {
    reads++;
    assert.equal(init.redirect, 'manual');
    assert.equal(init.headers, undefined);
    if (feed === 'https://decrypt.co/feed') return rss(url + '?utm_source=test#feed');
    if (feed === 'https://www.theblock.co/rss.xml') return rss('https://cointelegraph.com/news/wrong-site-article');
    throw new Error('publisher offline');
  }, () => now);
  const a = article({headline:headline.toUpperCase()}), b = article({url:'https://cryptobriefing.com/original/'});
  await add([b], signal, 1000);
  assert.equal(reads, 0);
  await add([a,b], signal, 1000);
  assert.equal(a.originalUrl, url);
  assert.equal(a.url, null);
  assert.equal(b.originalUrl, undefined);
  const first = reads;
  const other = article({headline:headline + ' delay'});
  await add([other], signal, 1000);
  assert.equal(other.originalUrl, undefined);
  assert.equal(reads, first);
  now += 300_001;
  await add([article()], signal, 1000);
  assert.equal(reads, first * 2);
});

test('ambiguous, future, stale and redirected sources do not become links', async () => {
  const other = 'https://cointelegraph.com/news/another-article-permalink';
  for (const [alt, ambiguous] of [[rss(url, '2026-04-02T11:01:00Z')], [rss(url, '2025-03-01T00:00:00Z')],
    [Response.redirect(url)], [rss(url), true]]) {
    const add = createArticleLinks(async feed => {
      if (feed === 'https://decrypt.co/feed') return alt;
      if (feed === 'https://cointelegraph.com/rss' && ambiguous) return rss(other);
      return new Response('', {status:404});
    }, Date.now);
    const row = article();
    await add([row], signal, 1000);
    assert.equal(row.originalUrl, undefined);
  }
});

test('links from public directories must be direct HTTPS article paths', () => {
  assert.ok(validOriginalUrl(url));
  for (const bad of [url.replace('https:', 'http:'), url.replace('decrypt.co','decrypt.co.example.org'),
    'https://decrypt.co/', url + '?url=other', url + '#x', url + '/../../redirect', 'javascript:alert(1)'])
    assert.equal(validOriginalUrl(bad), false);
});
