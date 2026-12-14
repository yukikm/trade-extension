// Fetch fixed public indexes. Never pass a query, article, account, API key
// or selected timestamp to a publisher. Only the publisher's own URLs qualify.
import { articleText, validOriginalUrl } from '../extension/fundamentals.js';

const feeds = [
  'https://decrypt.co/feed',
  'https://cointelegraph.com/rss',
  'https://www.theblock.co/rss.xml',
  'https://crypto.news/feed/',
];
const unchained = 'https://unchainedcrypto.com/';
const day = 86_400_000;

async function readXML(fetcher, url, signal) {
  const response = await fetcher(url, { method:'GET', credentials:'omit', redirect:'manual',
    cache:'no-store', referrerPolicy:'no-referrer', signal });
  if (response.status !== 200 || response.headers.has('content-range')) return '';
  const decoder = new TextDecoder('utf-8', {fatal:true});
  let xml = '', size = 0;
  for await (const chunk of response.body) {
    if ((size += chunk.byteLength) > 786_432) return '';
    xml += decoder.decode(chunk, {stream:true});
  }
  return xml + decoder.decode();
}

// Only read plain text fields. No XML entity resolution or embedded markup.
function field(block, tag) {
  const value = block.split('<' + tag + '>')[1]?.split('</' + tag + '>')[0]?.trim();
  return value?.replace(/^<!\[CDATA\[([^]*)\]\]>$/, '$1') ?? '';
}

function titleKey(value) {
  return value.normalize('NFKC').toLowerCase().replace(/[‘’]/g, "'").replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-').replace(/\s+/g, ' ').trim();
}

async function rss(read, feed) {
  const origin = new URL(feed).origin;
  const rows = [];
  for (const [,item] of (await read(feed)).matchAll(/<item>([^]*?)<\/item>/g)) {
    const url = field(item, 'link').split(/[?#]/)[0];
    if (!validOriginalUrl(url) || !url.startsWith(origin + '/')) continue;
    const title = titleKey(articleText(field(item, 'title')));
    const time = Date.parse(field(item, 'pubDate'));
    if (title && Number.isFinite(time)) rows.push({key:title, time, url});
  }
  return rows;
}

async function sitemap(read) {
  const index = await read(unchained + 'sitemap_index.xml');
  // Never follow a URL supplied by an XML document. Select the newest post
  // number and build the request at the same, fixed publisher origin.
  const numbers = [...index.matchAll(/<loc>https:\/\/unchainedcrypto\.com\/post-sitemap(\d{1,5})\.xml<\/loc>/g)];
  if (!numbers.length) return [];
  const latest = Math.max(...numbers.map(m => Number(m[1])));
  const page = await read(unchained + 'post-sitemap' + latest + '.xml');
  const rows = [];
  for (const [,entry] of page.matchAll(/<url>([^]*?)<\/url>/g)) {
    const url = field(entry, 'loc');
    if (!url.startsWith(unchained) || !validOriginalUrl(url)) continue;
    const time = Date.parse(field(entry, 'lastmod'));
    const key = url.slice(unchained.length).replace(/\/$/, '');
    if (Number.isFinite(time)) rows.push({key, time, url});
  }
  return rows;
}

export function createArticleLinks(fetcher, now) {
  // One short-lived public directory per collection instance. No user search
  // result, licensed article text or association between users is cached.
  let directory, until = 0;
  async function load(signal) {
    const read = url => readXML(fetcher, url, signal);
    const sources = await Promise.allSettled([sitemap(read), ...feeds.map(feed => rss(read, feed))]);
    const index = new Map();
    for (const source of sources) {
      if (source.status !== 'fulfilled') continue;
      for (const {key, time, url} of source.value) {
        if (!index.has(key)) index.set(key, []);
        index.get(key).push({time, url});
      }
    }
    return index;
  }
  return async function addLinks(versions, signal, timeout) {
    const missing = versions.filter(v => v.source === 'cryptobriefing' && !v.url && v.headline.length >= 25);
    if (!missing.length || timeout <= 0) return;
    if (!directory || now() >= until) {
      until = now() + 300_000;
      directory = load(AbortSignal.any([signal, AbortSignal.timeout(Math.min(2500, timeout))]));
    }
    const index = await directory;
    signal.throwIfAborted();
    for (const item of missing) {
      const title = titleKey(item.headline);
      const slug = title.replace(/['"]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      const candidates = [...(index.get(title) ?? [])];
      // Unchained publishes the full title as a slug. Require a long, exact
      // match to a real sitemap entry, never navigate to a guessed address.
      if (/^[\x20-\x7e]+$/.test(title) && slug.split('-').length >= 5)
        candidates.push(...(index.get(slug) ?? []));
      const created = Date.parse(item.createdAt), cutoff = Date.parse(item.versionAvailableAt);
      const links = new Set(candidates.filter(row => row.time <= cutoff &&
        Math.abs(row.time - created) <= 3 * day).map(row => row.url));
      if (links.size === 1) item.originalUrl = [...links][0];
    }
  };
}
