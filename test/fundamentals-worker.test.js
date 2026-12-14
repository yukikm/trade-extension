import test from 'node:test';
import assert from 'node:assert/strict';
import { explanationOrigin } from '../extension/explanation-endpoint.js';
import { installFundamentalsWorker } from '../extension/fundamentals-worker.js';
import { installPanelBridge } from '../extension/panel-sender.js';
import { matchesPosition, positionContexts } from '../extension/fundamentals-position.js';
import { canonicalHash } from '../extension/fundamentals.js';
import { prepareAnalysis } from '../server/fundamentals-model.js';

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
  let connect, change, revoke, update;
  const api = {
    runtime: { id, getURL, onConnect: { addListener: f => { connect = f; } } },
    permissions: { contains: async () => !state.denied, onRemoved: { addListener: f => { revoke = f; } } },
    storage: { onChanged: { addListener: f => { change = f; } }, session: {
      get: async key => { sessionAccess.push(key); return storage; },
      set: async obj => { sessionAccess.push(...Object.keys(obj)); Object.assign(storage, obj); },
      remove: async key => { sessionAccess.push(key); delete storage[key]; },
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
    market: async target => ({ market: { ...market, start: target.start, end: target.end } }),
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
  return Object.assign(state, { attach, open, erase, revoke, change, update });
}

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
  f.revoke({ origins: ['http://127.0.0.1/*'] });
  assert.ok(first.closed && second.closed);
  assert.deepEqual(f.sessionAccess, []);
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
