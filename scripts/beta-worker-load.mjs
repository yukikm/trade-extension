import assert from 'node:assert/strict';
import {createHash,randomUUID} from 'node:crypto';
import {mkdtemp, readFile, rename, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {build} from 'esbuild';
import {convertV4MiniflareOptions,Miniflare,Response as EdgeResponse} from 'miniflare';
import {exampleRequests,explanationSpec,validExplanation} from '../extension/explanation-contract.js';
import {betaExtensionOrigin as origin} from './beta-identity.js';
import {p95} from './beta-market-load.mjs';
import {loadWorkerInvite,writeWorkerInvite} from './beta-invite.mjs';

const sha = str=>createHash('sha256').update(str).digest('hex');
const issue = (path,operation='invite')=>{
  writeWorkerInvite(path,operation);
  const invite=loadWorkerInvite(path);
  return {...invite,hash:sha(invite.code)};
};
const config = JSON.parse(await readFile(new URL('../server/worker/wrangler.jsonc',import.meta.url),'utf8'));
const entry = 'server/worker/index.js';
const buildOptions = {format:'esm',platform:'neutral',bundle:true,write:false,external:['node:*','cloudflare:*']};

export async function workerLoad() {
  const script=(await build({...buildOptions,entryPoints:[entry]})).outputFiles[0].text;
  const broken=(await build({...buildOptions,stdin:{contents:
    "export {ExplanationGate} from './server/worker/index.js'; export default {fetch(){return Response.json({code:'fixture_failed_release'},{status:503})}}",resolveDir:process.cwd()}})).outputFiles[0].text;
  const inputs=exampleRequests(), standard=inputs.find(x=>!explanationSpec(x).detail), detail=inputs.find(x=>explanationSpec(x).detail);
  const dir=await mkdtemp(join(tmpdir(),'perp-beta-load-'));
  const inviteFile=i=>join(dir,'invite-'+i+'.json');
  let mf, ledger, callCount=0, nextFault=null, gate;
  const totals={standard:{calls:0,inputTokens:0,outputTokens:0},detail:{calls:0,inputTokens:0,outputTokens:0}};
  const times=new Map();
  async function start(invites, code=script) {
    if (mf) await mf.dispose();
    mf=new Miniflare(convertV4MiniflareOptions({name:'beta-load',modules:true,script:code,cf:false,
      unsafeInspectDurableObjects:true,compatibilityDate:config.compatibility_date,compatibilityFlags:config.compatibility_flags,
      resourcePersistencePath:dir,durableObjects:{GATE:{className:'ExplanationGate',useSQLite:true}},
      bindings:{INVITE_HASHES:JSON.stringify(invites.map(({user,hash})=>({user,hash}))),OPENAI_API_KEY:'offline-fixture'},
      async outboundService(req) {
        assert.equal(req.url,'https://api.openai.com/v1/responses');
        assert.equal(req.headers.get('authorization'),'Bearer offline-fixture');
        callCount++;
        if (gate) {gate.started.resolve(); await gate.finish.promise;}
        await delay(5);
        if (nextFault) {const status=nextFault;nextFault=null;return new EdgeResponse(null,{status});}
        const body=await req.json(), input=JSON.parse(body.input), spec=explanationSpec(input);
        const name=spec.detail?'detail':'standard', tokens=spec.detail?[3000,600]:[1500,400];
        totals[name].calls++;totals[name].inputTokens+=tokens[0];totals[name].outputTokens+=tokens[1];
        const result={focus:spec.focus[0],evidence:spec.required,caveat:spec.caveat[0],next:spec.detail?spec.next.slice(0,2):spec.next[0]};
        return EdgeResponse.json({status:'completed',usage:{input_tokens:tokens[0],output_tokens:tokens[1]},output:[
          {type:'message',role:'assistant',status:'completed',content:[{type:'output_text',text:JSON.stringify(result)}]}]});
      },
    }));
    await mf.ready;
    ledger=await mf.unsafeGetDurableObjectStorage('beta-load','ExplanationGate',{name:'beta-v1'});
  }
  async function send(route,status,{body,token,id,from=origin,sample}={}) {
    const headers={'content-type':'application/json',origin:from};
    if (token) headers.authorization='Bearer '+token;
    if (id) headers['x-request-id']=id;
    const at=performance.now();
    const res=await mf.dispatchFetch('https://beta.example.invalid/v2/'+route,{method:route==='quota'?'GET':'POST',headers,body:JSON.stringify(body)});
    const data=await res.json();
    if (data.code !== 'fixture_failed_release') assert.equal(res.headers.get('cache-control'),'no-store');
    assert.equal(res.status,status,route+' expected '+status+' received '+res.status+' '+(data.code??''));
    if (sample) { if (!times.has(sample)) times.set(sample,[]);times.get(sample).push(performance.now()-at); }
    return data;
  }
  const gen=(token,body,status=200,id=randomUUID(),sample)=>send('explanations',status,{token,body,id,sample});
  async function spend() { return (await ledger.exec('SELECT coalesce(sum(cost),0) AS micros, count(*) AS requests FROM explanation_usage'))[0]; }
  try {
    const invitations=Array.from({length:20},(_,i)=>issue(inviteFile(i)));
    await start(invitations);
    await send('pair',401,{body:{code:'missing-invite-code'}});
    await send('pair',403,{body:{code:'synthetic'},from:'https://example.invalid'});
    await send('quota',401);
    await gen(null,standard,401);
    await send('unpair',401);
    const tokens=await Promise.all(invitations.map(async ({code})=>(await send('pair',200,{body:{code},sample:'pair'})).token));
    for (const [name,input] of [['standard',standard],['detail',detail]]) {
      const results=await Promise.all(tokens.map(token=>gen(token,input,200,randomUUID(),name)));
      assert.ok(results.every(r=>validExplanation(input,r.explanation)));
    }
    await Promise.all(tokens.map(token=>send('quota',200,{token,sample:'quota'})));
    const measured=await spend();
    assert.equal(measured.requests,40);assert.equal(measured.micros,310000);
    const load={routes:Object.fromEntries([...times].map(([k,v])=>[k,{requests:v.length,p95Ms:p95(v)}])),
      tokens:structuredClone(totals),ledgerMicroUsd:measured.micros,modelCalls:callCount};
    const t=tokens[0], id=randomUUID();
    gate={started:Promise.withResolvers(),finish:Promise.withResolvers()};
    const first=gen(t,standard,200,id);
    try {
      await Promise.race([gate.started.promise,first.then(()=>{throw Error('missing reservation');})]);
      assert.equal((await gen(t,standard,409,id)).code,'duplicate_request');
      assert.equal((await gen(t,standard,429)).code,'busy');
    } finally {gate.finish.resolve();gate=null;}
    await first;
    // A failed upstream response has unknown usage. Retain its reservation,
    // release the per-person lock and accept the next distinct request.
    const before=await spend();nextFault=429;
    assert.equal((await gen(t,standard,429)).code,'rate_limited');
    const after=await spend();assert.ok(after.micros>before.micros);
    await gen(t,standard);
    assert.equal((await gen(t,standard,409,id)).code,'duplicate_request');
    // Seed prior spend only in this temporary SQLite fixture. The next real
    // Worker request checks its production rolling $10 limit before the model.
    const seed=sha(randomUUID());
    await ledger.exec('INSERT INTO explanation_usage VALUES (?, ?, ?, ?, ?, ?)',randomUUID(),seed,Date.now()-86_400_000,'standard',10_000_000-(await spend()).micros,0);
    const beforeCap=callCount;
    assert.equal((await gen(tokens[1],standard,429)).code,'budget_exceeded');
    assert.equal(callCount,beforeCap);
    await ledger.exec('UPDATE explanation_usage SET at_ms=? WHERE request_hash=?',Date.now()-8*86_400_000,seed);
    await gen(tokens[1],standard);
    const quota=await send('quota',200,{token:t});
    // Move only this synthetic session's expiration into the past.
    await ledger.exec('UPDATE sessions SET expires=? WHERE id=?',Date.now()-1,sha(tokens[2]));
    await send('quota',401,{token:tokens[2]});
    await send('pair',200,{body:{code:invitations[2].code}});
    await rename(inviteFile(0),inviteFile(0)+'.disabled');
    await start(invitations.slice(1));
    await send('quota',401,{token:t});
    await send('pair',401,{body:{code:invitations[0].code}});
    await send('quota',200,{token:tokens[1]});
    await start([]);
    const beforeDisabled=callCount;
    for (const result of [await send('quota',503,{token:t}),await send('pair',503,{body:{code:invitations[0].code}}),
      await gen(t,standard,503)]) assert.equal(result.code,'explanations_disabled');
    await send('unpair',200,{token:tokens[3]});
    await send('unpair',401,{token:tokens[3]});
    assert.equal(callCount,beforeDisabled);
    const rotated=issue(inviteFile(0),'reissue');
    assert.equal(rotated.user,invitations[0].user);
    const current=[rotated,...invitations.slice(1)];
    await start(current);
    await send('quota',401,{token:t});
    await send('pair',401,{body:{code:invitations[0].code}});
    const fresh=await send('pair',200,{body:{code:rotated.code}});
    assert.deepEqual(fresh.remaining,quota.remaining);
    await start(current,broken);
    await send('quota',503,{token:fresh.token});
    await start(current);
    assert.deepEqual((await send('quota',200,{token:fresh.token})).remaining,quota.remaining);
    await send('quota',401,{token:t});
    await send('unpair',200,{token:fresh.token});
    await send('quota',401,{token:fresh.token});
    const controls=['authentication and no-store','session expiry and renewal','selective invite removal','last invite removal disables pair, quota and generation; session holders can still unpair','duplicate reservation','concurrent reservation','upstream 429 and recovery','rolling budget and recovery',
      'revocation and reissue preserve quota','code rollback preserves current invites','unpair invalidates session'];
    return {load,controls,unknownUsageReservedMicroUsd:after.micros-before.micros};
  } finally {try {await mf?.dispose();} finally {await rm(dir,{recursive:true,force:true});}}
}
