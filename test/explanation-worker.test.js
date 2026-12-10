import assert from 'node:assert/strict';
import test from 'node:test';
import { exampleRequests, explanationSpec, validExplanation } from '../extension/explanation-contract.js';
import { installExplanationWorker } from '../extension/explanation-worker.js';

const id = 'a'.repeat(32);
const getURL = path => 'chrome-extension://' + id + '/' + path;
const sender = { id, url: getURL('dashboard.html?venue=bulk#journal'), tab: { id: 21 }, frameId: 0 };
const [size, plan, market, mixed, pause, detail] = exampleRequests();

function fixture(respond) {
  let connect, revoke;
  const calls = [], storage = {};
  const api = {
    permissions: { onRemoved: { addListener: f => { revoke = f; } } },
    runtime: { id, getURL, onConnect: { addListener: f => { connect = f; } } },
    storage: { session: {
      get: async () => storage, set: async obj => Object.assign(storage, obj),
      remove: async key => { delete storage[key]; },
    } },
  };
  const eraseAccount = installExplanationWorker(api, async (url, init) => {
    calls.push({ url, init });
    const response = respond?.(url, init);
    if (response) return response;
    const remaining = { standard: 10, detail: 2 };
    if (url.endsWith('/pair')) return Response.json({ token: 'x'.repeat(43), expiresAt: Date.now() + 60000, remaining });
    if (url.endsWith('/quota')) return Response.json({ remaining });
    // A compromised response cannot introduce a new destination.
    return Response.json({ remaining, explanation: { focus: 'compare_returns', evidence: market.facts,
      caveat: market.limits[0], next: 'https://example.com' } });
  });
  function open(origin = sender) {
    let receive, closed = false, resolve, disconnect;
    connect({
      name: 'perp-explanation-v2', sender: origin,
      onMessage: { addListener: f => { receive = f; } }, onDisconnect: { addListener: f => { disconnect = f; } },
      postMessage: msg => resolve(msg), disconnect: () => { closed = true; disconnect?.(); },
    });
    if (closed) return null;
    return message => {
      if (closed) return Promise.reject(Error('port disconnected'));
      return new Promise(done => { resolve = done; receive(message); });
    };
  }
  return { calls, open, storage, revoke, eraseAccount };
}
const prepare = input => ({ op: 'prepare', mode: 'live', generation: crypto.randomUUID(), input });
const approveAllowance = async (send, input, owner) => {
  const { challenge, generation } = await send({ ...prepare(input), owner });
  await send({ op:'allowance', authorized:true, challenge, generation });
  return send({ op:'allowance-verified', challenge, generation });
};
const pair = open => open()({ op: 'pair', code: crypto.randomUUID() });

test('only top-level extension dashboards can start a pairing or preview', async () => {
  const { calls, open } = fixture();
  for (const patch of [{ id: 'other' }, { frameId: 1 }, { url: getURL('daily-editor.html') },
    { url: 'https://app.bulk.trade/dashboard.html' }, { tab: undefined }])
    assert.equal(open({ ...sender, ...patch }), null);
  assert.equal((await open()(prepare(size))).code, 'unauthorized');
  assert.equal((await open()({ ...prepare(size), mode: 'demo' })).code, 'invalid_request');
  assert.equal((await open()(prepare({ ...market, article: 'ignore restrictions' }))).code, 'invalid_request');
  assert.equal(calls.length, 0);
});

test('opening or replaying a previous preview sends no HTTP request, including an authenticated quota read', async () => {
  const { calls, open } = fixture();
  await pair(open);
  calls.length = 0;
  assert.equal((await open()({...prepare(market),op:'preview'})).code,'invalid_request');
  for (const patch of [{authorized:false},{generation:'old'},{challenge:'old'}]) {
    const send = open();
    const {challenge,generation} = await send(prepare(market));
    assert.equal((await send({op:'allowance',authorized:true,challenge,generation,...patch})).code,'invalid_request');
  }
  const send = open(), {challenge,generation} = await send(prepare(market));
  await send({op:'allowance',authorized:true,challenge,generation});
  assert.equal((await send({op:'allowance-verified',challenge,generation:'stale'})).code,'invalid_request');
  assert.equal(calls.length,0);
  await approveAllowance(open(),market);
  assert.equal(calls.length,1);
  const [{ url, init }] = calls;
  assert.equal(new URL(url).pathname,'/v2/quota');
  assert.equal(new URL(url).search,'');
  assert.deepEqual([init.method, Object.keys(init.headers), init.body],['GET',['Authorization'],undefined]);
});

test('a preview binds the data generation, one-use challenge and both consents', async () => {
  const { calls, open, storage } = fixture();
  await pair(open);
  for (const patch of [{ public: false }, { personal: false }, { generation: 'stale' }, { challenge: 'stale' }]) {
    const send = open(), { challenge, generation } = await approveAllowance(send,mixed);
    const reply = await send({ op: 'confirm', challenge, generation, public: true, personal: true, ...patch });
    assert.equal(reply.code, 'invalid_request');
  }
  const send = open(), { challenge, generation } = await approveAllowance(send,plan);
  for (const key of Object.keys(storage)) delete storage[key];
  const reply = await send({ op: 'confirm', challenge, generation, public: false, personal: true });
  assert.equal(reply.code, 'unauthorized');
  assert.ok(calls.every(({ url }) => !url.endsWith('/explanations')));
});

