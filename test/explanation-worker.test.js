import { assistanceInput, assistancePermission, assistanceSpec } from '../extension/assistance-contract.js';
import assert from 'node:assert/strict';
import test from 'node:test';
import { exampleRequests, explanationSpec, validExplanation } from '../extension/explanation-contract.js';
import { explanationOrigin } from '../extension/explanation-endpoint.js';
import { installExplanationWorker } from '../extension/explanation-worker.js';
import { installPanelBridge } from '../extension/panel-sender.js';

const id = 'a'.repeat(32);
const getURL = path => 'chrome-extension://' + id + '/' + path;
const sender = { id, url: getURL('dashboard.html?venue=bulk#journal'), tab: { id: 21 }, frameId: 0 };
const [size, plan, market, mixed, pause, detail] = exampleRequests();

function fixture(respond, publicMode = false) {
  let connect, revoke, localChange;
  const calls = [], storage = {}, local = {};
  const api = {
    permissions: { onRemoved: { addListener: f => { revoke = f; } } },
    runtime: { id, getURL, onConnect: { addListener: f => { connect = f; } } },
    storage: { onChanged:{ addListener:f=>{localChange=f;} }, local:{get:async()=>local}, session: {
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
  }, { publicMode });
  function open(origin = sender,name = 'perp-explanation-v2') {
    let receive, closed = false, resolve, disconnect;
    connect({
      name, sender: origin,
      onMessage: { addListener: f => { receive = f; } }, onDisconnect: { addListener: f => { disconnect = f; } },
      postMessage: msg => resolve(msg), disconnect: () => { closed = true; disconnect?.(); },
    });
    if (closed) return null;
    return message => {
      if (closed) return Promise.reject(Error('port disconnected'));
      return new Promise(done => { resolve = done; receive(message); });
    };
  }
  return { calls, open, storage, revoke, eraseAccount, local, localChange, api };
}
const prepare = input => ({ op: 'prepare', mode: 'live', generation: crypto.randomUUID(), input });
const preview = input => ({...prepare(input), op:'preview'});
const approveAllowance = async (send, input, owner) => {
  const { challenge, generation } = await send({ ...prepare(input), owner });
  await send({ op:'allowance', authorized:true, challenge, generation });
  return send({ op:'allowance-verified', challenge, generation });
};
const pair = open => open()({ op: 'pair', code: crypto.randomUUID() });
const compare = (input, owner) => ({ op:'compare', generation:crypto.randomUUID(), input, owner });
function comparisonResponse(input) {
  const spec = explanationSpec(input);
  return { focus:spec.focus[0], evidence:spec.required, caveat:spec.caveat[0],
    next:spec.detail ? [spec.next[0]] : spec.next[0] };
}

test('hosted comparisons use one anonymous POST, no pairing, allowance or application quota', async () => {
  const { open, calls, api } = fixture((url, init) =>
    Response.json({ explanation:comparisonResponse(JSON.parse(init.body)) }), true);
  api.storage.session.get = () => { throw Error('Unexpected session lookup'); };
  for (let i = 0; i < 15; i++) {
    const input = i % 2 ? size : market;
    const send = open(), message = compare(input);
    assert.deepEqual(await send(message), { op:'result', generation:message.generation, explanation:comparisonResponse(input) });
    void send(message);
    const { url, init } = calls[i];
    assert.equal(url, explanationOrigin + '/v2/public/explanations');
    assert.deepEqual([init.method, init.credentials, init.redirect, init.referrerPolicy, init.cache],
      ['POST', 'omit', 'error', 'no-referrer', 'no-store']);
    assert.deepEqual(Object.keys(init.headers), ['Content-Type','X-Request-Id']);
    assert.notEqual(init.headers['X-Request-Id'], message.generation);
    assert.deepEqual(JSON.parse(init.body), input);
  }
  assert.equal(calls.length, 15);
  assert.equal(new Set(calls.map(c => c.init.headers['X-Request-Id'])).size, calls.length);
});

test('the hosted route rejects other senders, modes, assistance, free-form data and invalid model references', async () => {
  const local = fixture();
  assert.equal((await local.open()(compare(size))).code, 'invalid_request');
  assert.equal(local.calls.length, 0);
  const { open, calls } = fixture(null, true);
  assert.equal(open({...sender, url:getURL('panel.html'), documentId:'unknown', frameId:7}), null);
  assert.equal(open({...sender, id:'other'}), null);
  assert.equal(open({...sender, url:'https://app.bulk.trade/'}), null);
  assert.equal((await open(sender, 'perp-assistance-v1')(compare(size))).code, 'invalid_request');
  for (const message of [{...compare(size), mode:'demo'}, {...compare(size), generation:'invalid'},
    compare({...size, account:'private'}), compare({...size, facts:[...size.facts,'extra']}),
    compare(assistanceInput('news', {publication_lead:1,price_change:-2,counterexamples:0}, 'en')),
    compare(mixed), compare(plan, {account:'wallet', revision:'r1'})])
    assert.equal((await open()(message)).code, 'invalid_request');
  assert.equal(calls.length, 0);
  assert.equal((await open()(compare(market))).code, 'invalid_explanation');
  assert.equal(calls.length, 1);
});

test('a bound dashboard panel can compare and host revocation aborts pending work', async () => {
  const embedded = { ...sender, frameId:3, documentId:crypto.randomUUID(), url:getURL('panel.html') };
  let connect, attach, disconnect;
  const attached = Promise.withResolvers(), pending = Promise.withResolvers();
  installPanelBridge({
    runtime:{ id, getURL, onConnect:{ addListener:f => { connect = f; } } },
    tabs:{ sendMessage:async () => ({view:'dashboard', href:sender.url}) },
  });
  connect({ name:'perp-panel-detail', sender:embedded, postMessage:attached.resolve,
    onMessage:{ addListener:f => { attach = f; } }, onDisconnect:{ addListener:f => { disconnect = f; } } });
  attach({op:'attach', key:crypto.randomUUID()});
  await attached.promise;
  const {open, revoke, calls} = fixture(() => pending.promise, true);
  const send = open(embedded);
  void send(compare(size));
  assert.equal(calls.length, 1);
  revoke({ origins:['http://127.0.0.1/*'] });
  assert.ok(calls[0].init.signal.aborted);
  pending.resolve(Response.json({explanation:comparisonResponse(size)}));
  await assert.rejects(send(compare(size)), /disconnected/);
  disconnect();
  assert.equal(open(embedded), null);
});

test('one-click history comparisons check the live ledger and never forward account or revision', async t => {
  const owner = {venue:'bulk', account:'private-wallet', revision:'current-account'};
  const meta = new Map([['accounts', { [JSON.stringify([owner.venue,owner.account])]:owner.revision }],
                        ['revision','current-ledger']]);
  const db = {close() {}, transaction() {
    const tx = { objectStore:() => ({ get(key) {
      const request = { result:meta.get(key) };
      queueMicrotask(() => { request.onsuccess?.(); tx.oncomplete?.(); });
      return request;
    } }) };
    return tx;
  } };
  const previous = globalThis.indexedDB;
  globalThis.indexedDB = { open() {
    const request = {result:db};
    queueMicrotask(() => request.onsuccess());
    return request;
  } };
  t.after(() => {
    db.onversionchange?.();
    if (previous === undefined) delete globalThis.indexedDB;
    else globalThis.indexedDB = previous;
  });
  const { open, calls, eraseAccount } = fixture((url, init) =>
    Response.json({explanation:comparisonResponse(JSON.parse(init.body))}), true);
  assert.equal((await open()(compare(mixed,{...owner, revision:'stale'}))).code,'invalid_request');
  assert.equal((await open()(compare(plan,{revision:'stale'}))).code,'invalid_request');
  const interrupted = open();
  void interrupted(compare(mixed,owner));
  eraseAccount(owner);
  await assert.rejects(interrupted(compare(mixed,owner)), /disconnected/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(calls.length,0);
  for (const input of [mixed,plan,pause,detail]) {
    const scope = input === plan ? {revision:'current-ledger'} : owner;
    assert.equal((await open()(compare(input,scope))).op, 'result');
    assert.deepEqual(JSON.parse(calls.at(-1).init.body), input);
  }
  assert.equal(calls.length,4);
});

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

test('a quota approval and its response expire at the UTC day boundary', async t => {
  const midnight = Date.UTC(2026, 0, 2);
  let now;
  t.mock.method(Date, 'now', () => now);
  for (const delayedResponse of [false, true]) {
    now = midnight - 1;
    const response = Promise.withResolvers();
    const { open, calls } = fixture(url => url.endsWith('/quota') && response.promise);
    await pair(open);
    const send = open();
    const { challenge, generation } = await send(prepare(market));
    await send({ op: 'allowance', authorized: true, challenge, generation });
    if (!delayedResponse) now = midnight;
    const pending = send({ op: 'allowance-verified', challenge, generation });
    assert.equal(calls.filter(call => call.url.endsWith('/quota')).length, delayedResponse ? 1 : 0);
    now = midnight;
    response.resolve(Response.json({ remaining: { standard: 10, detail: 2 } }));
    assert.equal((await pending).code, 'invalid_request');
  }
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

test('additional assistance needs its own port, feature grant and matching one-shot consent', async () => {
  const input = assistanceInput('news',{publication_lead:1,price_change:-2,counterexamples:0,raw:'untrusted text'},'en');
  const spec = assistanceSpec(input);
  const result = {focus:spec.focus[0],evidence:input.facts,caveat:spec.caveat[0],next:spec.next[0]};
  const app = fixture((url,init) => {
    if (url.endsWith('/assistance')) {
      assert.deepEqual(JSON.parse(init.body),input);
      return Response.json({explanation:result,remaining:{standard:9,detail:2}});
    }
  });
  const open = () => app.open(sender,'perp-assistance-v1');
  await pair(app.open);
  assert.equal((await app.open()(preview(input))).code,'invalid_request');
  assert.equal((await open()(preview(input))).code,'feature_disabled');
  assert.equal((await open()({...preview(input),mode:'demo'})).code,'invalid_request');
  const key = assistancePermission('news');
  app.local[key]=true;
  app.calls.length=0;
  const attempted = open(), first = await attempted(preview(input));
  assert.equal(app.calls.length,1);
  const [{ url, init }] = app.calls;
  assert.equal(url,explanationOrigin+'/v2/quota');
  assert.equal(init.method,'GET');
  assert.deepEqual(init.headers,{Authorization:'Bearer '+'x'.repeat(43)});
  assert.equal(init.body,undefined);
  assert.equal((await attempted({op:'confirm',...pick(first),public:true,personal:false})).code,'invalid_request');
  const revoked = open(), second = await revoked(preview(input));
  delete app.local[key];
  app.localChange({[key]:{oldValue:true}},'local');
  await assert.rejects(revoked({op:'confirm',...pick(second),feature:'news',public:true,personal:false}));
  assert.ok(!app.calls.some(r=>r.url.endsWith('/assistance')));
  app.local[key]=true;
  const send = open(), last=await send(preview(input));
  const confirmation = await send({op:'confirm',...pick(last),feature:'news',public:true,personal:false});
  assert.equal(confirmation.op,'verify');
  assert.deepEqual((await send({op:'verified',...pick(last)})).explanation,result);
  assert.equal(app.calls.filter(r=>r.url.endsWith('/assistance')).length,1);
  function pick({challenge,generation}) {return {challenge,generation};}
});

test('assistance stops if pairing expires or the UTC day changes during the last grant read', async t=>{
  let now;
  t.mock.method(Date,'now',()=>now);
  for (const [start,delay,expected] of [
    [Date.UTC(2026,0,1,12),60000,'unauthorized'],
    [Date.UTC(2026,0,1,23,59,59),1000,'invalid_request'],
  ]) {
    now=start;
    const app=fixture();
    await pair(app.open);
    const input=assistanceInput('news',{publication_lead:1,price_change:-1,counterexamples:0},'en');
    app.local[assistancePermission('news')]=true;
    const send=app.open(sender,'perp-assistance-v1'), data=preview(input);
    const {challenge}=await send(data);
    const token={challenge,generation:data.generation};
    assert.equal((await send({op:'confirm',...token,feature:'news',public:true,personal:false})).op,'verify');
    let release, enter;
    const started=new Promise(resolve=>{enter=resolve;});
    app.api.storage.local.get=()=>new Promise(resolve=>{release=()=>resolve(app.local);enter();});
    const pending=send({op:'verified',...token});
    await started;
    now=start+delay;
    release();
    assert.equal((await pending).code,expected);
    assert.equal(app.calls.filter(c=>c.url.endsWith('/assistance')).length,0);
  }
});
