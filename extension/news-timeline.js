// Public evidence only. Local headline strings are never model instructions.
import { priceIndex } from './analysis.js';
import { articleEvidence } from './candle-news.js';
import { decimal, displayValue, positive, UNIT } from './decimal.js';
import { relativeVolume } from './spot-regime.js';
import { isMarketSymbol } from './markets.js';

const BAR = 300_000;
export const HOUR = 12 * BAR;
const benchmarks = ['SOL', 'BTC', 'ETH'];
export const peerAssets = symbol => benchmarks.filter(s => s !== symbol).slice(0, 2);
const stamp = n => Number.isSafeInteger(n) && n > 0 && n < 8.64e15;
function price(bar, key) {
  const source = bar[key+'Exact'] === undefined ? bar[key] : bar[key+'Exact'];
  if (!positive(source) || Number(source) !== Number(bar[key])) return null;
  const value = decimal(source,{exact:true});
  return value > 0n ? value : null;
}
function path(bars, end) {
  const index = priceIndex(bars, end);
  const from = end - HOUR;
  const hours = Array.from({length:12}, (_,i) => index.get(from + i * BAR, end));
  if (!hours.every(Boolean)) return null;
  const base = price(hours[0],'open'), closes = hours.map(b => price(b,'close'));
  if (!base || !closes.every(Boolean)) return null;
  const deltas = closes.map(close => close - base);
  // Compare against 1/200 before rounding any percentage for display.
  const i = deltas.findIndex(delta => (delta < 0n ? -delta : delta) * 200n >= base);
  const changes = deltas.map(delta => displayValue(delta * 100n * UNIT / base));
  if (!changes.every(Number.isFinite)) return null;
  const bar = hours[i];
  const move = !bar ? null : {start:bar.time, end:bar.time + BAR, change:changes[i],
    ratio:relativeVolume(bar.volume, Array.from({length:12},
      (_,j) => index.get(bar.time - (j + 1) * BAR, end)?.volume))};
  return {move, change:changes.at(-1), assumed:hours.some(b => !b.availabilityBasis || b.availabilityBasis === 'assumed')};
}

function canonical(link) {
  const u = new URL(link);
  u.hash = '';
  for (const k of [...u.searchParams.keys()]) if (/^(utm_|fbclid$|gclid$)/i.test(k)) u.searchParams.delete(k);
  u.searchParams.sort();
  return u.href;
}

function headlines(input, end, move) {
  const byUrl = new Map();
  let excluded = 0;
  for (const raw of input) {
    if (raw?.publishedAt > end || raw?.versionAvailableAt > end || raw?.publisherRevision > end) continue;
    const a = articleEvidence(raw, end - HOUR, end);
    if (!a || !stamp(a.observedAt) || a.observedAt < a.versionAvailableAt ||
        a.title.length > 500 || a.source.length > 160 ||
        (a.publisherRevision != null && (a.publisherRevision > a.versionAvailableAt || a.publisherRevision > end)) ||
        (a.availabilityBasis === 'publisher_revision' ? a.publisherRevision !== a.versionAvailableAt :
          a.availabilityBasis !== 'observed' || a.observedAt !== a.versionAvailableAt)) {
      excluded++;
      continue;
    }
    const key = canonical(a.url), prev = byUrl.get(key);
    if (prev && prev.versionAvailableAt > a.versionAvailableAt) continue;
    if (prev && prev.versionAvailableAt === a.versionAvailableAt &&
        (prev.title !== a.title || prev.publishedAt !== a.publishedAt)) {
      byUrl.set(key, {...prev, conflict:true});
      continue;
    }
    if (!prev || prev.versionAvailableAt < a.versionAvailableAt) byUrl.set(key,a);
  }
  const titles = new Set(), articles = [];
  for (const a of [...byUrl.values()].sort((a,b) => a.versionAvailableAt - b.versionAvailableAt)) {
    if (a.conflict) { excluded++; continue; }
    const key = a.title.normalize('NFKC').trim().toLowerCase().replace(/\s+/g,' ');
    if (titles.has(key)) continue;
    titles.add(key);
    // Compare the version we can substantiate, never the initial date of a
    // later correction. A 5-minute bar cannot resolve intrabar ordering.
    const relation = !move ? 'unknown' : a.versionAvailableAt < move.start ? 'before' :
      a.versionAvailableAt >= move.end ? 'after' : 'overlap';
    articles.push({...a, relation});
  }
  return {articles, excluded};
}

export function newsTimeline({symbol, end, spot, perp, priceBasis, news, peers = {}}) {
  if (!isMarketSymbol(symbol) || !stamp(end) || end % HOUR) throw RangeError('invalid_timeline');
  const cash = path(spot, end), contract = path(perp, end);
  const first = [cash?.move,contract?.move].filter(Boolean).sort((a,b) => a.start - b.start)[0];
  const market = peerAssets(symbol).map(asset => ({ asset, result:path(peers[asset],end) }));
  const ok = news?.status === 'ok' && Array.isArray(news.articles);
  const { articles, excluded } = headlines(ok ? news.articles : [],end,first);
  const reasons = [], alternatives = [];
  if (!ok) reasons.push('fetch');
  else if (news.coverage !== 'complete' || news.stale || news.limited || news.gaps?.length || excluded) reasons.push('coverage');
  else if (!articles.length) reasons.push('none');
  if (!cash || !contract) reasons.push('prices');
  else if (!first) reasons.push('flat');
  if (!market.every(x => x.result)) reasons.push('peers');
  if ((cash?.move && cash.move.ratio == null) || (contract?.move && contract.move.ratio == null && priceBasis !== 'oracle')) reasons.push('volume');
  if (first && market.some(({result}) => result?.move && result.move.start <= first.start &&
      Math.sign(result.move.change) === Math.sign(first.change))) alternatives.push('market');
  if (first && first.ratio != null && first.ratio <= 1) alternatives.push('quiet');
  if (cash?.move && contract?.move && Math.sign(cash.move.change) !== Math.sign(contract.move.change))
    alternatives.push('opposite');
  if (articles.length > 1) alternatives.push('multiple');
  const counterexamples = articles.filter(a => a.relation === 'after').length + alternatives.length;
  const selected = articles[0];
  if (selected?.relation === 'overlap') reasons.push('overlap');
  const values = reasons.length || !selected || !first ? null : {
    publication_lead:String(first.start - selected.versionAvailableAt),
    price_change:String(Number(first.change.toFixed(8))), counterexamples:String(counterexamples),
  };
  return {symbol,end,start:end-HOUR,spot:cash,perp:contract,priceBasis,market,articles,reasons,alternatives,
    status:news?.status ?? 'unavailable',values};
}
