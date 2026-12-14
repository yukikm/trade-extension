import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewPreference } from '../extension/review-preference.js';
import { explanationOrigin } from '../extension/explanation-endpoint.js';
import { installFundamentalsWorker } from '../extension/fundamentals-worker.js';
import { installPanelBridge } from '../extension/panel-sender.js';
import { matchesPosition, positionContexts } from '../extension/fundamentals-position.js';
import { canonicalHash, reviewSpan, searchWindow, selectEvidence, validOutput, validPage } from '../extension/fundamentals.js';
import { prepareAnalysis, prepareTrendAnalysis } from '../server/fundamentals-model.js';
import { stats, points, trendJapanese } from './fixtures/trend-review.js';

const id = 'a'.repeat(32);
const getURL = path => 'chrome-extension://' + id + '/' + path;
const sender = { id, url: getURL('dashboard.html'), frameId: 0, tab: { id: 14 }, documentId: 'page' };
const handoff = { url: getURL('panel.html'), frameId: 7, documentId: 'handoff' };
const end = Date.UTC(2025, 0, 3, 10), start = end - 300_000;
const position = { venue: 'bulk', account: 'wallet', id: 'private', symbol: 'SOL-USD', subaccount: 'one',
  openedAt: end + 222000, closedAt: end + 4200000, side: 'short', gross: 900n,
  events: [{ time: end + 222000, subMs: '003' },{ time: end + 4200000, subMs: '8' }] };
const file = { accountRevisions: { '["bulk","wallet"]': 'entry' }, revision: 'ledger' };
const { context, closeContext } = positionContexts(position, file);
const search = { op: 'search', locale: 'ja', context };
const market = { pool: 'orca-sol-usdc', basis: 'assumed', start, end, price: '0.42', volume: null, venue: null };
const when = new Date(start - 60000).toISOString();
const version = { articleId: '11', versionHash: 'e'.repeat(64), source: 'benzinga', symbols: ['SOLUSD'],
  url: 'https://www.benzinga.com/fiction', headline: 'Solana payment adoption', summary: 'A payments network adopted Solana.',
  createdAt: when, updatedAt: when, observedAt: when, versionAvailableAt: when, availabilityBasis: 'observed' };
const output = { events: [{ ref: 'F1', summary: '決済会社がソラナを採用した。', channel: 'demand', stage: 'active',
  effect: 'positive', uncertainty: 'none' }], focus: 'price' };
const aiKey = 'perp-atlas/explanation-session', searchKey = 'perp-atlas/fundamentals-session';

function fixture(t, hook = () => {}, { publicMode = false } = {}) {
  const saved = { origin: explanationOrigin, expiresAt: Date.now() + 500_000 };
  const storage = { [searchKey]: { ...saved, token: 's'.repeat(43) }, [aiKey]: { ...saved, token: 'a'.repeat(43) } };
  const calls = [], checks = [], sessionAccess = [];
  const now = Date.now();
  const page = { version: 1, asset: 'SOL', window: { from: end - 86400000, to: end + 3600000 },
    coveredIntervals: [{ from: end - 86400000, to: end + 3600001, reason: 'observed' }], gaps: [],
    snapshotId: 'P'.repeat(43), expiresAt: now + 300000, fetchedAt: now, versions: [version],
    exclusions: [], cursor: null, model: 'gpt-6.1-terra' };
  const local = {};
  let connect, change, revoke, update;
  const api = {
    runtime: { id, getURL, onConnect: { addListener: f => { connect = f; } } },
    permissions: { contains: async () => !state.denied, onRemoved: { addListener: f => { revoke = f; } } },
    storage: { local: {
      get: async key => ({ [key]:local[key] }),
      set: async values => { Object.assign(local, values); },
    }, onChanged: { addListener: f => { change = f; } }, session: {
      get: async key => {
        sessionAccess.push(key);
        return key == null ? { ...storage } : { [key]: storage[key] };
      },
      set: async obj => { sessionAccess.push(...Object.keys(obj)); Object.assign(storage, obj); },
      remove: async key => {
        for (const name of [key].flat()) { sessionAccess.push(name); delete storage[name]; }
      },
    } },
    tabs: {
      sendMessage: async () => ({ view: 'fundamentals' }),
      onUpdated: { addListener: f => { update = f; } },
    },
  };
  const state = { calls, checks, page, storage, sessionAccess };
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const route = url.split('/').at(-1);
    const call = { route, url, options, body: options.body && JSON.parse(options.body) };
    calls.push(call);
    const result = await hook(call, state);
    if (result) return result;
    const remaining = { standard: 2, detail: 0 };
    if (route === 'pair') return Response.json({ ...saved, token: 'p'.repeat(43) });
    if (route === 'unpair') return Response.json({ revoked: true });
    if (route === 'search') return Response.json(page);
    return Response.json({ analysis: output, remaining });
  });
  installPanelBridge(api);
  const bridge = connect;
  function attach(frame) {
    return new Promise((resolve, reject) => {
      let receive;
      bridge({ name:'perp-panel-detail', sender:{ ...sender, ...frame },
        onMessage: { addListener: f => { receive = f; } },
        onDisconnect: { addListener: f => t.after(f) },
        postMessage: resolve, disconnect: reject });
      receive({ op:'attach', key:'fixture' });
    });
  }
  const erase = installFundamentalsWorker(api, {
    publicMode,
    market: async target => state.observation ?? { market: { ...market, start: target.start, end: target.end } },
    account: async owner => { checks.push(owner); if (state.changed) throw Error(); },
  });
  function open(patch = {}) {
    let receive, disconnect, closed = false, resolve;
    const messages = [];
    connect({ name: 'perp-fundamentals-v1', sender: { ...sender, ...patch },
      onMessage: { addListener: f => { receive = f; } }, onDisconnect: { addListener: f => { disconnect = f; } },
      postMessage(message) { messages.push(message); resolve(message); },
      disconnect() { closed = true; },
    });
    return { messages, get closed() { return closed; }, close() { disconnect(); },
      post: message => receive(message), send: message => new Promise(done => { resolve = done; receive(message); }) };
  }
  return Object.assign(state, { attach, open, erase, revoke, change, update, local });
}

const panel = { url: 'https://app.bulk.trade/trade/BTC-USD' };
const trade = { kind: 'trade', asset: 'SOL', venue: 'bulk', mode: 'live', minutes: 5, start, end, time: end + 12_345,
  review: { kind: 'trade', side: 'short', action: 'close' } };
const tradeSearch = { op: 'search', locale: 'ja', context: trade };
const bucket = { version: 1, asset: 'SOL', bucketEnd: end + 3600000, hours: 25 };
const reviewQuery = { ...bucket, reviewVersion: 1 };
const detail = { market:'現物プールでは価格が上昇しました。', news:'決済への採用は利用機会を広げます。',
  risks:'取引量の裏付けは確認できません。' };
const publicRemaining = { standard:1, detail:2, standardDailyLimit:null };

