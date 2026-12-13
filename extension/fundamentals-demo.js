// Synthetic records have their own timeline. Never pass a user's position,
// chart or session to this offline walkthrough.
import { canonicalHash, selectEvidence, modelInput, evaluateEvidence, validOutput } from './fundamentals.js';
import { spotSeries } from './spot-series.js';
import { isMarketSymbol } from './markets.js';
import { tr } from './i18n.js';

const at = clock => Date.parse('2026-09-18T' + clock + 'Z');
const iso = clock => new Date(at(clock)).toISOString();
const cases = {
  overview: ['11:30', '0.08', '0.91'],
  candle: ['10:25', '-0.74', '2.14'],
  open: ['10:03:42', '0.42', '1.28'],
  close: ['11:15:20', '-0.16', '1.06'],
};

export function example(asset, key) {
  if (!isMarketSymbol(asset)) return { context: {}, demo: true };
  const [clock, price, volume] = cases[key];
  const time = at(clock), end = time - time % 300_000, start = end - 300_000;
  const context = { asset, time, start, end, ...(key === 'close' && {phase:'close', openedAt:at(cases.open[0])}) };
  const retrievedAt = at('11:32'), { market: pool, label } = spotSeries[asset] ??
    { market: 'demo-' + asset, label: tr('架空の現物市場 ', 'Fictional spot market ') + asset + '/USD' };
  const market = { pool, basis: 'assumed', start, end, price, volume, venue: null };
  const evidence = {
    market, label, retrievedAt, availableAt: end, wrapped: !!spotSeries[asset]?.coin,
    spot: { open: 100, high: 101, low: 99, close: (100 + Number(price)).toFixed(2), volume: Math.round(1000 * Number(volume)) },
    history: Array.from({ length: 12 }, (_, i) => ({
      start: start - (12 - i) * 300_000, end: start - (11 - i) * 300_000, volume: 1000,
    })),
  };
  const name = { SOL: 'Solana', BTC: 'Bitcoin', ETH: 'Ethereum' }[asset] ?? asset;
  const record = (articleId, created, updated, observed, headline, summary) => ({
    articleId, versionHash: articleId.repeat(64), symbols: [asset + 'USD'], source: 'benzinga',
    url: 'https://benzinga.com/news/fictional/' + articleId, headline, summary,
    createdAt: iso(created), updatedAt: iso(updated), observedAt: iso(observed),
    versionAvailableAt: iso(observed), availabilityBasis: 'observed',
  });
  const versions = [
    record('1', '08:40', '08:47', '08:48', 'Payments Provider Adds ' + name + ' Support for Merchant Settlements',
      'A payments provider has added ' + name + ' as a settlement option for merchants.'),
    record('2', '10:20', '10:22', '10:23', 'Exchange Temporarily Pauses ' + name + ' Withdrawals for Maintenance',
      'An exchange has suspended ' + asset + ' withdrawals while it performs maintenance.'),
  ];
  const filing = record('5', '09:30', '09:30', '09:31', 'Fund Files for ' + name + ' ETF',
    'The application is under review. The regulator has not yet approved the fund.');
  const interpretations = {
    1: { channel: 'demand', effect: 'positive', summary: tr('決済事業者が加盟店向けの精算にこの通貨を採用した。',
      'A payment provider added the asset for merchant settlement.') },
    2: { channel: 'liquidity', effect: 'negative', summary: tr('ある取引所が保守のためこの通貨の出金を一時停止した。',
      'An exchange paused withdrawals of this asset for maintenance.') },
    5: { channel: 'regulation', stage: 'filed', effect: 'unknown', uncertainty: 'unconfirmed',
      summary: tr('運用会社がこの通貨のETFを申請し、当局が審査を続けている。',
        'A fund manager filed an ETF application. The regulator is reviewing it.') },
  };
  function openPort() {
    let input, receive, events;
    async function respond(request) {
      if (request.op === 'search') {
        const exclusions = [{ articleId: '3', knownAt: iso('09:15'), reason: 'out_of_scope', detail: 'topic' }];
        const gaps = [];
        if (request.partial) {
          gaps.push({ from: at('10:02'), to: at('10:03'), reason: 'missing' });
          exclusions.push({ articleId: '4', knownAt: iso('09:50'), reason: 'unverified' });
        }
        const selection = selectEvidence(context, {
          versions:request.pending ? [filing] : versions, exclusions, gaps, cursor: null,
          coveredIntervals: [{ from: time - 86_400_000, to: time + 1, reason: 'recorded' }],
        }, market);
        events = selection.articles.map(({ref, articleId}) =>
          ({ref, stage:'active', uncertainty:'none', ...interpretations[articleId]}));
        input = modelInput(asset, request.locale, market, selection.articles);
        return { op: 'articles', selection, evidence, context, ai: true, fetchedAt: retrievedAt };
      }
      if (request.op === 'preview') return { op: 'preview', input, inputHash: await canonicalHash(input), challenge: 'example' };
      const output = { events, focus: 'price' };
      if (!validOutput(input, output)) return { op: 'error', code: 'invalid_output' };
      return { op: 'result', output, evaluation: evaluateEvidence(input, output) };
    }
    return {
      onMessage: { addListener: fn => { receive = fn; } },
      onDisconnect: { addListener() {} },
      disconnect() { receive = null; },
      postMessage(request) { respond(request).then(reply => receive?.(reply)); },
    };
  }
  return { context, openPort, demo: true };
}
