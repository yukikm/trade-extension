// Only the UTC date range goes to this publisher. Match symbols locally.
// Article text and URLs stay outside AI requests. For candles and trades the
// shared selector derives fixed topic labels and dates from this index.
import { articleText, mentions, parseInstant, validArchiveHeadline } from '../extension/fundamentals.js';
import { readPage } from './fundamentals-json.js';

const day = 86_400_000;
const midnight = ms => new Date(ms).toISOString().slice(0, 10) + 'T00:00:00';
const gmt = text => typeof text === 'string' && text.length === 19 && parseInstant(text + 'Z')?.time;

function headline(row) {
  const publishedAt = gmt(row?.date_gmt), modified = gmt(row?.modified_gmt);
  // A scheduled post can have its last draft edit before publication.
  if (!publishedAt || !modified || modified < publishedAt - day) return null;
  const title = articleText(row.title?.rendered);
  if (/\b(?:sponsored|presale|promo code|press release|advertorial)\b/i.test(title)) return null;
  const item = { title, source:'crypto.news', url:row.link, publishedAt,
    ...(modified > publishedAt && { revisedAt:modified }) };
  return validArchiveHeadline(item, 0, Number.MAX_SAFE_INTEGER) ? item : null;
}

export function createArchiveHeadlines(fetcher, now = Date.now) {
  // Only retain the last public date index briefly. No symbol, derived
  // selection, or other caller data is shared between operations.
  let recent;
  async function load(after, before, signal) {
    async function page(number) {
      const url = new URL('https://crypto.news/wp-json/wp/v2/posts');
      url.search = new URLSearchParams({ after, before, per_page:'100', page:String(number),
        _fields:'title,link,date_gmt,modified_gmt' });
      const response = await fetcher(url.href, { method:'GET', credentials:'omit', redirect:'manual',
        cache:'no-store', referrerPolicy:'no-referrer', signal });
      const rows = await readPage(response, 262_144);
      if (!Array.isArray(rows) || rows.length > 100) throw Error('Invalid archive page');
      return { pages:Number(response.headers.get('x-wp-totalpages')), rows:rows.map(headline).filter(Boolean) };
    }
    const first = await page(1);
    const count = Number.isSafeInteger(first.pages) ? Math.min(8, first.pages) : 1;
    const pages = await Promise.allSettled(Array.from({length:count - 1}, (_, i) => page(i + 2)));
    const rows = [...first.rows];
    for (const result of pages) if (result.status === 'fulfilled') rows.push(...result.value.rows);
    if (pages.every(p => p.status === 'fulfilled')) recent = { after, before, rows, until:now() + 300_000 };
    return rows;
  }

  return async ({asset, from, through, bucketEnd = through, signal}) => {
    const after = midnight(from), before = midnight(through + day);
    const rows = recent && recent.after === after && recent.before === before && now() < recent.until ?
      recent.rows : await load(after, before, AbortSignal.any([signal, AbortSignal.timeout(5500)]));
    signal.throwIfAborted();
    const unique = new Map();
    for (const item of rows) {
      const prior = unique.get(item.url);
      if (prior === null || (prior && (prior.publishedAt !== item.publishedAt ||
          prior.title !== item.title || prior.revisedAt !== item.revisedAt))) unique.set(item.url, null);
      else unique.set(item.url, item);
    }
    const matches = [...unique.values()].filter(item => item && item.publishedAt >= from &&
      (item.revisedAt ?? item.publishedAt) <= through && mentions(asset, item.title))
      .sort((a,b) => a.publishedAt - b.publishedAt);
    return [...matches.filter(item => item.publishedAt <= bucketEnd).slice(-20).reverse(),
      ...matches.filter(item => item.publishedAt > bucketEnd).slice(0, 20)];
  };
}