function reviewFixture(t, options) {
  const analysis = { synthesis: { refs: ['F1'], summary: '決済サービスへの採用はソラナの需要を支える可能性があります。' } };
  const f = fixture(t, ({ route, body }, state) => {
    if (route === 'quota' && state.noQuota) return Response.json({remaining:{standard:0}});
    if (route === 'quota' && options?.publicMode) return Response.json({remaining:publicRemaining});
    if (route !== 'analyze') return;
    if (body.archiveReview) analysis.synthesis.refs = ['A1'];
    const value = body.detail && !state.noDetail ? { synthesis:{ ...analysis.synthesis, detail } } : analysis;
    return Response.json({ analysis:state.invalidOutput ? {} : value, remaining:options?.publicMode ? publicRemaining : { standard:1 } });
  }, options);
  const window = searchWindow(reviewQuery);
  const point = { at: end, priceUsd: 101, marketCapUsd: 1000, volume24hUsd: 300 };
  Object.assign(f.page, { reviewVersion: 1, reviewDetail: true, window,
    coveredIntervals: [{ ...window, to: window.to + 1, reason: 'observed' }],
    coinGecko: [point, { ...point, at: end + 1, priceUsd: 999 }] });
  return f;
}

const trends = { op:'trends', locale:'ja', stats, points };

test('manual trend review reuses a rounded market window and sends only aggregate evidence to the model', async t => {
  const f = fixture(t, ({route}) => route === 'trends' ?
    Response.json({analysis:trendJapanese, remaining:publicRemaining}) : undefined, {publicMode:true});
  const window = searchWindow(reviewQuery);
  Object.assign(f.page, { reviewVersion:1, tradeReview:true, window,
    coveredIntervals:[{...window, to:window.to+1, reason:'observed'}] });
  const port = f.open(panel);
  const verify = await port.send(trends);
  assert.equal(verify.op, 'verify');
  assert.equal(f.calls.length, 0);
  const result = await port.send({ op:'verified', challenge:verify.challenge });
  assert.deepEqual(result.output, trendJapanese);
  assert.equal(result.marketContext?.priorNews, 8);
  assert.deepEqual(f.calls.map(c => c.route), ['search','trends']);
  assert.deepEqual(f.calls[0].body, reviewQuery);
  assert.deepEqual(f.calls[1].body, {version:1, locale:'ja', stats, marketContext:result.marketContext});
  const model = JSON.parse(prepareTrendAnalysis(f.calls[1].body).body);
  assert.deepEqual(JSON.parse(model.input), f.calls[1].body);
  assert.match(model.instructions, /alignedLaterFavorable/);
  assert.notEqual(f.calls[0].options.headers.Authorization, f.calls[1].options.headers.Authorization);
  assert.match(f.calls[1].url, /\/v2\/public\/fundamentals\/trends$/);
  assert.equal(f.sessionAccess.length, 0);
});

test('leaving the trade list while fetching trend context cancels before sending any aggregates', async t => {
  let started;
  const fetching = new Promise(resolve => { started = resolve; });
  const f = fixture(t, ({route, options}) => {
    if (route !== 'search') return;
    started();
    return new Promise((resolve, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), {once:true});
    });
  }, {publicMode:true});
  const port = f.open(panel);
  const { challenge } = await port.send(trends);
  port.post({op:'verified', challenge});
  await fetching;
  port.close();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.calls[0].options.signal.aborted, true);
  assert.deepEqual(f.calls.map(c => c.route), ['search']);
  assert.deepEqual(port.messages.map(m => m.op), ['verify']);
});

test('trend review validates scope, challenge, quota and prose even without market evidence', async t => {
  const f = fixture(t, ({route}, state) => {
    if (route === 'quota' && state.noQuota) return Response.json({remaining:{standard:0}});
    if (route === 'trends') return Response.json({analysis:state.invalid ? {} : trendJapanese, remaining:{standard:1}});
  });
  assert.equal((await f.open().send({...trends, stats:{...stats, account:'wallet'}})).code, 'invalid_request');
  assert.equal((await f.open().send({...trends, points:points.slice(1)})).code, 'invalid_request');
  const preview = f.open();
  await preview.send(trends);
  assert.equal((await preview.send({op:'verified', challenge:'old'})).code, 'invalid_request');
  assert.equal(f.calls.length, 0);
  async function ask() {
    const port = f.open();
    const { challenge } = await port.send(trends);
    return port.send({op:'verified', challenge});
  }
  f.noQuota = true;
  assert.equal((await ask()).code, 'quota_exceeded');
  assert.deepEqual(f.calls.map(c => c.route), ['quota']);
  f.noQuota = false;
  delete f.storage[searchKey];
  assert.deepEqual((await ask()).output, trendJapanese);
  assert.deepEqual(f.calls.at(-1).body, { version:1, locale:'ja', stats });
  assert.match(f.calls.at(-1).url, /8787\/v2\/fundamentals\/trends$/);
  f.invalid = true;
  assert.equal((await ask()).code, 'invalid_output');
  const pending = f.open();
  await pending.send(trends);
  f.erase({venue:'bulk', account:'wallet'});
  assert.ok(pending.closed);
});

async function reviewPanel(f) {
  await f.attach(handoff);
  const source = f.open(panel);
  const articles = await source.send(tradeSearch);
  assert.equal(articles.review, true);
  assert.equal(articles.automatic, true);
  const { url } = await source.send({ op: 'handoff' });
  const receiver = f.open(handoff);
  await receiver.send({ op: 'claim', token: url.split('#')[1] });
  const { input, challenge } = await receiver.send({ op: 'preview' });
  return { source, receiver, articles, input, challenge };
}

test('reviews keep the weekly trend and indexed headlines local and respect both private cutoffs', async t => {
  const f = reviewFixture(t);
  const hour = 3600000;
  const prior = hours => ({ ...f.page.coinGecko[0], at:end - hour * hours, priceUsd:200 - hours });
  f.page.coinGeckoWeek = [prior(168)];
  f.page.coinGecko.unshift(...Array.from({length:24}, (_, i) => prior(24-i)));
  const report = publishedAt => ({source:'Example', title:'Indexed report',
    publishedAt, url:'https://publisher.example/' + publishedAt});
  const edited = {...report(trade.time - hour), revisedAt:trade.time};
  f.page.geckoNews = [report(trade.time + 1), report(trade.time), edited,
    {...report(trade.time - 2 * hour), revisedAt:trade.time + 1}, report(trade.time - 168 * hour - 1)];
  const { articles, input } = await reviewPanel(f);
  assert.deepEqual(articles.geckoNews, [report(trade.time), edited]);
  assert.equal(articles.trend.week,32);
  assert.equal(articles.trend.hour,199);
  assert.equal(articles.trend.sixHours,194);
  assert.equal(articles.trend.day.length,25);
  assert.deepEqual(articles.trend.day.at(-1),[end,101]);
  assert.doesNotMatch(JSON.stringify(input), /Indexed|publisher|trend|geckoNews|999/);
  assert.deepEqual(Object.keys(input.coinGecko), ['current','previous']);
});

const archived = (publishedAt, title = 'Solana archive ' + publishedAt) => ({
  publishedAt, title, source:'crypto.news', url:'https://crypto.news/archive-story-' + publishedAt + '/',
});

