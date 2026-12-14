import { articleText, parseInstant, validGeckoHeadline } from '../extension/fundamentals.js';

// CoinGecko returns recent headlines, not historical editions. These records
// never enter the set of licensed article versions or the model's references.
export async function geckoHeadlines({ id, headers, from, through, signal, fetcher, readPage }) {
  const url = new URL('https://pro-api.coingecko.com/api/v3/news');
  url.search = new URLSearchParams({coin_id:id, type:'news', per_page:'20', page:'1'});
  const response = await fetcher(url.href, { method:'GET', headers, redirect:'manual', cache:'no-store',
    credentials:'omit', referrerPolicy:'no-referrer', signal });
  const rows = await readPage(response, 262_144);
  signal.throwIfAborted();
  if (!Array.isArray(rows) || rows.length > 20) throw Error();
  const headlines = new Map();
  for (const row of rows) {
    if (row?.type !== 'news' || !Array.isArray(row.related_coin_ids) || !row.related_coin_ids.includes(id) ||
        typeof row.url !== 'string' || /[\\\s\p{Cc}\p{Cf}]/u.test(row.url)) continue;
    const posted = parseInstant(row.posted_at);
    if (!posted || posted.subMs) continue;
    // An explicitly revised headline cannot be assigned its original date.
    let revisedAt;
    if (row.updated_at != null) {
      const revision = parseInstant(row.updated_at);
      if (!revision || revision.subMs || revision.time < posted.time) continue;
      if (revision.time > posted.time) revisedAt = revision.time;
    }
    let link;
    try { link = new URL(row.url); } catch { continue; }
    for (const key of [...link.searchParams.keys()])
      if (/^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$)/i.test(key)) link.searchParams.delete(key);
    link.hash = '';
    const item = { title:articleText(row.title), source:articleText(row.source_name),
      url:link.href, publishedAt:posted.time, ...(revisedAt && {revisedAt}) };
    if (!validGeckoHeadline(item, from, through)) continue;
    const prior = headlines.get(item.url);
    if (!headlines.has(item.url)) headlines.set(item.url, item);
    else if (prior && (prior.title !== item.title || prior.source !== item.source ||
        prior.publishedAt !== item.publishedAt || prior.revisedAt !== item.revisedAt))
      headlines.set(item.url, null);
  }
  return [...headlines.values()].filter(Boolean).sort((a,b) => b.publishedAt - a.publishedAt);
}
