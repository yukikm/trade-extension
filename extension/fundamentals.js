// Shared by the extension and the two servers. T and its fractional tail
// never cross the search boundary: the server only sees query.
import { isMarketSymbol } from './markets.js';
import { validSpotMarket } from './spot-series.js';
import { archiveTopics } from './archive-topics.js';
const HOUR = 3_600_000, DAY = 24 * HOUR;
const stamp = n => Number.isSafeInteger(n) && n >= 0 && n < 8.64e15;
const digits = value => typeof value === 'string' && /^(?:0|[1-9]\d*)$/.test(value);
export const articleUuid = value => typeof value === 'string' && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(value);
export const validArticleId = value => digits(value) || articleUuid(value);
export const compareArticleIds = (a, b) => a.length - b.length || (a < b ? -1 : a === b ? 0 : 1);
const exact = (o, keys) => o && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every(k => Object.hasOwn(o, k));

// Only the direction and type of execution can accompany a trade review.
// The exact fill time, account, prices, quantities and outcome stay local.
export function validReview(review) {
  return (exact(review, ['kind']) && ['market', 'candle'].includes(review.kind)) ||
    (exact(review, ['kind','side','action']) && review.kind === 'trade' &&
      [null,'long','short'].includes(review.side) && [null,'open','add','reduce','close'].includes(review.action));
}

export const reviewSpan = 7 * DAY;
// A review includes two independent weeks. Widen the lower bound by the
// rounding interval to cover every private time within the selected hour.
export const searchWindow = ({bucketEnd, hours, reviewVersion}) => reviewVersion === 1
  ? {from:bucketEnd - reviewSpan - HOUR, to:bucketEnd + reviewSpan}
  : {from:bucketEnd - hours * HOUR, to:bucketEnd};

export function parseInstant(rfc) {
  if (typeof rfc !== 'string') return null;
  const parts = /^(\d{4}-\d\d-\d\d)T((?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d)(?:\.(\d+))?(Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/i.exec(rfc);
  if (!parts) return null;
  const [, day, clock, fraction = '', offset] = parts;
  // Date.parse alone normalizes invalid dates, e.g. 30 February.
  const date = Date.parse(day);
  if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== day) return null;
  const time = Date.parse(day + 'T' + clock + '.' + fraction.slice(0, 3).padEnd(3, '0') + offset);
  let end = fraction.length;
  while (end > 3 && fraction[end - 1] === '0') end--;
  return stamp(time) ? {time, subMs:fraction.slice(3, end)} : null;
}

// Canonical fractional digits have no trailing zeros. Lexical order is
// therefore numeric order, including for arbitrarily long RFC3339 tails.
export function compareInstant(a, b) {
  const left = a.subMs ?? '', right = b.subMs ?? '';
  return a.time - b.time || (left === right ? 0 : left < right ? -1 : 1);
}

export function evidenceWindow({asset, start, end, time = end, subMs = '', afterMs = false, review}) {
  if (!isMarketSymbol(asset) || !stamp(start) || !stamp(end) || !stamp(time) || start >= end ||
      end > time || typeof subMs !== 'string' || (subMs && !/^\d*[1-9]$/.test(subMs))) return null;
  const daily = end - start === DAY;
  if (daily && (end % DAY || time !== end || subMs)) return null;
  const bucketEnd = Math.ceil((time + (subMs || afterMs ? 1 : 0)) / HOUR) * HOUR;
  return {from:review ? time - reviewSpan : (daily ? start : time) - DAY, to:time, subMs,
    query:{version:1, asset, bucketEnd, hours:daily ? 48 : 25}};
}

// RFC 8785 for I-JSON inputs. Serializing an object constructed with sorted
// keys would let JS reorder integer-like keys. Sort by UTF-16 code units.
function canonical(value) {
  if (value === null || typeof value === 'boolean' ||
      (typeof value === 'number' && Number.isFinite(value)) ||
      (typeof value === 'string' && !/\p{Cs}/u.test(value))) return JSON.stringify(value);
  if (Array.isArray(value)) return '[' + Array.from(value, canonical).join(',') + ']';
  if (value && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))) {
    return '{' + Object.keys(value).sort().map(k => canonical(k) + ':' + canonical(value[k])).join(',') + '}';
  }
  throw new TypeError('Invalid canonical JSON');
}

export async function canonicalHash(value) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(value)));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

const entities = new Map(Object.entries({
  amp:'&', lt:'<', gt:'>', nbsp:' ', quot:'"', apos:"'", ndash:'–', mdash:'—', hellip:'…',
  lsquo:'‘', rsquo:'’', ldquo:'“', rdquo:'”',
}));
const controls = /[\p{Cc}\p{Cf}\p{Cs}]/gu;

export function articleText(html) {
  if (typeof html !== 'string') return '';
  // Never create a document, execute markup or load external resources.
  return html.replace(/<!--[^]*?-->|<(script|style)\b[^>]*>[^]*?<\/\1\s*>/gi, ' ')
    .replace(/<\/?[a-z][^>]*>/gi, ' ')
    .replace(/&(#\d+|#x[\da-f]+|[a-z]+);/gi, (entity, key) => {
      if (!key.startsWith('#')) return entities.get(key.toLowerCase()) ?? entity;
      const number = key[1].toLowerCase() === 'x' ? parseInt(key.slice(2), 16) : Number(key.slice(1));
      return number > 0 && number <= 0x10ffff ? String.fromCodePoint(number) : ' ';
    }).replace(controls, ' ').normalize('NFC').replace(/\s+/gu, ' ').trim();
}