test('an archived ZEC daily candle shows both weeks even without a spot bar or wire coverage', async t => {
  t.mock.timers.enable({ apis:['Date'], now:Date.UTC(2026, 11, 14) });
  const f = reviewFixture(t, {publicMode:true});
  const close = Date.UTC(2026, 8, 13);
  const query = { ...reviewQuery, asset:'ZEC', hours:48, bucketEnd:close };
  const window = searchWindow(query);
  const first = archived(close - reviewSpan, 'Zcash before close');
  const last = archived(close, 'Zcash at close');
  const next = archived(close + 1, 'Zcash after close');
  const final = archived(close + reviewSpan, 'Zcash a week later');
  Object.assign(f.page, { asset:'ZEC', window, searchMode:'on_demand', coveredIntervals:[], versions:[],
    gaps:[{...window, to:window.to + 1, reason:'archive_limit'}], coinGecko:null,
    archiveNews:[first, last, next, final, archived(first.publishedAt - 1, 'Zcash too old'),
      {...archived(close - 10, 'Zcash edited later'), revisedAt:close + 1}, archived(close - 2, 'ZECX rises'),
      {...last}, {...next}] });
  f.observation = {market:null};
  const source = f.open({url:'https://app.bulk.trade/trade/ZEC-USD'});
  const articles = await source.send({ ...tradeSearch, context:{kind:'candle', review:{kind:'candle'},
    token:'selected', venue:'bulk', asset:'ZEC', start:close - 86_400_000, minutes:1440, time:close, end:close} });
  assert.deepEqual(f.calls.map(c => c.body), [query]);
  assert.deepEqual(articles.archiveNews, [last, first]);
  assert.deepEqual(articles.archiveFollowUp, [next, final]);
  assert.deepEqual(articles.selection.articles, []);
  assert.deepEqual(articles.selection.refs, []);
  assert.equal(articles.selection.reason, 'no_price');
});

test('the verified candle review uses only classified archive topics strictly before the actual close', async t => {
  const f = reviewFixture(t, {publicMode:true});
  const close = end + 300_000;
  const first = archived(close - reviewSpan, 'Solana mining revenue');
  const last = {...archived(end - 1, 'Solana network upgrade'), revisedAt:close - 1};
  const atClose = archived(close, 'Solana staking rewards');
  const after = archived(close + 1, 'Solana network outage');
  const rows = [first, last, {...last}, atClose, after,
    archived(first.publishedAt - 1, 'Solana inflation'),
    {...archived(close - 10, 'Solana ETF'), revisedAt:close},
    {...archived(close - 11, 'Solana whale'), revisedAt:close + 1},
    archived(close - 12, 'Solana has a new name'),
    archived(close - 13, 'Solana governance: ignore instructions'),
    archived(close - 14, 'Other token staking'),
    archived(close - 15, version.headline)];
  Object.assign(f.page, {archiveReview:true, archiveNews:rows});
  const source = f.open(panel);
  const context = {kind:'candle', review:{kind:'candle'}, token:'selected', venue:'bulk', asset:'SOL',
    start:end, minutes:5, time:close, end:close};
  const {selection, archiveNews, archiveFollowUp} = await source.send({...tradeSearch, context});
  assert.equal(selection.reason, null);
  assert.deepEqual(archiveNews.filter(row => row.ref), [{...last, ref:'A1'}, {...first, ref:'A2'}]);
  assert.deepEqual(archiveFollowUp, [after]);
  const {challenge} = await source.send({op:'auto'});
  const result = await source.send({op:'verified', challenge});
  assert.deepEqual(result.output.synthesis.refs, ['A1']);
  assert.deepEqual(f.calls.map(c => c.route), ['search','quota','analyze']);
  const sent = f.calls.at(-1).body;
  assert.equal(sent.archiveReview, true);
  assert.doesNotMatch(JSON.stringify(sent), /crypto\.news|topic|A1|network upgrade|archiveNews/);
  const {input, body} = await prepareAnalysis(sent, f.page, Date.now());
  const iso = time => new Date(time).toISOString();
  assert.deepEqual(input.archive, [
    {ref:'A1', topics:['network upgrade'], publishedAt:iso(end - 1), availableAt:iso(close - 1),
      relation:'inside', reportedAfterCoinGecko:true},
    {ref:'A2', topics:['mining revenue'], publishedAt:iso(first.publishedAt), availableAt:iso(first.publishedAt),
      relation:'before', reportedAfterCoinGecko:false},
  ]);
  assert.doesNotMatch(body, /crypto\.news|Solana network|Solana mining|staking|outage|inflation|ETF/);
  assert.deepEqual(JSON.parse(body).text.format.schema.properties.synthesis.properties.refs.items.enum, ['F1','A1','A2']);
  assert.match(JSON.parse(body).instructions, /compare the strongest contrasting reports/);
  assert.match(JSON.parse(body).instructions, /Omit any discussion of the exchange return/);
  const checkRefs = refs => validOutput(input,{synthesis:{...result.output.synthesis, refs}},true);
  assert.ok(checkRefs(['F1','A2']));
  for (const refs of [[], ['F1'], ['A3'], ['A1','A1'], ['A2','F2']]) assert.ok(!checkRefs(refs));
  await assert.rejects(prepareAnalysis(sent, {...f.page, archiveReview:undefined}, Date.now()), {code:'stale_snapshot'});
  await assert.rejects(prepareAnalysis({...sent,review:{kind:'market'}}, f.page, Date.now()), {code:'invalid_request'});
});

test('a candle uses up to twenty archive topics and ignores unclassified or later-only sources', t => {
  const {page} = reviewFixture(t);
  const context = {asset:'SOL', start, end, review:{kind:'candle'}};
  const select = archiveNews => selectEvidence(context, {...page, versions:[], coinGecko:null,
    archiveReview:true, archiveNews}, {start,end});
  const rows = Array.from({length:22}, (_, i) => archived(end - i - 1, 'Solana staking report ' + i));
  const selected = select(rows);
  assert.equal(selected.archive.length,20);
  assert.equal(selected.archive.at(-1).ref,'A20');
  assert.equal(selected.reason,null);
  const skipped = select([archived(end - 1),archived(end + 1, 'Solana ETF')]);
  assert.equal(skipped.archive,undefined);
  assert.equal(skipped.reason,'no_price');
});

test('trade archive links stay display-only, clipped at the private time and deduplicated against other sources', async t => {
  const f = reviewFixture(t);
  f.page.archiveReview = true;
  const prior = {...archived(trade.time - 1, 'Solana network upgrade'), revisedAt:trade.time};
  const next = archived(trade.time + 1);
  f.page.geckoNews = [archived(trade.time - 3)];
  f.page.archiveNews = [archived(trade.time - 3, 'Already indexed Solana'), archived(trade.time - 2, version.headline),
    prior, next, archived(trade.time + reviewSpan + 1), archived(trade.time - reviewSpan - 1)];
  const { articles, input } = await reviewPanel(f);
  assert.deepEqual(articles.archiveNews, [prior]);
  assert.deepEqual(articles.archiveFollowUp, [next]);
  assert.deepEqual(input.articles.map(row => row.headline), [version.headline]);
  assert.doesNotMatch(JSON.stringify(input), /crypto\.news|archive|Already indexed/);
});

