import { publicMarketId } from './spot-series.js';
import { explanationOrigin } from './explanation-endpoint.js';

export const newsSessionKey = 'perp-atlas/candle-news-access';
export const newsPermission = origin => new URL(origin).origin.replace(/:\d+$/, '') + '/*';
export const validNewsCode = code => typeof code === 'string' && /^news_[A-Za-z0-9_-]{43}$/.test(code);

export function articleEvidence(item, start, end) {
  if (typeof item?.title !== 'string' || !item.title.trim() || typeof item.source !== 'string' || !item.source.trim() ||
      !Number.isSafeInteger(item.publishedAt) || item.publishedAt < start || item.publishedAt > end ||
      !Number.isSafeInteger(item.versionAvailableAt) || item.versionAvailableAt < item.publishedAt ||
      item.versionAvailableAt > end) return null;
  let url;
  try { url = new URL(item.url); } catch { return null; }
  if (url.protocol !== 'https:' || url.username || url.password) return null;
  const stamp = t => Number.isSafeInteger(t) && t >= item.publishedAt && t < 8.64e15;
  return { title: item.title, source: item.source, url: url.href, publishedAt: item.publishedAt,
    versionAvailableAt: item.versionAvailableAt,
    ...(stamp(item.observedAt) && {observedAt:item.observedAt}),
    ...(stamp(item.publisherRevision) && {publisherRevision:item.publisherRevision}),
    ...(['publisher_revision','observed'].includes(item.availabilityBasis) && {availabilityBasis:item.availabilityBasis}) };
}

// The background validates the venue and the full selected bar. Only this
// public market and its closed UTC interval may leave the extension.
export async function readCandleNews(symbol, bar, { api = chrome, fetcher = fetch, origin = explanationOrigin } = {}) {
  const market = publicMarketId(symbol);
  if (!market) return { status: 'unavailable' };
  const from = bar.start, end = from + bar.minutes * 60_000;
  if (!await api.permissions.contains({ origins: [newsPermission(origin)] })) return { status: 'settings' };
  const beta = origin.startsWith('https:');
  const headers = {};
  if (beta) {
    const saved = (await api.storage.session.get(newsSessionKey))[newsSessionKey];
    if (saved?.origin !== origin || !validNewsCode(saved.code)) return { status: 'unauthorized' };
    headers.Authorization = 'Bearer ' + saved.code;
  }
  const query = new URLSearchParams({ from, to: end + 1, knownThrough: end });
  const path = (beta ? '/news' : '') + '/v1/markets/' + market + '/materials?' + query;
  try {
    const response = await fetcher(origin + path, { method: 'GET', headers, credentials: 'omit',
      cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer', signal: AbortSignal.timeout(18_000) });
    if (response.status === 429) return { status: 'limited' };
    if (response.status === 401 || response.status === 403) return { status: 'unauthorized' };
    if (!response.ok) return { status: 'unavailable' };
    const body = await response.json();
    if (body.market !== market || body.knownThrough !== end || !Array.isArray(body.data) ||
        !['complete', 'none', 'partial'].includes(body.coverage) || !Array.isArray(body.gaps) ||
        !['fresh', 'stale'].includes(body.freshness)) return { status: 'unavailable' };
    const articles = body.data.map(item => articleEvidence(item, from, end)).filter(Boolean);
    const gaps = body.gaps.filter(g => Number.isSafeInteger(g?.from) && Number.isSafeInteger(g.to) &&
      g.from >= from && g.from < g.to && g.to <= end + 1).map(g => ({ from: g.from, to: g.to,
        ...(g.reason === 'headline_version_unavailable' && { reason: g.reason }) }));
    const limited = body.failureReason === 'rate_limited' || body.gaps.some(g => g?.reason === 'rate_limited');
    return { status: 'ok', articles, gaps, coverage: body.coverage, stale: body.freshness === 'stale', limited };
  } catch { return { status: 'unavailable' }; }
}