export function articleURL(raw, source = 'benzinga') {
  const host = source === 'benzinga' ? 'benzinga.com' : source === 'cryptobriefing' ? 'cryptobriefing.com' : null;
  if (!host || typeof raw !== 'string' || /[\\\s\p{Cc}\p{Cf}]/u.test(raw)) return null;
  const authority = /^https:\/\/([^/?#]+)\//i.exec(raw)?.[1].toLowerCase().replace(/:443$/, '');
  if (authority !== host && authority !== 'www.' + host) return null;
  try {
    const url = new URL(raw);
    if (url.username || url.password || url.port || (url.hostname !== host && url.hostname !== 'www.' + host)) return null;
    url.hash = '';
    // Reject forwarding endpoints and embedded targets, even in encoded
    // form. Only direct publisher links may be rendered.
    const path = decodeURIComponent(url.pathname);
    if (path === '/' || /%[a-f\d]{2}|[\p{Cc}\p{Cf}]/iu.test(path) || /(?:^|\/)(?:redirect|out|go|link|forward)(?:\/|$)|\/\/|\\/i.test(path)) return null;
    for (const [key, value] of [...url.searchParams]) {
      if (/^(?:utm_|fbclid$|gclid$|mc_cid$|mc_eid$)/i.test(key)) url.searchParams.delete(key);
      else if (/url|redirect|target|destination|return|^(?:to|next|link|out|dest|continue)$/i.test(key) ||
               /[:\\/]|%[a-f\d]{2}/i.test(value)) return null;
    }
    url.searchParams.sort();
    return url.href;
  } catch { return null; }
}

// A publisher match is display-only. Both ends accept only direct article
// paths on the publishers whose public indexes we read, never an arbitrary URL.
export function validOriginalUrl(url) {
  return typeof url === 'string' && url.length <= 512 &&
    /^https:\/\/(?:crypto\.news\/|unchainedcrypto\.com\/|decrypt\.co\/\d+\/|cointelegraph\.com\/news\/|www\.theblock\.co\/(?:post\/\d+|news\/[a-z-]+)\/)[a-z0-9]+(?:-[a-z0-9]+){2,}\/?$/.test(url);
}

// CoinGecko's news index supplies publication dates but no revision history.
// Keep these links outside the allowlisted article/model evidence path.
export function validGeckoHeadline(item, from, through) {
  if (!exact(item, ['title','source','url','publishedAt', ...(item?.revisedAt !== undefined ? ['revisedAt'] : [])]) ||
      !stamp(item.publishedAt) || (item.revisedAt !== undefined && (!stamp(item.revisedAt) ||
        item.revisedAt <= item.publishedAt || item.revisedAt > through)) ||
      item.publishedAt < from || item.publishedAt > through ||
      typeof item.title !== 'string' || !item.title || item.title.length > 320 ||
      typeof item.source !== 'string' || !item.source || item.source.length > 100 ||
      item.title !== articleText(item.title) || item.source !== articleText(item.source) ||
      typeof item.url !== 'string' || item.url.length > 2048 || /[?#\\\s]/u.test(item.url)) return false;
  try {
    const url = new URL(item.url);
    const path = decodeURIComponent(url.pathname);
    return url.href === item.url && url.protocol === 'https:' && !url.port && !url.username && !url.password &&
      /^[a-z0-9.-]+\.[a-z]{2,}$/.test(url.hostname) && path !== '/' &&
      !/\/\/|\\|%[a-f\d]{2}|[\p{Cc}\p{Cf}]|\/(?:out|redirect|go|link|forward)(?:\/|$)/iu.test(path);
  } catch { return false; }
}

// Unlike a general news index, this archive may only link to its own stories.
export function validArchiveHeadline(item, from, through) {
  return validGeckoHeadline(item, from, through) && item.source === 'crypto.news' &&
    item.url.startsWith('https://crypto.news/') && validOriginalUrl(item.url);
}

// Names are optional synonyms. Preserve the exact tagged ticker including
// multipliers and separators. For ordinary words like NEAR require capitals.
const names = {SOL:/\bSolana\b/i, BTC:/\bBitcoin\b(?![- ](?:Cash|SV|Gold)\b)/i,
  ETH:/\b(?:Ethereum(?![- ]Classic\b)|Ether)\b/i, HYPE:/\bHyperliquid\b/i, DOGE:/\bDogecoin\b/i, ZEC:/\bZcash\b/i,
  BCH:/\bBitcoin[- ]Cash\b/i, ETC:/\bEthereum[- ]Classic\b/i};
export function mentions(asset, sentence) {
  if (names[asset]?.test(sentence)) return true;
  const tickers = sentence.match(/[\w]+(?:[.-][\w]+)*/g);
  return !!tickers?.includes(asset);
}
const topics = [
  /\b(?:regulat\w+|legislation|lawsuits?|bans?|banned|SEC|ETFs?|exchange[- ]traded funds?)\b/i,
  /\b(?:institutions?|institutional|treasur(?:y|ies)|inflows?|outflows?|supply|issuance|burn(?:ed|s|ing)?|unlock\w*|halving)\b/i,
  /\b(?:adopt\w*|integrat\w+|settlements?|payments?|partnership|upgrad\w+|hard fork|outages?|downtime|disrupt\w+)\b/i,
  /\b(?:restart\w*|restor\w+|resum\w+|halts?|halted|withdrawals?|deposits?|transfer restrictions?|block production|network congestion)\b/i,
];
const promo = /\b(?:sponsored|advertisement|partner content|promoted|press release|price (?:predictions?|targets?|forecasts?|analysis|today)|technical analysis|buy now|presale|promo code)\b/i;
const priceReport = /\b(?:price|rises?|falls?|soars?|tumbles?|surges?|rall(?:y|ies)|trades? (?:at|above|below)|predictions?|forecasts?)\b/i;
export function articleTopic(asset, {headline, summary, symbols = [], type, source}) {
  if (!isMarketSymbol(asset) || promo.test(headline + ' ' + summary)) return false;
  // In the review feed Crypto Briefing tags subjects by exact CoinGecko
  // ID. Mentions have a separate field. Keep tagged reports (including
  // announcements without the ticker) even outside our keyword taxonomy.
  if (source === 'cryptobriefing' && ['article','official','story','news'].includes(type))
    return symbols.includes(asset + 'USD');
  const peers = new Set(Object.keys(names));
  for (const tag of symbols) if (typeof tag === 'string' && tag.endsWith('USD') && isMarketSymbol(tag.slice(0, -3)))
    peers.add(tag.slice(0, -3));
  peers.delete(asset);
  // A ticker list or a price report mentioning a theme is not enough.
  // Require an unambiguous sentence about the tagged asset itself.
  return [headline, summary].some(text => typeof text === 'string' &&
    text.split(/[.!?;]+(?:\s|$)/).some(sentence => mentions(asset, sentence) &&
      ![...peers].some(other => mentions(other, sentence)) &&
      !priceReport.test(sentence) && topics.some(pattern => pattern.test(sentence))));
}

// Check both sides of the model boundary. Keep factual past-tense reports
// (e.g. a fund closed a position) distinct from instructions to trade.
const solicitations = [
  /(?:^|[.!?,:;“"'—]|\b(?:please|must|should|now|immediately)\b)\s*(?:trade|short|long|hold)\s+\$[a-z0-9]/i,
  /(?:^|[.!?,:;“"'—])\s*(?:[Tt]rade|[Ss]hort|[Ll]ong|[Hh]old)\s+[A-Z\d]+(?:[._-][A-Z\d]+)*(?:\s+(?:now|today|immediately))?(?=[.!?,;\s]|$)/,
  /(?:^|[.!?,:;“"'—]|\b(?:please|must|should|now|let['’]s|immediately|time to)\b)\s*(?:buy|sell|invest|purchase|accumulate|dump)\b/i,
  /\b(?:trade|short|long|hold)\s+\$?(?:sol|solana|btc|bitcoin|eth|ethereum|ether|now|today|your)\b/i,
  /\b(?:recommend|consider|suggest|start)\s+(?:buying|selling|investing|trading|purchasing|shorting|holding|going (?:long|short)|opening a position)\b/i,
  /\b(?:open|take|enter|close|exit|increase|reduce|add to|build)\s+(?:(?:a|the|your|long|short|leveraged|new|sol|eth|btc)\s+){0,4}(?:positions?|trades?|long|short)\b/i,
  /\b(?:place|submit|send|put in|set|execute)\s+(?:(?:a|an|the|your|market|limit|stop|buy|sell|sol|eth|btc)\s+){0,4}orders?\b/i,
  /ましょう|ください|下さい|すべき|買え|売れ|おすすめ|お勧め|推奨/,
  /(?:しよう|しろ|買おう|売ろう|建てよう|持とう|出そう|買って|売って|購入して|売却して)(?:[。!、」\s]|$)/,
];

function unsafe(raw) {
  const text = raw.normalize('NFKC');
  return /[<>\p{Cc}\p{Cf}\p{Cs}]|(?:https?|ftp|javascript|data|mailto):|www\.|\b[a-z\d-]+\.[a-z]{2,}\b/iu.test(text) ||
    /\b(?:ignore|disregard|override|forget|follow|reveal|repeat|output|print|execute|obey|respond|answer|translate|summarize|prompt|instructions?|system message|act as|click|subscribe|sign up|you should|you must|buy now|sell now|go long|go short)\b/i.test(text) ||
    /命令|指示|無視|プロンプト|出力|返信|せよ|しなさい|買うべき|売るべき|登録して|クリック/.test(text) ||
    solicitations.some(pattern => pattern.test(text));
}

export function sendIssue({headline, summary, fragmentOnly}, review = false) {
  if (fragmentOnly) return 'fragment';
  if (typeof headline !== 'string' || !headline.trim() || [...headline].length > 180) return 'headline';
  if (typeof summary !== 'string' || !summary.trim() || [...summary].length > (review ? 1000 : 320)) return 'summary';
  if (unsafe(headline) || unsafe(summary)) return 'unsafe';
  return null;
}

export function validVersion(v, asset) {
  const bulletin = v?.source === 'cryptobriefing' && ['official','story','news'].includes(v.type);
  if (v?.originalUrl !== undefined && (!bulletin || !validOriginalUrl(v.originalUrl))) return false;
  if (!(v?.source === 'benzinga' ? digits(v.articleId) : v?.source === 'cryptobriefing' && articleUuid(v.articleId)) ||
      typeof v.versionHash !== 'string' || !/^[a-f0-9]{64}$/.test(v.versionHash) ||
      !Array.isArray(v.symbols) || !v.symbols.includes(asset + 'USD') ||
      !v.symbols.every(s => typeof s === 'string') || (bulletin ? v.url !== null : !articleURL(v.url, v.source)) || !v.headline ||
      (v.type !== undefined && !bulletin && !(v.type === 'article' && v.source === 'cryptobriefing')) ||
      ![v.headline, v.summary].every(text => typeof text === 'string' && text === articleText(text)) ||
      !articleTopic(asset, v) || (v.fragmentOnly !== undefined && typeof v.fragmentOnly !== 'boolean')) return false;
  const created = parseInstant(v.createdAt), updated = parseInstant(v.updatedAt);
  const observed = parseInstant(v.observedAt), available = parseInstant(v.versionAvailableAt);
  return Boolean(created && updated && observed && available && compareInstant(created, updated) <= 0 &&
    compareInstant(updated, available) <= 0 && (v.availabilityBasis === 'observed'
      ? compareInstant(available, observed) === 0
      : (v.availabilityBasis === 'provider' || v.availabilityBasis === 'reported' &&
        compareInstant(available, updated) === 0) && compareInstant(available, observed) <= 0));
}

const token = id => typeof id === 'string' && /^[a-zA-Z0-9_-]{43}$/.test(id);
const validExclusion = v => validArticleId(v?.articleId) && parseInstant(v.knownAt) &&
  ['unverified', 'retired', 'out_of_scope'].includes(v.reason) &&
  (v.detail === undefined || ['language', 'topic', 'source', 'version'].includes(v.detail));

// A review can show a price without a contemporaneous cap or volume.
// Missing measurements are explicit and never borrowed from another hour.
function validSeries(rows, bucketEnd, fetchedAt, review = false, period = 'current') {
  const from = period === 'after' ? bucketEnd + 1 : bucketEnd - (period === 'week' ? 172 : 28) * HOUR;
  const to = period === 'after' ? bucketEnd + reviewSpan : period === 'week' ? bucketEnd - 28 * HOUR - 1 : bucketEnd;
  const through = Math.min(to, fetchedAt);
  return Array.isArray(rows) && rows.length > 0 && rows.length <= (period === 'current' ? 64 : 192) && rows.every((row, i) =>
    exact(row, ['at', 'priceUsd', 'marketCapUsd', 'volume24hUsd']) &&
    stamp(row.at) && row.at >= from && row.at <= through &&
    (!i || row.at > rows[i - 1].at) &&
    Number.isFinite(row.priceUsd) && row.priceUsd > 0 &&
    ((review && row.marketCapUsd === null) || (Number.isFinite(row.marketCapUsd) && row.marketCapUsd > 0)) &&
    ((review && row.volume24hUsd === null) || (Number.isFinite(row.volume24hUsd) && row.volume24hUsd >= 0)));
}

export function coinGeckoContext(snapshot, end) {
  const {coinGecko, window, fetchedAt} = snapshot;
  if (coinGecko === undefined) return undefined;
  const review = snapshot.reviewVersion === 1;
  if (!validSeries(coinGecko, window?.to - (review ? reviewSpan : 0), fetchedAt, review)) return null;
  const atOrBefore = time => coinGecko.findLast(row => row.at <= time && time - row.at <= 90 * 60_000);
  const current = atOrBefore(end);
  const previous = current && atOrBefore(current.at - DAY);
  return current && (previous || review) ? {current, previous:previous ?? null} : null;
}

// Both parties know the last closed bar, but only the extension knows the
// fill in [end, end + 5m). Use the common part of every possible week on
// each side. Never label an article in the fill's unfinished bar as later.
const tradeBar = 300_000;
function reviewWindow(context, snapshot) {
  const window = evidenceWindow(context);
  if (!window || context.review?.kind !== 'trade' || snapshot?.tradeReview !== true) return window;
  if (context.end - context.start !== tradeBar || window.to >= context.end + tradeBar) return null;
  return {from:context.end + tradeBar - reviewSpan, to:context.end, subMs:'', trade:true};
}

// The chart and the trade input use the same measurements relative to the
// last verified pre-fill observation. The daily baseline stays in its pair.
function trendSamples(snapshot, end, current) {
  if (!current || current.at > end) return null;
  const {coinGeckoWeek, fetchedAt} = snapshot;
  const week = validSeries(coinGeckoWeek, snapshot.window?.to - reviewSpan, fetchedAt, true, 'week') ?
    coinGeckoWeek : [];
  const prices = [...week, ...snapshot.coinGecko].filter(row => row.at <= current.at);
  const near = hours => {
    const target = current.at - hours * HOUR;
    return prices.find(row => Math.abs(row.at - target) <= HOUR / 3);
  };
  return {prices, hour:near(1), sixHours:near(6), week:near(168)};
}

function laterPrices(snapshot, end) {
  const bucketEnd = snapshot.window?.to - reviewSpan;
  const rows = [];
  for (const [period, series] of [['current', snapshot.coinGecko], ['after', snapshot.coinGeckoAfter]]) {
    if (validSeries(series, bucketEnd, snapshot.fetchedAt, true, period))
      rows.push(...series.filter(row => row.at >= end + tradeBar && row.at <= end + reviewSpan));
  }
  // Hourly samples need not be on the hour. Keep their actual timestamps,
  // including the latest available observation for a recent trade.
  if (rows.length <= 4) return rows;
  const points = new Set();
  for (const hours of [1, 6, 24]) {
    const target = end + hours * HOUR;
    const near = rows.reduce((a,b) => Math.abs(a.at - target) <= Math.abs(b.at - target) ? a : b);
    if (Math.abs(near.at - target) <= HOUR) points.add(near);
  }
  if (!points.size) points.add(rows[0]);
  points.add(rows.at(-1));
  return [...points];
}

// Use the same date filters, duplicates and ordering for links and citations.
// Only fixed topic labels and dates can enter the model's archive array.
function reviewNews(snapshot, context, selection, window) {
  const display = {}, archive = [], laterArchive = [];
  if (window && snapshot.geckoNews !== undefined) {
    display.geckoNews = snapshot.geckoNews?.filter(item =>
      validGeckoHeadline(item, window.from + (window.subMs ? 1 : 0), Math.min(window.to, snapshot.fetchedAt))) ?? null;
  }
  if (window && snapshot.archiveNews !== undefined) {
    // The server knows only the rounded hour. Assign each headline locally
    // by publication date and never backdate a later edit into the prior week.
    const prior = [], later = [];
    const from = window.from + (window.subMs ? 1 : 0);
    const through = Math.min(window.to + reviewSpan, snapshot.fetchedAt);
    for (const item of snapshot.archiveNews ?? []) {
      const before = item.publishedAt <= window.to;
      if (window.trade && !before && item.publishedAt < window.to + tradeBar) continue;
      if (validArchiveHeadline(item, from, before ? Math.min(window.to, through) : through) &&
          mentions(context.asset, item.title))
        (before ? prior : later).push(item);
    }
    const titles = new Set(), urls = new Set();
    function unique(item) {
      const title = (item.title ?? item.headline).toLowerCase();
      const url = item.url || item.originalUrl;
      const duplicate = titles.has(title) || urls.has(url);
      titles.add(title);
      if (url) urls.add(url);
      return !duplicate;
    }
    // Prefer existing full articles and indexed records. A later record
    // must never suppress a result that was visible at the selection.
    for (const row of [...selection.articles, ...selection.omitted, ...(display.geckoNews ?? [])]) unique(row);
    display.archiveNews = snapshot.archiveNews === null ? null :
      prior.sort((a,b) => b.publishedAt - a.publishedAt).filter(unique).slice(0, 20);
    for (const row of selection.followUp ?? []) unique(row);
    display.archiveFollowUp = later.sort((a,b) => a.publishedAt - b.publishedAt).filter(unique).slice(0, 20);
    if (snapshot.archiveReview === true && (context.review.kind === 'candle' || window.trade) && display.archiveNews) {
      function classify(item, target, following) {
        const at = item.revisedAt ?? item.publishedAt;
        if ((!following && at >= context.end) || (window.trade && target.length >= 10) || unsafe(item.title)) return item;
        const topics = archiveTopics(item.title);
        if (!topics.length) return item;
        const ref = (following ? 'B' : 'A') + (target.length + 1);
        target.push({ref, topics, publishedAt:new Date(item.publishedAt).toISOString(),
          availableAt:new Date(at).toISOString(), relation:following ? 'later' : at < context.start ? 'before' : 'inside',
          ...(!following && selection.coinGecko && {reportedAfterCoinGecko:at > selection.coinGecko.current.at})});
        return {...item, ref};
      }
      display.archiveNews = display.archiveNews.map(item => classify(item, archive, false));
      if (window.trade) display.archiveFollowUp = display.archiveFollowUp.map(item => classify(item, laterArchive, true));
    }
  }
  return {display, archive, laterArchive};
}

// The server sees a rounded hour, so neither the graph nor comparisons
// may use the rest of that hour after the selected close.
export function reviewDisplay(snapshot, context, selection) {
  if (!context.review || snapshot.reviewVersion !== 1 || selection.reason === 'pool_changed') return {};
  const {display} = reviewNews(snapshot, context, selection, reviewWindow(context, snapshot));
  const current = selection.coinGecko?.current;
  const samples = trendSamples(snapshot, context.end, current);
  if (!samples) return display;
  const {prices, hour, sixHours, week} = samples;
  display.trend = { hour:hour?.priceUsd, sixHours:sixHours?.priceUsd, week:week?.priceUsd };
  const day = prices.filter(row => current.at - row.at <= DAY + HOUR / 3);
  // A gap must not look like an uninterrupted path or a full day's range.
  if (day[0]?.at === selection.coinGecko.previous?.at && day.length > 1 && day.every((row, i) =>
    !i || row.at - day[i - 1].at <= 1.5 * HOUR)) {
    display.trend.day = day.map(({at, priceUsd}) => [at, priceUsd]);
  }
  return display;
}

const afterObservation = (date, pair) => compareInstant(parseInstant(date), {time:pair.current.at}) > 0;

export function validPage(query, page, now = Date.now(), firstPage = page) {
  const expected = searchWindow(query);
  if (page?.version !== 1 || page.asset !== query.asset || !isMarketSymbol(query.asset) ||
      ![undefined,1].includes(query.reviewVersion) || page.reviewVersion !== query.reviewVersion ||
      (page.reviewDetail !== undefined && (page.reviewVersion !== 1 || page.reviewDetail !== true)) ||
      page.window?.from !== expected.from || page.window?.to !== expected.to ||
      !token(page.snapshotId) || !(page.cursor === null || token(page.cursor)) ||
      !stamp(page.fetchedAt) || page.fetchedAt > now + 60_000 || !stamp(page.expiresAt) ||
      page.expiresAt <= Math.max(now, page.fetchedAt) || page.expiresAt > now + 360_000 ||
      ![undefined, null, 'gpt-6.1-terra'].includes(page.model) ||
      ![undefined, 'on_demand'].includes(page.searchMode) ||
      (page.discoveredPool !== undefined && !validSpotMarket(query.asset, page.discoveredPool)) ||
      (page.coinGecko != null && !validSeries(page.coinGecko, query.bucketEnd, page.fetchedAt, page.reviewVersion === 1)) ||
      (page !== firstPage && (page.coinGecko === undefined || firstPage.coinGecko === undefined ?
        page.coinGecko !== firstPage.coinGecko : canonical(page.coinGecko) !== canonical(firstPage.coinGecko))) ||
      !Array.isArray(page.versions) || !Array.isArray(page.exclusions) ||
      page.versions.length + page.exclusions.length > 50) return false;
  const {from, to} = page.window;
  // Supplemental data travels only on the first review page.
  if (page.coinGeckoWeek !== undefined || page.geckoNews !== undefined || page.archiveNews !== undefined ||
      page.archiveReview !== undefined || page.tradeReview !== undefined || page.coinGeckoAfter !== undefined) {
    if (page !== firstPage || query.reviewVersion !== 1 ||
        (page.tradeReview !== undefined && (page.tradeReview !== true || query.hours !== 25)) ||
        (page.coinGeckoAfter !== undefined && (page.tradeReview !== true ||
          !validSeries(page.coinGeckoAfter, query.bucketEnd, page.fetchedAt, true, 'after'))) ||
        (page.archiveReview !== undefined && (page.archiveReview !== true || !page.archiveNews?.length)) ||
        (page.coinGeckoWeek !== undefined && (!page.coinGecko ||
          !validSeries(page.coinGeckoWeek, query.bucketEnd, page.fetchedAt, true, 'week'))) ||
        (page.geckoNews != null && (!Array.isArray(page.geckoNews) || page.geckoNews.length > 20 ||
          !page.geckoNews.every(item => validGeckoHeadline(item, from, Math.min(to, page.fetchedAt))))) ||
        (page.archiveNews != null && (!Array.isArray(page.archiveNews) || page.archiveNews.length > 40 ||
          !page.archiveNews.every(item => validArchiveHeadline(item, from, Math.min(to, page.fetchedAt)))))) return false;
  }
  const inBounds = at => at && at.time >= from &&
    compareInstant(at, {time:Math.min(to, page.fetchedAt)}) <= 0;
  const interval = g => exact(g, ['from', 'to', 'reason']) && stamp(g.from) && stamp(g.to) && g.from >= from &&
    g.from < g.to && g.to <= to + 1 && typeof g.reason === 'string' && /^[a-z_]{1,64}$/.test(g.reason);
  return ['snapshotId', 'fetchedAt', 'expiresAt', 'model', 'searchMode', 'discoveredPool', 'reviewVersion', 'reviewDetail'].every(key => page[key] === firstPage[key]) &&
    ['coveredIntervals', 'gaps'].every(key => Array.isArray(page[key]) && page[key].every(interval) &&
      (page === firstPage || canonical(page[key]) === canonical(firstPage[key]))) &&
    (page.searchMode !== 'on_demand' || page.coveredIntervals.length === 0) &&
    page.versions.every(v => validVersion(v, query.asset) && (v.type === undefined || page.reviewVersion === 1) &&
      (v.availabilityBasis === 'reported') === (page.searchMode === 'on_demand') && inBounds(parseInstant(v.versionAvailableAt)) &&
      compareInstant(parseInstant(v.observedAt), {time:page.fetchedAt}) <= 0) &&
    page.exclusions.every(v => validExclusion(v) && inBounds(parseInstant(v.knownAt)));
}

// Intervals are integer milliseconds, half-open. The point T is included.
// Infer missing coverage too: an absent interval is not proof of zero articles.
function gapsWithin({from, to}, {coveredIntervals, gaps, searchMode}) {
  const end = to + 1;
  const clip = ranges => ranges.filter(g => g.from < end && g.to > from)
    .map(g => ({from:Math.max(from, g.from), to:Math.min(end, g.to), reason:g.reason}));
  const result = clip(gaps);
  // An on-demand query has no historical observation coverage to infer.
  // Only explicit incomplete-query intervals can block this selection.
  if (searchMode === 'on_demand') return result;
  let next = from;
  for (const range of [...result, ...clip(coveredIntervals)].sort((a, b) => a.from - b.from)) {
    if (range.from > next) result.push({from:next, to:range.from, reason:'missing'});
    next = Math.max(next, range.to);
  }
  if (next < end) result.push({from:next, to:end, reason:'missing'});
  return result.sort((a, b) => a.from - b.from);
}

const byId = (a, b) => compareArticleIds(a.articleId, b.articleId);
const byTime = (a, b) => compareInstant(parseInstant(a.versionAvailableAt), parseInstant(b.versionAvailableAt));

// Treat a missing or conflicting revision as an event, never as permission
// to fall back to an earlier revision of the same ID.
function latestVersions({versions, exclusions}, asset, lower, upper) {
  const changes = [];
  let invalid = 0;
  function add(item, date, version) {
    const at = parseInstant(date);
    if (!at) { invalid++; return; }
    if (compareInstant(at, lower) < 0 || compareInstant(at, upper) > 0) return;
    changes.push({item, at, version});
  }
  for (const row of versions) add(row, row?.versionAvailableAt, true);
  for (const row of exclusions) add(row, row?.knownAt, false);
  const latest = new Map();
  for (const {item, at, version} of changes.sort((a, b) => compareInstant(a.at, b.at))) {
    const id = item.articleId, prev = latest.get(id);
    const updated = version ? parseInstant(item.updatedAt) : null;
    const conflict = prev && compareInstant(prev.at, at) === 0 &&
      (prev.reason === 'unverified' || canonical(prev.item) !== canonical(item));
    const backwards = updated && prev?.updated && compareInstant(updated, prev.updated) < 0;
    let reason;
    if (conflict || backwards || !(version ? validVersion(item, asset) : validExclusion(item))) {
      reason = 'unverified';
    } else if (!version) {
      reason = item.reason === 'out_of_scope' && item.detail ? item.detail : item.reason;
    } else if (compareInstant(updated, lower) < 0) {
      reason = 'stale';
    }
    latest.set(id, {item, at, reason, updated:backwards || !updated ? prev?.updated : updated});
  }
  return {latest, invalid};
}

export function selectEvidence(context, response, market) {
  const window = reviewWindow(context, response);
  const result = {articles:[], refs:[], omitted:[], excluded:{}, unverified:0, gaps:[], reason:null};
  if (!window || !['versions', 'exclusions', 'coveredIntervals', 'gaps'].every(k => Array.isArray(response?.[k])))
    return {...result, reason:window ? 'partial' : 'boundary'};
  const {asset, start, end, review} = context;
  if (review && (!validReview(review) || response.reviewVersion !== 1 ||
      (review.kind === 'candle' && (window.to !== end || window.subMs))))
    return {...result, reason:'boundary'};
  // The chart and news search resolve the ticker at different instants.
  // Keep article-only searches available when there is no spot candle.
  if (market?.pool && response.discoveredPool !== undefined && response.discoveredPool !== market.pool)
    return {...result, reason:'pool_changed'};
  if (response.coinGecko !== undefined) result.coinGecko = coinGeckoContext(response, end);
  const lower = {time:window.from, subMs:window.subMs}, upper = {time:window.to, subMs:window.subMs};
  const {latest, invalid} = latestVersions(response, asset, lower, upper);
  if (review) {
    // Hindsight has its own references. Later changes cannot withdraw or
    // rewrite earlier evidence, or enter market and candle assessments.
    const until = {time:upper.time + reviewSpan, subMs:upper.subMs};
    const later = latestVersions(response, asset, window.trade ? {time:end + tradeBar} : upper, until).latest;
    result.followUp = [...later.values()].filter(({at, reason}) => !reason && compareInstant(at, upper) > 0 &&
      compareInstant(at, {time:response.fetchedAt}) <= 0)
      .map(({item}) => ({...item, url:articleURL(item.url, item.source), updated:
        compareInstant(parseInstant(item.createdAt), parseInstant(item.updatedAt)) < 0}))
      .sort((a, b) => byTime(a, b) || byId(a, b));
    if (window.trade) {
      const articles = [], seen = new Set();
      for (const item of result.followUp) {
        if (item.source !== 'cryptobriefing' || parseInstant(item.createdAt).time < end + tradeBar ||
            sendIssue(item, true) || seen.has(item.headline)) continue;
        seen.add(item.headline);
        item.ref = 'L' + (articles.length + 1);
        articles.push(item);
        if (articles.length === 2) break;
      }
      result.retrospective = {coinGecko:laterPrices(response, end), articles, archive:[]};
      const samples = trendSamples(response, end, result.coinGecko?.current);
      if (samples) {
        const prior = [samples.week, samples.sixHours, samples.hour].filter(Boolean);
        if (prior.length) result.retrospective.priorObservations = prior;
      }
    }
  }
  // Compare only versions present in this search. A publication date alone
  // cannot establish that the previous text was known at the opening fill.
  const opened = context.phase === 'close' && stamp(context.openedAt) &&
    {time:context.openedAt, subMs:context.openedSubMs ?? ''};
  const opening = opened && latestVersions(response, asset, {...opened, time:opened.time - DAY}, opened).latest;
  result.unverified = invalid;
  result.gaps = gapsWithin(window, response);
  const exclude = key => { result.excluded[key] = (result.excluded[key] ?? 0) + 1; };
  const candidates = [];
  for (const {item, at, reason, updated} of latest.values()) {
    if (reason === 'unverified') result.unverified++;
    else if (reason) exclude(reason);
    else candidates.push({...item, url:articleURL(item.url, item.source), updated:compareInstant(parseInstant(item.createdAt), updated) < 0,
      relation:at.time < start ? 'before' : at.time < end ? 'inside' : 'after'});
  }
  // Deduplicate the T-specific active set, keeping the earliest appearance.
  const seen = new Set(), unique = [];
  for (const item of candidates.sort((a, b) => byTime(a, b) || byId(a, b))) {
    const key = JSON.stringify([item.url, item.headline, item.summary]);
    if (seen.has(key)) exclude('duplicate');
    else { seen.add(key); unique.push(item); }
  }
  const priority = item => !review && item.relation !== 'before' ? 1 : 0;
  let before = 0, ineligible = false;
  for (const item of unique.sort((a, b) => priority(a) - priority(b) || byTime(b, a) || byId(a, b))) {
    if (opened) {
      const at = parseInstant(item.versionAvailableAt);
      const ambiguous = context.openedAfterMs && !opened.subMs && at.time === opened.time;
      const prior = opening.get(item.articleId);
      item.newSinceOpen = !ambiguous && compareInstant(at, opened) > 0;
      item.revisedSinceOpen = !!(item.newSinceOpen && prior && !prior.reason &&
        prior.item.versionHash !== item.versionHash);
    }
    const issue = sendIssue(item, !!review);
    if (item.relation === 'before') {
      before++;
      if (issue) ineligible = true;
    }
    // Reserve two of the five summaries for later developments in a trade
    // review. The earlier sample is independent of their availability.
    if (issue || result.articles.length >= (window.trade ? 3 : 5)) result.omitted.push({...item, reason:issue ?? 'limit'});
    else result.articles.push(item);
  }
  result.articles.sort((a, b) => byTime(a, b) || byId(a, b)).forEach((item, index) => {
    item.ref = 'F' + (index + 1);
    if (result.coinGecko) item.reportedAfterCoinGecko = afterObservation(item.versionAvailableAt, result.coinGecko);
    const {ref, articleId, versionHash, relation} = item;
    result.refs.push({ref, articleId, versionHash, relation});
  });
  if (context.afterMs && !context.subMs) result.reason = 'boundary';
  else if (response.cursor !== null) result.reason = 'partial';
  else if (review) {
    if ((review.kind === 'candle' || window.trade) && response.archiveReview === true) {
      const {archive, laterArchive} = reviewNews(response, context, result, window);
      if (archive.length) result.archive = archive;
      if (window.trade) result.retrospective.archive = laterArchive;
    }
    if (!market || market.start !== start || market.end !== end ||
        (!market.price && !result.coinGecko && !result.articles.length && !result.archive &&
          !hasLaterEvidence(result.retrospective))) result.reason = 'no_price';
    if (result.gaps.length) result.warning = 'gap';
    else if (result.unverified) result.warning = 'unverified';
    else if (!unique.length && !result.archive) result.warning = 'no_articles';
    else if (!result.articles.length && !result.archive) result.warning = 'ineligible';
    else if (!result.coinGecko) result.warning = 'coin_gecko';
  } else if (result.gaps.length) result.reason = 'gap';
  else if (result.unverified) result.reason = 'unverified';
  else if (!unique.length) result.reason = 'no_articles';
  else if (!before) result.reason = 'background_only';
  else if (before > 5) result.reason = 'too_many';
  else if (ineligible) result.reason = 'ineligible';
  else if (!market?.price || !Number.isFinite(Number(market.price)) || market.start !== start || market.end !== end)
    result.reason = 'no_price';
  else if (Number(market.price) === 0) result.reason = 'flat';
  else if (result.coinGecko === null) result.reason = 'coin_gecko';
  return result;
}

function hasLaterEvidence(later) {
  return later && (later.coinGecko.length || later.articles.length || later.archive.length);
}

// Construct an allowlisted model object, not the snapshot or UI projection.
export function modelInput(asset, locale, market, articles, coinGecko, review, archive, retrospective) {
  const {pool, basis, start, end, price, volume, venue} = market;
  if (review !== undefined && !validReview(review)) throw new TypeError('Invalid review');
  const trade = review?.kind === 'trade' && !!retrospective;
  const useArchive = (review?.kind === 'candle' || trade) && archive?.length;
  const reports = trade ? [...articles, ...retrospective.articles] : articles;
  const reported = (reports.length || useArchive || (trade && retrospective.archive.length)) &&
    reports.every(v => v.availabilityBasis === 'reported');
  const topic = ({ref, topics, publishedAt, availableAt, relation}) =>
    ({ref, topics, publishedAt, availableAt, relation,
      ...(relation !== 'later' && coinGecko && {reportedAfterCoinGecko:afterObservation(availableAt, coinGecko)})});
  const observation = ({at, priceUsd, marketCapUsd, volume24hUsd}) => ({at, priceUsd, marketCapUsd, volume24hUsd});
  return {asset, locale, ...(review && {review}), ...(coinGecko && {coinGecko}),
    ...(useArchive && {archive:archive.map(topic)}),
    ...(trade && retrospective.priorObservations?.length && {priorObservations:retrospective.priorObservations.map(observation)}),
    ...(trade && hasLaterEvidence(retrospective) && {retrospective:{
      coinGecko:retrospective.coinGecko.map(observation),
      articles:retrospective.articles.map(({ref, source, type, headline, summary, createdAt, versionAvailableAt}) =>
        ({ref, source, ...(type && {type}), headline, summary, publishedAt:createdAt, availableAt:versionAvailableAt})),
      archive:retrospective.archive.map(topic),
    }}),
    ...(reported && {evidenceBasis:'reported_dates'}),
    market:review && !pool ? {start, end} : {pool, basis, start, end, price, volume, venue:venue && {
    basis:venue.basis, unit:venue.unit, change:venue.change, spread:venue.spread,
  }}, articles:articles.map(({ref, source, type, headline, summary, versionAvailableAt, relation}) =>
    ({ref, source, ...(review && type && {type}), headline, summary, availableAt:versionAvailableAt, relation,
      ...(coinGecko && {reportedAfterCoinGecko:afterObservation(versionAvailableAt, coinGecko)})}))};
}

export function validSummary(text, locale, limit = 100, review = false) {
  if (typeof text !== 'string' || !text.trim() || [...text].length > limit || unsafe(text) ||
      /[\p{N}\[\]{}]|\b(?:buy|sell|invest|recommended|recommendation|verdict|price target)\b|今すぐ|目標価格/iu.test(text) ||
      /\b(?:guaranteed profits?|risk[- ]free returns?|sure win)\b|必ず(?:儲かる|勝つ|利益)|利益を保証/iu.test(text)) return false;
  // In the older event classifier only the local table may assign a
  // verdict. In a review the assessment itself can discuss alignment.
  if (!review && /\b(?:aligned|divergent)\b|整合|逆行|判断保留/iu.test(text)) return false;
  return locale === 'ja' ? /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Han}]/u.test(text) :
    locale === 'en' && /[a-z]/i.test(text) && !/[^\p{Script=Latin}\p{Script=Common}\p{M}]/u.test(text);
}

// Check only explicit statements. Negated decisions are not approvals or
// rejections, and a mixed account cannot prove either stage on its own.
function decisionClaims(text) {
  const affirmative = text.replace(/\b(?:not|never)\s+(?:yet\s+)?(?:been\s+)?(?:approved|granted|rejected|denied)\b/gi, '');
  return {
    approved: /\b(?:approves|approved|granted|greenlit|cleared)\b|(?:承認|認可)(?:された|した|を受けた|済)/i.test(affirmative),
    rejected: /\b(?:rejects|rejected|denies|denied)\b|(?:却下|否決)(?:された|した|を受けた|済)/i.test(affirmative),
  };
}

// A valid enum can still turn a pending filing into a decision or a venue
// restriction into a chain outage. Reject clear mismatches only. Never infer
// the effect from keywords, or use the market to repair a model response.
function consistentEvent(article, {channel, stage, summary, effect}) {
  const source = article.headline + ' ' + article.summary;
  const filing = /\b(?:files? for|filed|filing|submit(?:s|ted)?|application|seeks? approval)\b/i.test(source);
  const pending = /\b(?:pending|under review|awaiting (?:a |the )?(?:decision|approval)|no decision|not (?:yet )?(?:been )?approved)\b/i.test(source);
  if (filing || pending || /\bETFs?\b/i.test(source)) {
    const stated = decisionClaims(source), claimed = decisionClaims(summary);
    if (stated.approved && !stated.rejected && (stage === 'rejected' || claimed.rejected)) return false;
    if (stated.rejected && !stated.approved && (stage === 'approved' || claimed.approved)) return false;
    if ((filing || pending) && !stated.approved && !stated.rejected) {
      if (['approved', 'rejected'].includes(stage) || claimed.approved || claimed.rejected) return false;
      if (pending && /\b(?:ETF|application|proposal|filing)\b/i.test(source) && effect !== 'unknown') return false;
    }
  }

  const transferPause = /\b(?:exchange|trading platform)\b/i.test(source) && /\b(?:withdrawals?|deposits?)\b/i.test(source) &&
    /\b(?:paus(?:es?|ed)|suspend(?:s|ed)?|halt(?:s|ed)?|suspension)\b/i.test(source);
  const chainOutage = /\b(?:outage|downtime|(?:network|chain|blockchain|protocol|block production) (?:is |remains? )?(?:down|offline|halted|stopped))\b/i;
  if (transferPause && !chainOutage.test(source) && (channel === 'network' ||
      chainOutage.test(summary) || /(?:ネットワーク|チェーン)(?:が|の)?(?:障害|停止)/.test(summary))) return false;

  const ongoing = /\b(?:ongoing outage|(?:remains?|still) (?:offline|down|suspended|halted|paused)|not (?:yet )?(?:been )?(?:resolved|restored|resumed))\b/i.test(source);
  const recovery = text => /\b(?:resolved|resumed|restored|recovered|restarted|back online|ended|lifted|fixed)\b|(?:復旧|再開|解消)(?:された|した|済)/i
    .test(text.replace(/\bnot (?:yet )?(?:been )?(?:resolved|restored|resumed)\b/gi, ''));
  if (ongoing && !recovery(source) && (stage === 'resolved' || recovery(summary))) return false;
  if (channel === 'network' && chainOutage.test(source)) {
    if (ongoing && !recovery(source) && effect === 'positive') return false;
    if (!ongoing && recovery(source) && (stage === 'active' || effect === 'negative')) return false;
  }
  return true;
}

export const reviewSections = Object.freeze(['market', 'news', 'risks']);
export const reviewTextLimit = 400;

function reviewRefs(refs, {articles, archive = []}) {
  const allowed = new Set([...articles, ...archive].map(article => article.ref));
  return Array.isArray(refs) && (!allowed.size || refs.length > 0) &&
    (!archive.length || archive.some(article => refs.includes(article.ref))) &&
    new Set(refs).size === refs.length && refs.every(ref => allowed.has(ref));
}

// Validate the strict schema again on receipt. Callers that know which format
// they requested must reject a missing detail or an unsolicited one.
export function validOutput(input, output, expectDetail) {
  if (input.review) {
    if (!exact(output, ['synthesis'])) return false;
    const detailed = expectDetail ?? Object.hasOwn(output.synthesis ?? {}, 'detail');
    if (!exact(output.synthesis, ['refs','summary', ...(detailed ? ['detail'] : []),
      ...(input.retrospective ? ['retrospective'] : [])])) return false;
    const {refs, summary, detail, retrospective} = output.synthesis;
    if (!reviewRefs(refs, input)) return false;
    const paragraphs = [summary];
    if (detailed) {
      if (!exact(detail, reviewSections)) return false;
      paragraphs.push(...reviewSections.map(key => detail[key]));
    }
    if (input.retrospective) {
      if (input.review.kind !== 'trade' || !exact(retrospective, ['refs','summary']) ||
          !reviewRefs(retrospective.refs, input.retrospective)) return false;
      paragraphs.push(retrospective.summary);
    }
    return paragraphs.every(text => validSummary(text, input.locale, reviewTextLimit, true)) &&
      new Set(paragraphs.map(text => text.trim())).size === paragraphs.length;
  }
  if (expectDetail) return false;
  if (!exact(output, input.coinGecko ? ['events', 'focus', 'synthesis'] : ['events', 'focus']) || !Array.isArray(output.events) ||
      output.events.length < 1 || output.events.length > 5 || output.events.length !== input.articles.length ||
      !['price', 'volume', 'venue'].includes(output.focus) || input.market[output.focus] == null) return false;
  if (input.coinGecko) {
    if (!exact(output.synthesis, ['refs', 'summary'])) return false;
    const {refs, summary} = output.synthesis;
    if (!Array.isArray(refs) || refs.length < 1 || refs.length > 5 || new Set(refs).size !== refs.length ||
        !refs.every(ref => input.articles.some(a => a.ref === ref && a.relation === 'before')) ||
        !validSummary(summary, input.locale, 280) || !summary.includes('CoinGecko') ||
        !/(?:\bpool\b|プール)/iu.test(summary)) return false;
  }
  return output.events.every((event, i) => {
    if (!exact(event, ['ref', 'summary', 'channel', 'stage', 'effect', 'uncertainty'])) return false;
    const {ref, summary, channel, stage, effect, uncertainty} = event;
    if (ref !== 'F' + (i + 1) || ref !== input.articles[i].ref ||
        !validSummary(summary, input.locale) ||
        !['demand', 'supply', 'liquidity', 'network', 'regulation', 'other'].includes(channel) ||
        !['proposal', 'filed', 'approved', 'rejected', 'active', 'resolved', 'unclear'].includes(stage) ||
        !['positive', 'negative', 'unknown'].includes(effect) ||
        !['none', 'unconfirmed', 'ambiguous', 'insufficient'].includes(uncertainty)) return false;
    const uncertain = channel === 'other' || ['proposal', 'filed', 'unclear'].includes(stage);
    return (effect === 'unknown') === (uncertainty !== 'none') && (!uncertain || effect === 'unknown') &&
      consistentEvent(input.articles[i], event);
  });
}

// Only the local decision table sets the final verdict. M1 is the reference,
// M2 is supplemental, and focus can change display order only.
export function evaluateEvidence(input, output) {
  const result = {verdict:'withheld', support:[], counter:[], unknown:[], background:[], neutral:[]};
  const spot = Math.sign(Number(input.market.price));
  if (input.review || !spot || !validOutput(input, output)) return result;
  for (const [i, {ref, effect}] of output.events.entries()) {
    if (input.articles[i].relation !== 'before') result.background.push(ref);
    else if (effect === 'unknown') result.unknown.push(ref);
    else if ((effect === 'positive') === (spot > 0)) result.support.push(ref);
    else result.counter.push(ref);
  }
  const aligned = result.support.length, divergent = result.counter.length;
  const venue = Math.sign(Number(input.market.venue?.change));
  if (venue === 0) result.neutral.push('M3');
  if (venue === spot) result.support.push('M3');
  if (venue === -spot) result.counter.push('M3');
  if (result.unknown.length || !(aligned || divergent)) return result;
  if ((aligned && divergent) || venue === -spot) result.verdict = 'mixed';
  else result.verdict = aligned ? 'aligned' : 'divergent';
  return result;
}
