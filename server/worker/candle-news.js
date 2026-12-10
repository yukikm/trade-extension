// A read-only market-data route. News invitations and counters are independent
// of model sessions. The upstream target and allowed GET parameters are fixed.
import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { ApiError, createMarketData, registries } from '../market-data.js';
import { spotSeries } from '../../extension/spot-series.js';

const invalid = () => new ApiError(400, 'invalid_request');
const supported = new Set(Object.values(spotSeries).map(spec => spec.market));
const newsPath = /^\/news\/v1\/markets\/([^/]+)\/materials$/;

export async function serveCandleNews(request, env, origin, respond) {
  const url = new URL(request.url);
  const market = newsPath.exec(url.pathname)?.[1];
  if (!market || !supported.has(market)) throw new ApiError(404, 'not_found');
  const method = request.method;
  if (method === 'OPTIONS') return respond(origin, 204);
  if (method !== 'GET') throw new ApiError(405, 'method_not_allowed');
  const match = /^Bearer (news_[A-Za-z0-9_-]{43})$/.exec(request.headers.get('authorization'));
  if (!match) throw new ApiError(401, 'unauthorized');
  let hashes;
  try { hashes = JSON.parse(env.NEWS_INVITE_HASHES); } catch { /* Disabled until configured. */ }
  if (!Array.isArray(hashes) || !hashes.length || !hashes.every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/.test(hash)))
    throw new ApiError(503, 'news_disabled');
  const digest = createHash('sha256').update(match[1]).digest('hex');
  if (!hashes.includes(digest)) throw new ApiError(401, 'unauthorized');

  // Allow only a selected, closed chart interval and its inclusive end. An
  // invitation never authorizes arbitrary history searches or extra fields.
  const params = url.searchParams;
  const fields = ['from', 'knownThrough', 'to'];
  if (params.size !== fields.length || !fields.every(k => /^(0|[1-9]\d{0,14})$/.test(params.get(k)))) throw invalid();
  const from = Number(params.get('from')), end = Number(params.get('knownThrough')), duration = end - from;
  if (from < Date.UTC(2020, 0) || end > Date.now() || Number(params.get('to')) !== end + 1 ||
      duration <= 0 || duration > 86_400_000 || (duration !== 60_000 && duration % 300_000) || from % duration) throw invalid();
  const gate = env.NEWS.getByName('public-candle-news');
  const result = await gate.fetch('https://news.internal/' + market + '?' + params, {
    headers: { 'x-news-invite': digest }, signal: request.signal,
  });
  return respond(origin, result.status, await result.json());
}

export class CandleNews extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS news_limits (invite TEXT PRIMARY KEY, expires INTEGER, count INTEGER)');
    this.sources = new Map();
  }

  async fetch(request) {
    const now = Date.now();
    this.sql.exec('DELETE FROM news_limits WHERE expires <= ?', now);
    const count = this.sql.exec(`INSERT INTO news_limits VALUES (?, ?, 1)
      ON CONFLICT(invite) DO UPDATE SET count = count + 1 RETURNING count`,
      request.headers.get('x-news-invite'), now + 60_000).one().count;
    if (count > 12) return Response.json({ code: 'rate_limited' }, { status: 429 });
    const url = new URL(request.url), market = url.pathname.slice(1);
    const registry = registries.get(market);
    if (!registry) return Response.json({ code: 'unknown_market' }, { status: 404 });
    if (!this.sources.has(market)) this.sources.set(market, createMarketData({
      proKey: this.env.NEWS_COINGECKO_PRO_API_KEY,
      demoKey: this.env.NEWS_COINGECKO_DEMO_API_KEY,
      // workerd implements manual redirects. A 3xx fails the shared source
      // check, keeping market credentials on their configured origin.
      fetcher: (target, options) => fetch(target, { ...options, redirect: 'manual' }),
    }, registry));
    try { return Response.json(await this.sources.get(market)('materials', url.searchParams)); }
    catch (error) {
      return Response.json({ code: error.code || 'source_unavailable' }, { status: error.status || 503 });
    }
  }
}