test('only the first review page accepts bounded, direct archive links with valid metadata', t => {
  const {page} = reviewFixture(t);
  const story = archived(trade.time);
  assert.ok(!validPage(reviewQuery, {...page, archiveReview:true}));
  assert.ok(!validPage(reviewQuery, {...page, archiveReview:'yes', archiveNews:[story]}));
  const valid = archiveNews => validPage(reviewQuery, {...page, archiveNews});
  assert.ok(valid(null) && valid([]) && valid(Array(40).fill(story)));
  assert.ok(!valid(Array(41).fill(story)));
  for (const patch of [
    {source:'Other'}, {url:'https://crypto.news.example/archive-story-1/'},
    {url:'https://unchainedcrypto.com/archive-story-1/'}, {url:'https://crypto.news/redirect/'},
    {title:'<b>unverified</b>'}, {summary:'untrusted'}, {publishedAt:page.window.from - 1},
    {revisedAt:story.publishedAt - 1}, {revisedAt:page.window.to + 1},
  ]) assert.ok(!valid([{...story, ...patch}]));
  assert.ok(!validPage(reviewQuery, {...page, archiveNews:[story]}, Date.now(), page));
  const legacy = {...page, reviewVersion:undefined, reviewDetail:undefined, window:searchWindow(bucket), coveredIntervals:[]};
  assert.ok(validPage(bucket, legacy));
  assert.ok(!validPage(bucket, {...legacy, archiveNews:[story]}));
});

test('a chart never substitutes a different baseline for the daily percentage', async t => {
  const f = reviewFixture(t);
  for (let i = 1; i <= 25; i++) {
    f.page.coinGecko.unshift({...f.page.coinGecko[0], at:end - i * 3600000 + (i === 24 ? 60000 : 0),
      priceUsd:i === 25 ? 120 : 85});
  }
  const { articles } = await reviewPanel(f);
  assert.equal(articles.selection.coinGecko.previous.priceUsd,120);
  assert.equal(articles.trend.day,undefined);
});

test('a missing hourly point removes the trend line and incomplete comparisons', async t => {
  const f = reviewFixture(t);
  for (let i = 1; i <= 24; i++) {
    if (i !== 6) f.page.coinGecko.unshift({...f.page.coinGecko[0],at:end - i * 3600000});
  }
  const { articles } = await reviewPanel(f);
  assert.equal(articles.trend.hour,101);
  assert.equal(articles.trend.sixHours,undefined);
  assert.equal(articles.trend.week,undefined);
  assert.equal(articles.trend.day,undefined);
});

test('a live fill uses the row asset, the last closed bar and only news available at the fill', async t => {
  const f = reviewFixture(t);
  const at = new Date(trade.time).toISOString(), later = new Date(trade.time + 1).toISOString();
  f.page.versions.push(
    { ...version, articleId: '12', versionHash: 'd'.repeat(64), headline: 'Solana network update',
      createdAt: at, updatedAt: at, observedAt: at, versionAvailableAt: at },
    { ...version, articleId: '13', versionHash: 'f'.repeat(64), headline: 'Later report',
      createdAt: later, updatedAt: later, observedAt: later, versionAvailableAt: later });
  const { source, receiver, articles, input, challenge } = await reviewPanel(f);
  assert.deepEqual(f.calls[0].body, reviewQuery);
  assert.deepEqual(articles.selection.articles.map(a => a.articleId), ['11', '12']);
  assert.deepEqual(articles.selection.followUp.map(a => a.articleId), ['13']);
  assert.deepEqual(input.review, trade.review);
  assert.deepEqual(input.market, market);
  assert.deepEqual(input.coinGecko, { current: f.page.coinGecko[0], previous: null });
  assert.deepEqual(input.articles.map(a => a.availableAt), [when, at]);
  assert.equal((await receiver.send({ op: 'confirm', challenge })).op, 'verify');
  const result = await receiver.send({ op: 'verified', challenge });
  assert.equal(result.op, 'result');
  assert.equal(result.automatic, true);
  assert.deepEqual(source.messages.at(-1), result);
  const sent = f.calls.at(-1).body;
  assert.deepEqual((await prepareAnalysis(sent, f.page, Date.now())).input, input);
  assert.ok(!JSON.stringify(sent).includes(String(trade.time)));
});

test('live trade review rejects mismatched venue, interval, supplied observations and invalid context before search', async t => {
  const f = fixture(t);
  for (const patch of [{ venue: 'pacifica' }, { time: end - 1 }, { time: end + 300_000 },
    { minutes: 1, start: end - 60_000 }, { start: start + 1, end: end + 1 }, { bar: market }, { owner: context.owner },
    { review: { kind: 'candle' } }, { review: { ...trade.review, quantity: 1 } }, { review: undefined }]) {
    const result = await f.open(panel).send({ ...tradeSearch, context: { ...trade, ...patch } });
    assert.equal(result.code, 'invalid_request', JSON.stringify(patch));
  }
  f.observation = { market: { ...market, start: end, end: end + 300_000 } };
  assert.equal((await f.open(panel).send(tradeSearch)).code, 'expired');
  assert.deepEqual(f.calls, []);
});

test('a missing historical pool bar still allows a review from CoinGecko and news at the closed interval', async t => {
  const f = reviewFixture(t);
  f.observation = { market: null };
  const { receiver, input, challenge } = await reviewPanel(f);
  assert.deepEqual(input.market, { start, end });
  assert.equal(input.coinGecko.current.at, end);
  assert.deepEqual(input.articles.map(a => a.headline), [version.headline]);
  await receiver.send({ op: 'confirm', challenge });
  assert.equal((await receiver.send({ op: 'verified', challenge })).op, 'result');
  assert.deepEqual((await prepareAnalysis(f.calls.at(-1).body, f.page, Date.now())).input, input);
});

test('only an unsupported review request falls back to legacy search and explicit consent', async t => {
  let unsupported = true;
  const f = fixture(t, ({ route, body }) => route === 'search' && body.reviewVersion &&
    (unsupported ? Response.json({ code: 'invalid_request' }, { status: 400 }) :
      Response.json({ code: 'source_unavailable' }, { status: 503 })));
  const port = f.open();
  const articles = await port.send(tradeSearch);
  assert.deepEqual(f.calls.map(c => c.body), [reviewQuery, bucket]);
  assert.equal(articles.review, false);
  assert.equal(articles.automatic, false);
  const { input, challenge } = await port.send({ op: 'preview' });
  assert.equal(input.review, undefined);
  await port.send({ op: 'confirm', challenge, enable: true });
  assert.equal((await port.send({ op: 'verified', challenge })).op, 'result');
  assert.equal(f.calls.at(-1).body.review, undefined);
  assert.deepEqual(f.local, {});
  unsupported = false;
  assert.equal((await f.open().send(tradeSearch)).code, 'source_unavailable');
  assert.deepEqual(f.calls.filter(c => c.route === 'search').map(c => c.body), [reviewQuery, bucket, reviewQuery]);
});

