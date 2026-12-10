// No OpenAI key or extension profile is needed. Only --live requests paid explanations.
import { randomUUID } from 'node:crypto';
import { exampleRequests, explanationSpec, validExplanation } from '../extension/explanation-contract.js';

const origin = process.env.PERP_ATLAS_TEST_ORIGIN;
const extension = process.env.PERP_ATLAS_TEST_EXTENSION;
const invite = process.env.PERP_ATLAS_TEST_INVITE;
const live = process.argv[2] === '--live';
if (process.argv.length > (live ? 3 : 2)) throw Error('Usage: node scripts/check-worker.mjs [--live]');
if (!/^(?:https:\/\/[a-z0-9-]+\.[a-z0-9-]+\.workers\.dev|http:\/\/127\.0\.0\.1(?::\d{1,5})?)$/.test(origin) ||
    !URL.canParse(origin) || new URL(origin).origin !== origin)
  throw Error('PERP_ATLAS_TEST_ORIGIN must be an exact HTTPS Worker origin or HTTP loopback origin');
if (!/^chrome-extension:\/\/[a-p]{32}$/.test(extension))
  throw Error('Set PERP_ATLAS_TEST_EXTENSION to the beta chrome-extension origin');
if (!/^[A-Za-z0-9_-]{32,128}$/.test(invite) || /^sk-/i.test(invite) || invite === process.env.OPENAI_API_KEY)
  throw Error('Set PERP_ATLAS_TEST_INVITE to a dedicated test invitation');

// Never log response bodies, authentication headers, or underlying fetch errors.
async function request(path, status, { method = 'POST', from = extension, token, body, id, code } = {}) {
  const headers = { Origin: from };
  if (token) headers.Authorization = 'Bearer ' + token;
  if (body) headers['Content-Type'] = 'application/json';
  if (id) headers['X-Request-Id'] = id;
  if (method === 'OPTIONS') {
    headers['Access-Control-Request-Method'] = 'POST';
    headers['Access-Control-Request-Headers'] = 'content-type, authorization, x-request-id';
  }
  const label = method + ' ' + path;
  let response, data;
  try {
    response = await fetch(origin + path, {
      method, headers, body: JSON.stringify(body), redirect: 'error', credentials: 'omit',
      signal: AbortSignal.timeout(25_000),
    });
    if (response.status === status && status !== 204 && (status === 200 || code)) data = await response.json();
  } catch {
    throw Error(label + ' failed to connect or returned invalid JSON');
  }
  if (response.status !== status) throw Error(label + ' expected HTTP ' + status + ', got ' + response.status);
  if (code && data?.code !== code) throw Error(label + ' expected ' + code);
  if (status === 204) {
    const allowed = response.headers.get('access-control-allow-headers')?.toLowerCase().split(/\s*,\s*/);
    if (response.headers.get('access-control-allow-origin') !== extension ||
        !['authorization', 'content-type', 'x-request-id'].every(key => allowed?.includes(key)))
      throw Error('Invalid CORS preflight');
  }
  if (status === 200 && !response.headers.get('cache-control')?.includes('no-store'))
    throw Error(label + ' must disable caching');
  return data;
}

const compare = (actual, expected) => {
  if (actual?.standard !== expected.standard || actual?.detail !== expected.detail)
    throw Error('Unexpected quota change');
};

await request('/v1/commentaries', 404, { body: {} });
await request('/v2/quota', 401, { method: 'GET' });
await request('/v2/pair', 403, { from: 'https://example.invalid', body: {} });
await request('/v2/pair', 401, { body: { code: randomUUID() } });
await request('/v2/explanations', 204, { method: 'OPTIONS' });
console.log('PASS v1 disabled, unauthenticated and untrusted requests blocked, CORS preflight');
const { token, expiresAt, remaining } = await request('/v2/pair', 200, { body: { code: invite } });
if (!/^[A-Za-z0-9_-]{43}$/.test(token)) throw Error('Invalid session token format');
const quota = async () => (await request('/v2/quota', 200, { method: 'GET', token })).remaining;
try {
  if (!Number.isSafeInteger(expiresAt) || expiresAt <= Date.now() ||
      ![remaining?.standard, remaining?.detail].every(n => Number.isSafeInteger(n) && n >= 0))
    throw Error('Invalid session expiry or quota');
  compare(await quota(), remaining);
  await request('/v2/explanations', 400, { token, id: randomUUID(), body: {}, code: 'invalid_request' });
  compare(await quota(), remaining);
  console.log('PASS pairing, quota and invalid request without quota consumption');
  if (live) {
    const examples = exampleRequests();
    if (examples.length !== 6 || remaining.standard < 5 || remaining.detail < 1)
      throw Error('Need six examples and quota for five standard and one detailed explanation');
    for (const [index, body] of examples.entries()) {
      const id = randomUUID();
      const start = performance.now();
      const result = await request('/v2/explanations', 200, { token, body, id });
      if (!validExplanation(body, result?.explanation)) throw Error('Invalid explanation for ' + body.basis);
      remaining[explanationSpec(body).detail ? 'detail' : 'standard']--;
      compare(result.remaining, remaining);
      console.log('PASS', body.task, body.basis, Math.round(performance.now() - start) + 'ms');
      if (index === 0) {
        await request('/v2/explanations', 409, { token, body, id, code: 'duplicate_request' });
        compare(await quota(), remaining);
        console.log('PASS duplicate request rejected without quota consumption');
      }
    }
    compare(await quota(), remaining);
  }
} finally {
  await request('/v2/unpair', 200, { token });
  await request('/v2/quota', 401, { method: 'GET', token });
  console.log('PASS unpair and revoked session');
}
