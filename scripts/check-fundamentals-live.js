// One explicit paid check. The news budget is shared with the local server.
// The CLI never opens the extension's single-process AI usage ledger.
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalHash, evidenceWindow, modelInput, selectEvidence } from '../extension/fundamentals.js';
import { verifiedMarket } from '../extension/fundamentals-market.js';
import { isMarketSymbol } from '../extension/markets.js';
import { readFundamentalsLicense } from '../server/fundamentals-collection.js';
import { startFundamentalsCollection } from '../server/fundamentals-local.js';
import { fundamentalsModel, prepareAnalysis, runAnalysis } from '../server/fundamentals-model.js';
import { personalFundamentalsEnv } from '../server/fundamentals-personal.js';
import { ApiError } from '../server/market-data.js';

const iso = ms => new Date(ms).toISOString();
const point = ({ at, ...values }) => ({ at: iso(at), ...values });
const usd = cost => cost === undefined ? null : (cost / 1e6).toFixed(6);
class ConfigurationError extends Error {}

export async function checkFundamentalsLive({ args, env, now = Date.now, fetcher = fetch,
  budgetFile = join(homedir(), '.perp-atlas', 'fundamentals-budget.db'), report = console.log }) {
  const review = args.includes('--review') ? {kind:'market'} : undefined;
  const options = args.filter(arg => arg !== '--review');
  const asset = options.length === 1 ? 'BTC' : /^--asset=(.+)$/.exec(options[1])?.[1];
  if (options[0] !== '--confirm-paid' || options.length > 2 || !isMarketSymbol(asset) ||
      args.length - options.length > 1)
    throw new ConfigurationError('--confirm-paid [--review] [--asset=BTC] を指定すると、取得した記事や市場データをOpenAIに最大1回送信します。');
  if (!env.OPENAI_API_KEY?.trim() || !env.CRYPTOBRIEFING_KEY?.trim() ||
      ![env.COINGECKO_PRO_API_KEY, env.COINGECKO_DEMO_API_KEY, env.COINGECKO_API_KEY].some(k => k?.trim()))
    throw new ConfigurationError('OPENAI_API_KEY、CRYPTOBRIEFING_KEY、CoinGeckoのAPIキーを設定してください。');

  const at = now(), end = at - at % 300_000, start = end - 300_000;
  const config = personalFundamentalsEnv(env, at);
  const license = readFundamentalsLicense(config, 'local', at);

  let cost, stage = 'GeckoTerminal';
  try {
    const context = { asset, start, end, ...(review && {time:at, review}) };
    const spot = await verifiedMarket({ ...context, kind: 'spot', venue: 'bulk', minutes: 5 }, { now: at, fetcher });
    const market = spot?.market ?? (review && {start, end});
    if (!review && (!market || Number(market.price) === 0)) {
      report({ asset, end: iso(end), failure: market ? 'flat' : 'no_price', sent: false });
      return false;
    }
    stage = 'Crypto Briefing / CoinGecko';
    const collector = startFundamentalsCollection(config, budgetFile, { now, fetcher });
    let result;
    try { result = await collector.search({ ...evidenceWindow(context).query, ...(review && {reviewVersion:1}) }); }
    finally { collector.close(); }

    const snapshotId = randomBytes(32).toString('base64url');
    const snapshot = { ...result, snapshotId, cursor: null, expiresAt: Math.min(result.fetchedAt + 300_000, license.expiresAt) };
    const { articles, refs, coinGecko, reason, warning } = selectEvidence(context, snapshot, market);
    report({ asset, pool: market.pool, start: iso(start), end: iso(end), changePct: market.price,
      volumeRatio: market.volume, source: 'Crypto Briefing', articles: articles.length,
      ...(review && {reviewVersion:1, asOf:iso(at), warning:warning ?? null}),
      ...(coinGecko && { coinGecko: { current: point(coinGecko.current),
        previous: coinGecko.previous ? point(coinGecko.previous) : null } }) });
    if (reason || (!review && !coinGecko)) {
      report({ failure: reason ?? 'coin_gecko', sent: false });
      return false;
    }

    const locale = 'ja';
    const inputHash = await canonicalHash(modelInput(asset, locale, market, articles, coinGecko, review));
    const prepared = await prepareAnalysis({ version: 1, locale, asset, snapshotId, refs, market, inputHash,
      ...(review && {review, detail:true}) }, snapshot, now());
    stage = 'OpenAI';
    const analysis = await runAnalysis({ modelKey: env.OPENAI_API_KEY, fetcher }, prepared,
      new AbortController().signal, value => { cost = value; });
    const sources = articles.filter(a => analysis.synthesis.refs.includes(a.ref))
      .map(({ ref, versionAvailableAt }) => ({ ref, reportedAt: versionAvailableAt }));
    report({ model: fundamentalsModel, 総合所見: analysis.synthesis.summary, ...(review && {詳細:analysis.synthesis.detail}),
      先行記事: sources, estimatedUSD: usd(cost) });
    return cost !== undefined;
  } catch (error) {
    report({ stage, failure: error instanceof ApiError ? error.code : error?.name === 'TimeoutError' ? 'timeout' : 'unavailable',
      ...(stage === 'OpenAI' && { estimatedUSD: usd(cost) }) });
    return false;
  }
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    if (!await checkFundamentalsLive({ args: process.argv.slice(2), env: process.env })) process.exitCode = 1;
  } catch (error) {
    console.error(error instanceof ConfigurationError ? error.message : '総合分析の設定を確認してください。');
    process.exitCode = 1;
  }
}