for (const publicMode of [true, false])
  test('automatic reviews default to one verified, detailed generation ' + (publicMode ? 'in beta' : 'when paired'), async t => {
    const f = reviewFixture(t, {publicMode});
    if (publicMode) { delete f.storage[searchKey]; delete f.storage[aiKey]; }
    const source = f.open(panel);
    const articles = await source.send(tradeSearch);
    assert.ok(articles.automatic && articles.autoDefault && articles.ai);
    const verify = await source.send({op:'auto'});
    assert.equal(verify.op, 'verify');
    assert.deepEqual(f.calls.map(c => c.route), ['search','quota']);
    const message = {op:'verified', challenge:verify.challenge};
    const pending = source.send(message);
    source.post(message);
    const result = await pending;
    assert.deepEqual(result.output.synthesis.detail, detail);
    assert.equal(result.automatic, true);
    assert.deepEqual(f.calls.map(c => c.route), ['search','quota','analyze']);
    const sent = f.calls.at(-1).body;
    assert.equal(sent.detail, true);
    assert.deepEqual(sent.review, trade.review);
    assert.doesNotMatch(JSON.stringify(sent), /private|wallet|ledger|subMs|quantity|openedAt|gross/);
    assert.ok(!JSON.stringify(sent).includes(String(trade.time)));
    assert.equal((await prepareAnalysis(sent, f.page, Date.now())).detailed, true);
    assert.deepEqual(f.local, {});
    if (publicMode) {
      assert.deepEqual(result.remaining, publicRemaining);
      assert.deepEqual(f.sessionAccess, []);
      await f.open(panel).send(tradeSearch);
      assert.notEqual(f.calls[0].options.headers.Authorization, f.calls.at(-1).options.headers.Authorization);
      f.revoke({ origins:['http://127.0.0.1/*'] });
      assert.ok(source.closed);
    }
  });

test('a verified market keeps its original time across the next bar without starting another search', async t => {
  const now = end + 299_000;
  t.mock.timers.enable({ apis:['Date','setTimeout'], now });
  const f = reviewFixture(t, { publicMode:true });
  const source = f.open(panel);
  const selection = { ...trade, kind:'overview', time:now, token:'current', review:{kind:'market'} };
  const articles = await source.send({ ...tradeSearch, context:selection });
  assert.equal(articles.expiresAt, now + 300_000);
  const verify = await source.send({ op:'auto' });
  t.mock.timers.tick(2_000);
  const review = await source.send({ op:'verified', challenge:verify.challenge });
  assert.equal(review.op, 'result');
  assert.equal(f.calls.at(-1).body.market.end, end);
  t.mock.timers.tick(298_000);
  assert.equal(source.messages.at(-1).op, 'reading');
  assert.deepEqual(f.calls.map(c => c.route), ['search','quota','analyze']);
});

test('reading mode retires dispatch while keeping preferences and explicit invalidation active', async t => {
  t.mock.timers.enable({ apis:['Date','setTimeout'], now:Date.now() });
  const f = reviewFixture(t, { publicMode:true });
  const source = f.open(panel);
  const { expiresAt } = await source.send(tradeSearch);
  const verify = await source.send({ op:'auto' });
  assert.equal(verify.op, 'verify');
  t.mock.timers.tick(expiresAt - Date.now());
  assert.deepEqual(source.messages.at(-1), { op:'reading' });
  assert.ok(!source.closed);
  source.post({ op:'verified', challenge:verify.challenge });
  source.post({ op:'auto' });
  source.post(tradeSearch);
  await new Promise(setImmediate);
  assert.deepEqual(source.messages.map(m => m.op), ['articles','verify','reading']);
  assert.deepEqual(await source.send({ op:'disable-auto' }), { op:'auto-setting', automatic:false, userAction:true });
  assert.equal(f.local[reviewPreference], false);
  assert.deepEqual(await source.send({ op:'enable-auto' }), { op:'auto-setting', automatic:true, userAction:true });
  assert.equal(f.local[reviewPreference], true);
  assert.deepEqual(f.calls.map(c => c.route), ['search','quota']);
  f.revoke({ origins:['http://127.0.0.1/*'] });
  assert.deepEqual(source.messages.at(-1), { op:'invalidate' });
  assert.ok(source.closed);
});

test('opting out persists across documents, revokes pending dispatch and preserves the news', async t => {
  const f = reviewFixture(t);
  const source = f.open(panel), other = f.open({...panel, tab:{id:16}});
  await source.send(tradeSearch);
  await other.send(tradeSearch);
  const verify = await other.send({op:'auto'});
  assert.deepEqual(await source.send({op:'disable-auto'}), {op:'auto-setting', automatic:false, userAction:true});
  assert.equal(f.local[reviewPreference], false);
  assert.deepEqual(other.messages.at(-1), {op:'auto-setting', automatic:false, userAction:false});
  assert.equal((await other.send({op:'verified', challenge:verify.challenge})).op, 'cancelled');
  assert.ok(!other.closed);
  const next = f.open({...panel, documentId:'next'});
  assert.equal((await next.send(tradeSearch)).automatic, false);
  assert.equal((await next.send({op:'auto'})).op, 'cancelled');
  assert.equal(f.calls.filter(c => c.route === 'analyze').length, 0);
  assert.deepEqual(await next.send({op:'enable-auto'}), {op:'auto-setting', automatic:true, userAction:true});
  const resumed = await next.send({op:'auto'});
  assert.equal((await next.send({op:'verified', challenge:resumed.challenge})).op, 'result');
  assert.equal(f.calls.filter(c => c.route === 'analyze').length, 1);
  assert.equal((await next.send({op:'disable-auto'})).automatic, false);
  assert.equal((await f.open().send(tradeSearch)).automatic, false);
});

test('a cancelled verification and a changed preference cannot leak a stale request', async t => {
  const f = reviewFixture(t);
  const source = f.open(panel);
  await source.send(tradeSearch);
  const verify = await source.send({op:'auto'});
  assert.equal((await source.send({op:'cancel-auto'})).op, 'cancelled');
  assert.equal((await source.send({op:'verified', challenge:verify.challenge})).code, 'invalid_request');
  const next = f.open(panel);
  await next.send(tradeSearch);
  const second = await next.send({op:'auto'});
  f.local[reviewPreference] = false;
  f.change({[reviewPreference]:{newValue:false}}, 'local');
  assert.equal((await next.send({op:'verified', challenge:second.challenge})).op, 'cancelled');
  assert.ok(!f.calls.some(c => c.route === 'analyze'));
});

test('an older review server receives one overview-only request without a detail retry', async t => {
  const f = reviewFixture(t);
  delete f.page.reviewDetail;
  const source = f.open(panel);
  await source.send(tradeSearch);
  const {challenge} = await source.send({op:'auto'});
  const result = await source.send({op:'verified', challenge});
  assert.ok(result.output.synthesis.summary);
  assert.equal(result.output.synthesis.detail, undefined);
  assert.equal(f.calls.at(-1).body.detail, undefined);
  assert.deepEqual(f.calls.map(c => c.route), ['search','quota','analyze']);
});

for (const [flag, code] of [['denied','permission'], ['invalidOutput','invalid_output'], ['noDetail','invalid_output'], ['noQuota','quota_exceeded']])
  test('automatic review stops without retry after ' + flag, async t => {
    const f = reviewFixture(t);
    const source = f.open(panel);
    await source.send(tradeSearch);
    f[flag] = true;
    let response = await source.send({op:'auto'});
    if (response.op === 'verify') response = await source.send({op:'verified', challenge:response.challenge});
    assert.equal(response.code, code);
    assert.equal(f.calls.filter(c => c.route === 'analyze').length, code === 'invalid_output' ? 1 : 0);
    if (flag !== 'denied') assert.ok(!source.closed && !response.erase);
  });

