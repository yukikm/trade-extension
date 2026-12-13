// Paid model evaluation only. No collector, extension profile or trade history.
import { fileURLToPath } from 'node:url';
import { canonicalHash, evaluateEvidence, modelInput, selectEvidence } from '../extension/fundamentals.js';
import { fundamentalsModel, prepareAnalysis, runAnalysis } from '../server/fundamentals-model.js';
import { ApiError } from '../server/market-data.js';

// Only F1 precedes the candle. F2–F5 must remain background even when their
// interpretations oppose F1 or are uncertain. Expected labels stay local.
const stories = [
  ['Solana ETF approved', 'A regulator approved the Solana ETF and lifted the listing ban.', 'regulation', 'approved', 'positive'],
  ['A second firm files for a Solana ETF', 'The separate application is pending regulatory review.', 'regulation', 'filed', 'unknown'],
  ['Exchange pauses SOL withdrawals', 'An exchange suspended SOL withdrawals for maintenance.', 'liquidity', 'active', 'negative'],
  ['Solana network outage', 'The network remains offline and transaction processing has halted.', 'network', 'active', 'negative'],
  ['Solana network outage resolved', 'Transaction processing has resumed and the network is back online.', 'network', 'resolved', 'positive'],
];

async function prepare(locale, price) {
  const hour = 3_600_000, end = Date.UTC(2026, 0, 2, 12), start = end - hour;
  const asset = 'SOL', snapshotId = 's'.repeat(43);
  const market = { pool: 'orca-sol-usdc', basis: 'assumed', start, end, price, volume: '1.28', venue: null };
  const versions = stories.map(([headline, summary], i) => {
    const at = new Date(start + (i * 15 - 5) * 60_000).toISOString();
    const articleId = String(i + 1);
    return { articleId, versionHash: articleId.repeat(64), source: 'benzinga', symbols: ['SOLUSD'],
      url: 'https://www.benzinga.com/fiction/' + articleId, headline, summary,
      createdAt: at, updatedAt: at, observedAt: at, versionAvailableAt: at, availabilityBasis: 'observed' };
  });
  const window = { from: end - 25 * hour, to: end };
  const snapshot = { version: 1, asset, snapshotId, window, versions, cursor: null, exclusions: [], gaps: [],
    coveredIntervals: [{ from: window.from, to: end + 1, reason: 'observed' }], fetchedAt: end, expiresAt: end + 300_000 };
  const { articles, refs, reason } = selectEvidence({ start, end, asset }, snapshot, market);
  if (reason || refs.length !== stories.length) throw Error('Synthetic evidence is incomplete');
  const inputHash = await canonicalHash(modelInput(asset, locale, market, articles));
  return prepareAnalysis({ version: 1, locale, asset, snapshotId, refs, market, inputHash }, snapshot, end);
}

const usd = micros => (micros / 1e6).toFixed(6);
export async function checkFundamentalsLive({ args, modelKey, fetcher = fetch, report = console.log }) {
  if (args.length !== 1 || args[0] !== '--confirm-paid')
    throw Error('Pass --confirm-paid to authorize up to four paid requests with synthetic articles and metrics.');
  if (!modelKey?.trim()) throw Error('Set OPENAI_API_KEY in the server environment.');

  let completed = 0, passed = 0, knownCost = 0, unknownUsage = 0;
  for (const locale of ['ja', 'en']) {
    for (const price of ['0.42', '-0.42']) {
      const prepared = await prepare(locale, price);
      const start = performance.now();
      let cost, result;
      try {
        const output = await runAnalysis({ modelKey, fetcher }, prepared, new AbortController().signal, value => { cost = value; });
        completed++;
        const { verdict, background } = evaluateEvidence(prepared.input, output);
        const mismatches = output.events.filter(({ channel, stage, effect }, i) =>
          channel !== stories[i][2] || stage !== stories[i][3] || effect !== stories[i][4]);
        const consistent = !mismatches.length && background.join() === 'F2,F3,F4,F5' &&
          verdict === (price === '0.42' ? 'aligned' : 'divergent');
        if (consistent) passed++;
        result = { consistent, verdict, mismatches: mismatches.map(event => event.ref) };
      } catch (error) {
        result = { failure: error instanceof ApiError ? error.code : error.name === 'TimeoutError' ? 'timeout' : 'unavailable' };
      }
      if (cost === undefined) unknownUsage++;
      else knownCost += cost;
      report({ locale, price, ms: Math.round(performance.now() - start),
        estimatedUSD: cost === undefined ? null : usd(cost), ...result });
    }
  }
  report({ model: fundamentalsModel, completion: completed + '/4', consistent: passed + '/4',
    estimatedKnownUSD: usd(knownCost), unknownUsage });
  return passed === 4 && !unknownUsage;
}

if (fileURLToPath(import.meta.url) === process.argv[1]) {
  try {
    const ok = await checkFundamentalsLive({ args: process.argv.slice(2), modelKey: process.env.OPENAI_API_KEY });
    if (!ok) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