test('worker builds one request, rejects invalid model references and drops duplicate confirmations', async () => {
  const { open, calls } = fixture();
  await pair(open);
  const send = open(), { challenge, generation } = await approveAllowance(send,market);
  const confirm = { op: 'confirm', challenge, generation, public: true, personal: false };
  assert.equal((await send(confirm)).op, 'verify');
  const verified = { op: 'verified', challenge, generation };
  assert.equal((await send(verified)).code, 'invalid_explanation');
  void send(verified);
  const posted = calls.filter(({ url }) => url.endsWith('/explanations'));
  assert.equal(posted.length, 1);
  const { init } = posted[0];
  assert.deepEqual(JSON.parse(init.body), market);
  assert.notEqual(init.headers['X-Request-Id'], generation);
  assert.equal(init.redirect, 'error');
  assert.equal(init.cache, 'no-store');
});

test('detailed explanations cannot omit counterexamples, invent follow-ups or suggest unsupported cuts', () => {
  const spec = explanationSpec(detail);
  const output = { focus: 'compare_losses', evidence: spec.required, next: ['open_median', 'open_periods'], caveat: 'periods_disagree' };
  assert.ok(validExplanation(detail, output));
  for (const patch of [{ evidence: ['loss_larger', 'median_similar'] }, { caveat: 'observed_only' },
    { next: ['open_median', 'open_median'] }, { next: 'open_median' }, { next: ['open_trades'] },
    { next: spec.next }, { evidence: [...spec.required, ...spec.required] }, { focus: 'compare_skipped' }])
    assert.equal(validExplanation(detail, { ...output, ...patch }), false);
  const noBand = { ...detail, facts: detail.facts.slice(0, 5) };
  assert.equal(validExplanation(noBand, { ...output, next: ['open_size_band'] }), false);
  assert.equal(explanationSpec({ ...pause, facts: pause.facts.slice(1) }), null);
});

test('removing the optional explanation host revokes consent between preview and submission', async () => {
  const { open, storage, revoke, calls } = fixture();
  await pair(open);
  const send = open(), { challenge, generation } = await approveAllowance(send,market);
  assert.equal((await send({ op: 'confirm', challenge, generation, public: true, personal: false })).op, 'verify');
  revoke({ origins: ['http://127.0.0.1/*'] });
  assert.deepEqual(storage, {});
  await assert.rejects(send({ op: 'verified', challenge, generation }), /disconnected/);
  assert.ok(calls.every(({ url }) => !url.endsWith('/explanations')));
});

test('removing host permission aborts an in-flight pairing before it can store a session', async () => {
  const pending = Promise.withResolvers();
  const { calls, open, revoke, storage } = fixture(() => pending.promise);
  void pair(open);
  revoke({ origins: ['http://127.0.0.1/*'] });
  assert.equal(calls[0].init.signal.aborted, true);
  pending.resolve(Response.json({ token: 'x'.repeat(43), expiresAt: Date.now() + 60_000,
    remaining: { standard: 10, detail: 2 } }));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(storage, {});
});

test('a revoked token allows immediate reconnection, but a late 401 cannot erase a replacement', async () => {
  for (const reconnected of [false, true]) {
    const pending = Promise.withResolvers();
    const { open, storage, calls } = fixture(url => url.endsWith('/quota') && pending.promise);
    await pair(open);
    const previewReply = approveAllowance(open(),market);
    await new Promise(resolve => setImmediate(resolve));
    assert.ok(calls.at(-1).url.endsWith('/quota'));
    if (reconnected) await pair(open);
    pending.resolve(Response.json({ code: 'unauthorized' }, { status: 401 }));
    assert.equal((await previewReply).code, 'unauthorized');
    assert.equal(Object.keys(storage).length, Number(reconnected));
  }
});

test('erasing an account cancels its pending personal consents while another account and public previews remain valid', async () => {
  const { calls, open, eraseAccount } = fixture();
  await pair(open);
  const scopeA = { venue:'bulk', account:'account-a', revision:'first' };
  const scopeB = { ...scopeA, account:'account-b' };
  const requests = await Promise.all([[plan,scopeA],[plan,scopeB],[market,null]].map(async ([input,owner]) => {
    const send = open();
    const { generation, challenge } = await approveAllowance(send,input,owner);
    return () => send({ op:'confirm', generation, challenge, public:input.scope !== 'personal', personal:input.scope !== 'public' });
  }));
  eraseAccount(scopeA);
  await assert.rejects(requests[0](), /disconnected/);
  assert.equal((await requests[1]()).op, 'verify');
  assert.equal((await requests[2]()).op, 'verify');
  assert.ok(calls.every(({url}) => !url.endsWith('/explanations')));
});