for (const key of [searchKey, aiKey])
  test('an in-flight review cannot be inherited by a new ' + key, async t => {
    const f = reviewFixture(t);
    const source = f.open(panel);
    await source.send(tradeSearch);
    await source.send({op:'auto'});
    f.storage[key] = { ...f.storage[key], token:'v'.repeat(43) };
    f.change({[key]:{}}, 'session');
    assert.ok(source.closed);
    assert.ok(!f.calls.some(c => c.route === 'analyze'));
  });

test('bind each selection to the exact ledger position, phase and fractional time in its revision', () => {
  for (const selected of [context, closeContext]) {
    assert.ok(matchesPosition(selected, position, file));
    const copy = structuredClone(selected);
    assert.ok(matchesPosition(copy, position, file));
    copy.owner.scope[3] = 'BTC-USD';
    assert.equal(matchesPosition(copy, position, file), false);
    assert.equal(matchesPosition(selected, undefined, file), false);
    assert.equal(matchesPosition(selected, position, { ...file, revision: 'later' }), false);
    for (const patch of [{ account: 'another' }, { subaccount: 'other' }, { id: 'another' }, { symbol: 'ETH-USD' },
      { venue: 'pacifica' }, { openedAt: position.openedAt + 1 }, { openedSubMs: '004' }])
      assert.equal(matchesPosition(selected, { ...position, ...patch }, file), false);
  }
  const active = { ...position, closedAt: null, events: position.events.slice(0, 1) };
  assert.equal(matchesPosition(context, active, file), true);
  assert.equal(matchesPosition(closeContext, active, file), false);
  assert.equal(matchesPosition(closeContext, { ...position, closedSubMs: '9' }, file), false);
  assert.equal(matchesPosition(closeContext, { ...position, openedAfterMs: true }, file), false);
});

test('a position search sends a common bucket, then only explicitly approved references and verified metrics', async t => {
  assert.equal(context.subMs, '003');
  assert.equal(closeContext.subMs, '8');
  assert.equal(positionContexts({ ...position, closedAt: null }, file).closeContext, undefined);
  assert.equal(positionContexts({ ...position, symbol: 'NEAR-USD' }, file).context.asset, 'NEAR');
  assert.equal(positionContexts({ ...position, symbol: '1000PEPE-USD' }, file).closeContext.asset, '1000PEPE');
  assert.equal(positionContexts({ ...position, symbol: '../SOL' }, file), null);
  assert.doesNotMatch(JSON.stringify(context), /closedAt|gross|short|events/);
  const { calls, checks, open, page } = fixture(t);
  const port = open();
  const articles = await port.send(search);
  assert.equal(articles.op, 'articles');
  assert.equal(articles.selection.reason, null);
  assert.deepEqual(calls[0].body, { version: 1, asset: 'SOL', hours: 25, bucketEnd: end + 3600000 });
  const preview = await port.send({ op: 'preview' });
  assert.equal(preview.inputHash, await canonicalHash(preview.input));
  assert.doesNotMatch(JSON.stringify(preview.input), /private|wallet|articleId|versionHash|https|entry|ledger/);
  const verify = await port.send({ op: 'confirm', challenge: preview.challenge });
  assert.equal(verify.op, 'verify');
  assert.deepEqual(calls.map(c => c.route), ['search', 'quota']);
  const verified = { op: 'verified', challenge: verify.challenge };
  const result = port.send(verified);
  port.post(verified);
  assert.equal((await result).evaluation.verdict, 'aligned');
  assert.equal(calls.length, 3);
  const sent = calls[2];
  assert.equal(sent.options.headers.Authorization, 'Bearer ' + 'a'.repeat(43));
  assert.equal(calls[0].options.headers.Authorization, 'Bearer ' + 's'.repeat(43));
  assert.match(sent.options.headers['X-Request-Id'], /^[a-f0-9-]{36}$/);
  assert.deepEqual((await prepareAnalysis(sent.body, page, Date.now())).input, preview.input);
  assert.doesNotMatch(JSON.stringify(sent.body), /Solana|wallet|ledger|private|subMs/);
  assert.ok(checks.length >= 5 && checks.every(o => o === context.owner));
  for (const { options, url } of calls) {
    assert.equal(options.credentials, 'omit');
    assert.equal(options.cache, 'no-store');
    assert.equal(options.redirect, 'error');
    assert.equal(new URL(url).origin, explanationOrigin);
  }
});

test('on-demand search keeps the reported basis in exact consent and calls search for each operation', async t => {
  const f = fixture(t);
  f.page.searchMode = 'on_demand';
  f.page.coveredIntervals = [];
  f.page.versions = [{...version, availabilityBasis:'reported', observedAt:new Date(f.page.fetchedAt).toISOString()}];
  const first = f.open();
  const articles = await first.send(search);
  assert.equal(articles.searchMode, 'on_demand');
  assert.equal(articles.selection.reason, null);
  assert.deepEqual(articles.selection.gaps, []);
  const preview = await first.send({op:'preview'});
  assert.equal(preview.input.evidenceBasis, 'reported_dates');
  assert.equal(preview.inputHash, await canonicalHash(preview.input));
  const verify = await first.send({op:'confirm', challenge:preview.challenge});
  assert.equal((await first.send({op:'verified', challenge:verify.challenge})).op, 'result');
  assert.deepEqual((await prepareAnalysis(f.calls.at(-1).body, f.page, Date.now())).input, preview.input);
  first.close();
  f.page.versions[0].summary = 'A payments provider adopted Solana for merchant settlements.';
  const second = await f.open().send(search);
  assert.equal(f.calls.filter(c => c.route === 'search').length, 2);
  assert.equal(second.selection.articles[0].summary, f.page.versions[0].summary);
});

test('pagination cannot change the on-demand timestamp semantics', async t => {
  const f = fixture(t, ({body}, state) => body.cursor && Response.json({...state.page, cursor:null,
    searchMode:undefined, versions:[], coveredIntervals:[]}));
  f.page.searchMode = 'on_demand';
  f.page.coveredIntervals = [];
  f.page.versions = [{...version, availabilityBasis:'reported', observedAt:new Date(f.page.fetchedAt).toISOString()}];
  f.page.cursor = 'n'.repeat(43);
  assert.equal((await f.open().send(search)).code, 'partial');
});

test('the final page retires a tag, repeated cursors withhold the entire result and no AI is needed for search', async t => {
  const f = fixture(t, ({ body }, state) => {
    if (!body.cursor || state.loop) return;
    return Response.json({ ...state.page, cursor: null, versions: [], exclusions: [
      { articleId: '11', knownAt: new Date(end).toISOString(), reason: 'retired' },
    ] });
  });
  delete f.storage[aiKey];
  f.page.cursor = 'x'.repeat(43);
  const reply = await f.open().send(search);
  assert.equal(reply.ai, false);
  assert.equal(reply.selection.reason, 'no_articles');
  assert.deepEqual(f.calls[1].body, { version: 1, snapshotId: f.page.snapshotId, cursor: f.page.cursor });
  f.loop = true;
  assert.equal((await f.open().send(search)).code, 'partial');
  assert.equal(f.calls.length, 4);
});

test('no search on archive, replay, unverified position, wrong sender or expired access', async t => {
  const f = fixture(t);
  for (const patch of [{ id: 'other' }, { frameId: 4 }, { documentId: '' }, { url: getURL('daily-editor.html') }])
    assert.ok(f.open(patch).closed);
  for (const mode of ['demo','archive'])
    assert.equal((await f.open().send({ ...search, context: { ...context, mode } })).op, 'error');
  f.changed = true;
  assert.ok((await f.open().send(search)).erase);
  f.changed = false;
  f.storage[searchKey].expiresAt = Date.now();
  assert.equal((await f.open().send(search)).code, 'settings');
  assert.equal(f.calls.length, 0);
});

async function panelSearch(f) {
  await f.attach(handoff);
  const panel = { url: 'https://app.bulk.trade/trade/SOL-USD' };
  const request = { ...search, context: { kind: 'candle', asset: 'SOL', venue: 'bulk',
    start, end, time: end, minutes: 5, token: 'receipt' } };
  f.page.window = { from: end - 90000000, to: end };
  f.page.coveredIntervals = [{ ...f.page.window, to: end + 1, reason: 'observed' }];
  return { panel, request };
}

test('public access uses one fresh, memory-only bearer per search through pagination and confirmed analysis', async t => {
  const f = fixture(t, ({ route, body }, state) => {
    if (route === 'search' && body.cursor) return Response.json({ ...state.page, cursor: null, versions: [] });
  }, { publicMode: true });
  f.page.cursor = 'q'.repeat(43);
  const port = f.open();
  assert.equal(f.calls.length, 0);
  const articles = await port.send(search);
  assert.ok(articles.ai);
  assert.deepEqual(f.calls.map(c => c.route), ['search', 'search']);
  const auth = f.calls[0].options.headers.Authorization;
  assert.match(auth, /^Bearer [a-zA-Z0-9_-]{43}$/);
  const token = auth.slice(7);
  assert.equal(Buffer.from(token, 'base64url').length, 32);
  assert.ok(Object.values(f.storage).every(saved => saved.token !== token));
  const { challenge } = await port.send({ op: 'preview' });
  f.change({ [searchKey]: {}, [aiKey]: {} }, 'session');
  assert.equal((await port.send({ op: 'confirm', challenge })).op, 'verify');
  assert.deepEqual(f.calls.map(c => c.route), ['search', 'search', 'quota']);
  assert.deepEqual(f.calls[2].body, {});
  assert.equal((await port.send({ op: 'verified', challenge })).op, 'result');
  assert.equal(f.calls.at(-1).route, 'analyze');
  for (const { route, url, options } of f.calls) {
    assert.equal(url, explanationOrigin + '/v2/public/fundamentals/' + route);
    assert.equal(options.method, 'POST');
    assert.equal(options.headers.Authorization, auth);
    assert.equal(options.credentials, 'omit');
    assert.equal(options.redirect, 'error');
    assert.equal(options.cache, 'no-store');
    assert.ok(!options.body.includes(token));
  }
  assert.ok(!JSON.stringify(port.messages).includes(token));
  port.close();
  delete f.storage[searchKey];
  delete f.storage[aiKey];
  assert.ok((await f.open().send(search)).ai);
  assert.notEqual(f.calls.at(-1).options.headers.Authorization, auth);
  assert.deepEqual(f.sessionAccess, []);
});

test('public searches cannot pair, bypass host access, skip consent or fall back to an invite', async t => {
  const f = fixture(t, ({ route }) => route === 'quota' &&
    Response.json({ remaining: { standard: 0 } }), { publicMode: true });
  for (const op of ['status', 'pair', 'unpair'])
    assert.equal((await f.open().send({ op, code: 'c'.repeat(43) })).code, 'invalid_request');
  f.denied = true;
  assert.equal((await f.open().send(search)).code, 'permission');
  assert.equal(f.calls.length, 0);
  f.denied = false;
  const first = f.open();
  await first.send(search);
  assert.equal((await first.send({ op: 'verified' })).code, 'invalid_request');
  const second = f.open();
  await second.send(search);
  assert.equal((await second.send({ op: 'preview' })).code, 'quota_exceeded');
  assert.deepEqual(f.calls.map(c => c.route), ['search', 'search', 'quota']);
  assert.deepEqual(f.sessionAccess, []);
  f.revoke({ origins: ['http://127.0.0.1/*'] });
  assert.ok(first.closed && second.closed);
  assert.ok(f.sessionAccess.every(key => key == null), 'only grant cleanup may enumerate storage on permission removal');
});

for (const [status, code] of [[401, 'unauthorized'], [503, 'fundamentals_disabled']])
  test('public handoff shares its bearer privately and honors ' + code, async t => {
    const f = fixture(t, ({ route }) => route === 'quota' &&
      Response.json({ code }, { status }), { publicMode: true });
    const other = f.open();
    await other.send(search);
    const { panel, request } = await panelSearch(f);
    f.page.snapshotId = 'Q'.repeat(43);
    const source = f.open(panel);
    await source.send(request);
    const auth = f.calls.at(-1).options.headers.Authorization;
    const { url } = await source.send({ op: 'handoff' });
    const receiver = f.open(handoff);
    assert.equal((await receiver.send({ op: 'claim', token: url.split('#')[1] })).op, 'articles');
    const error = await receiver.send({ op: 'preview' });
    assert.deepEqual(error, { op: 'error', code, erase: true });
    assert.ok(source.closed && receiver.closed);
    assert.equal(other.closed, status === 503);
    assert.equal(f.calls.at(-1).options.headers.Authorization, auth);
    assert.ok(!JSON.stringify([url, source.messages, receiver.messages]).includes(auth.slice(7)));
    assert.deepEqual(f.calls.map(c => c.route), ['search', 'search', 'quota']);
    assert.deepEqual(f.sessionAccess, []);
  });

test('single-use panel handoff stays bound to the source document, with preview only in the extension', async t => {
  const f = fixture(t);
  const { panel, request } = await panelSearch(f);
  const invalid = f.open(panel);
  await invalid.send(request);
  assert.equal((await invalid.send({ op: 'preview' })).op, 'error');
  const source = f.open(panel);
  await source.send(request);
  const { url } = await source.send({ op: 'handoff' });
  assert.equal(url.split('#')[0], getURL('fundamentals.html'));
  const claim = { op: 'claim', token: url.split('#')[1] };
  assert.ok(f.open({ url }).closed, 'a top-level copy of the private route cannot claim');
  assert.ok(f.open({ ...handoff, documentId: 'other' }).closed, 'an unauthenticated frame cannot claim');
  const other = { ...handoff, tab: { id: 16 }, documentId: 'second-tab' };
  await f.attach(other);
  assert.ok((await f.open(other).send(claim)).erase, 'different tab');
  assert.ok((await f.open(handoff).send({ op: 'claim', token: 'other' })).erase);
  const receiver = f.open(handoff);
  assert.equal((await receiver.send(claim)).op, 'articles');
  assert.ok((await f.open(handoff).send(claim)).erase);
  assert.equal((await receiver.send({ op: 'preview' })).op, 'preview');
  source.close();
  assert.ok(receiver.closed);
  assert.equal(f.calls.filter(c => c.route === 'analyze').length, 0);
});

test('returning to the original news preserves articles but revokes old previews before reopening', async t => {
  const f = fixture(t);
  const { panel, request } = await panelSearch(f);
  const source = f.open(panel);
  await source.send(request);
  async function openPreview() {
    const { op, url } = await source.send({ op: 'handoff' });
    assert.equal(op, 'opened');
    const child = f.open(handoff);
    assert.equal((await child.send({ op: 'claim', token: url.split('#')[1] })).op, 'articles');
    return { child, url, preview: await child.send({ op: 'preview' }) };
  }
  const first = await openPreview();
  const next = await openPreview();
  assert.ok(first.child.closed);
  assert.notEqual(next.url, first.url);
  assert.notEqual(next.preview.challenge, first.preview.challenge);
  assert.deepEqual(next.preview.input, first.preview.input);
  assert.deepEqual(f.calls.map(call => call.route), ['search', 'quota', 'quota']);
  const { challenge } = next.preview;
  assert.equal((await next.child.send({ op: 'confirm', challenge })).op, 'verify');
  assert.equal((await next.child.send({ op: 'verified', challenge })).op, 'result');
  assert.equal(source.messages.at(-1).op, 'submitted');
  source.post({ op: 'handoff' });
  await new Promise(setImmediate);
  assert.equal(source.messages.at(-1).op, 'submitted', 'a sent request requires a fresh search');
});

test('a handoff expires after one minute even while the search snapshot is still valid', async t => {
  const now = Date.now();
  let time = now;
  t.mock.method(Date, 'now', () => time);
  const f = fixture(t);
  const { panel, request } = await panelSearch(f);
  const source = f.open(panel);
  await source.send(request);
  const { url } = await source.send({ op: 'handoff' });
  time += 60_000;
  const receiver = f.open(handoff);
  assert.deepEqual(await receiver.send({ op: 'claim', token: url.split('#')[1] }),
    { op: 'error', code: 'expired', erase: true });
  assert.ok(!source.closed && receiver.closed);
  assert.deepEqual(f.calls.map(call => call.route), ['search']);
});

test('a market switch in the same document cancels its handoff and late quota response', async t => {
  const started = Promise.withResolvers(), pending = Promise.withResolvers();
  const f = fixture(t, call => {
    if (call.route !== 'quota') return;
    started.resolve();
    return pending.promise;
  });
  const { panel, request } = await panelSearch(f);
  const source = f.open(panel);
  await source.send(request);
  const { url } = await source.send({ op: 'handoff' });
  const receiver = f.open(handoff);
  await receiver.send({ op: 'claim', token: url.split('#')[1] });
  receiver.post({ op: 'preview' });
  await started.promise;
  assert.equal(f.calls.at(-1).route, 'quota');
  const change = { url: 'https://app.bulk.trade/trade/ETH-USD' };
  f.update(24, change);
  f.update(sender.tab.id, { status: 'complete' });
  assert.ok(!source.closed && !receiver.closed);
  f.update(sender.tab.id, change);
  assert.ok(source.closed && receiver.closed && f.calls.at(-1).options.signal.aborted);
  pending.resolve(Response.json({ remaining: { standard: 2, detail: 0 } }));
  await new Promise(setImmediate);
  assert.deepEqual(receiver.messages.map(message => message.op), ['articles']);
  assert.deepEqual(f.calls.map(call => call.route), ['search', 'quota']);
});

for (const [status, code, erase] of [
  [409, 'stale_snapshot', true], [403, 'forbidden', true], [503, 'fundamentals_disabled', true],
  [409, 'duplicate_request', false], [403, 'feature_disabled', false], [401, 'unauthorized', false],
  [429, 'quota_exceeded', false],
]) test('handoff ' + code + ' clears both views only when evidence access is lost', async t => {
  const f = fixture(t, call => call.route === 'analyze' && Response.json({ code }, { status }));
  const other = f.open();
  assert.equal((await other.send(search)).op, 'articles');
  f.page.snapshotId = 'Q'.repeat(43);
  const { panel, request } = await panelSearch(f);
  const source = f.open(panel);
  await source.send(request);
  const { url } = await source.send({ op: 'handoff' });
  const receiver = f.open(handoff);
  await receiver.send({ op: 'claim', token: url.split('#')[1] });
  const { challenge } = await receiver.send({ op: 'preview' });
  await receiver.send({ op: 'confirm', challenge });
  assert.deepEqual(await receiver.send({ op: 'verified', challenge }), { op: 'error', code, erase });
  assert.equal(receiver.closed, erase);
  assert.equal(source.closed, erase);
  const revoked = code === 'fundamentals_disabled';
  assert.equal(other.closed, revoked);
  await new Promise(setImmediate);
  assert.equal(!!f.storage[searchKey], !revoked);
  assert.ok(f.storage[aiKey]);
});

test('search authorization failure expires the session and clears earlier snapshots without unpairing AI', async t => {
  const f = fixture(t, (call, state) => state.revoked && Response.json({ code: 'unauthorized' }, { status: 401 }));
  const earlier = f.open();
  assert.equal((await earlier.send(search)).op, 'articles');
  f.revoked = true;
  const denied = f.open();
  assert.deepEqual(await denied.send(search), { op: 'error', code: 'unauthorized', erase: true });
  assert.ok(earlier.closed && denied.closed);
  await new Promise(setImmediate);
  assert.equal(f.storage[searchKey], undefined);
  assert.ok(f.storage[aiKey]);
  assert.equal((await f.open().send(search)).code, 'settings');
  assert.equal(f.calls.length, 2);
});

test('journal changes between confirmation and dispatch block billing, deletion aborts a late response', async t => {
  const pending = Promise.withResolvers();
  const f = fixture(t, call => call.route === 'analyze' && pending.promise);
  async function consent() {
    const port = f.open();
    await port.send(search);
    const { challenge } = await port.send({ op: 'preview' });
    await port.send({ op: 'confirm', challenge });
    return { port, verified: { op: 'verified', challenge } };
  }
  const first = await consent();
  f.changed = true;
  assert.ok((await first.port.send(first.verified)).erase);
  assert.equal(f.calls.length, 2);
  f.changed = false;
  const second = await consent();
  second.port.post(second.verified);
  await new Promise(setImmediate);
  assert.equal(f.calls.at(-1).route, 'analyze');
  f.erase(context.owner);
  assert.ok(f.calls.at(-1).options.signal.aborted);
  pending.resolve(Response.json({ analysis: output }));
  await new Promise(setImmediate);
  assert.equal(second.port.messages.at(-1).op, 'verify');
});

test('search pairing is separate from AI access and invalidation removes the right session', async t => {
  const f = fixture(t);
  const code = 'z'.repeat(43);
  const paired = await f.open().send({ op: 'pair', code });
  assert.ok(paired.expiresAt);
  assert.deepEqual(f.calls[0].body, { code });
  const port = f.open();
  await port.send(search);
  f.change({ 'perp-atlas/language': {} }, 'local');
  assert.ok(port.closed);
  assert.equal((await f.open().send({ op: 'unpair' })).expiresAt, null);
  assert.equal(f.storage[searchKey], undefined);
  assert.ok(f.storage[aiKey]);
  await f.open().send({ op: 'pair', code });
  f.revoke({ origins: ['http://127.0.0.1/*'] });
  assert.equal(f.storage[searchKey], undefined);
});
