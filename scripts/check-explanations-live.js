// Explicit paid evaluation. Never read the extension profile, plan store or journal.
import { once } from 'node:events';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import { createMarketServer } from '../server/market-api.js';
import { exampleRequests, validExplanation } from '../extension/explanation-contract.js';

if (!process.env.OPENAI_API_KEY) throw Error('Set OPENAI_API_KEY in the server .env');
const examples = exampleRequests().filter(input => !process.argv[2] || input.basis === process.argv[2]);
assert.ok(examples.length, 'Unknown comparison basis');
const code = randomUUID();
let total = 0, calls = 0, failures = 0;
const server = createMarketServer({
  explanationsEnabled: true, pairingCode: code, usageFile: null, invitesFile: null, extensionOrigin: null,
  fetcher: async (url, options) => {
    assert.equal(url, 'https://api.openai.com/v1/responses');
    const body = JSON.parse(options.body);
    assert.equal(body.store, false);
    const response = await fetch(url, options);
    calls++;
    const result = await response.clone().json();
    const usage = result.usage;
    if (usage) {
      const factor = body.model === 'gpt-6.2-sol' ? 2 : 1;
      total += factor * (usage.input_tokens + 5 * usage.output_tokens);
    }
    console.log(body.model, 'HTTP', response.status, result.status ?? result.error?.code,
      usage ? [usage.input_tokens, usage.output_tokens] : '');
    return response;
  },
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
try {
  const base = 'http://127.0.0.1:' + server.address().port + '/v2/';
  const headers = { 'Content-Type': 'application/json' };
  const post = (route, body) => fetch(base + route, {
    method: 'POST', headers, redirect: 'error', body: JSON.stringify(body),
  });
  const pair = await post('pair', { code });
  assert.equal(pair.status, 200);
  headers.Authorization = 'Bearer ' + (await pair.json()).token;
  for (const input of examples) {
    headers['X-Request-Id'] = randomUUID();
    const start = performance.now();
    const res = await post('explanations', input);
    const { explanation, code: error } = await res.json();
    const valid = res.ok && validExplanation(input, explanation);
    if (!valid) failures++;
    console.log(valid ? 'PASS' : 'FAIL', input.task, input.basis, Math.round(performance.now() - start) + 'ms',
      valid ? [explanation.focus, ...[explanation.next].flat()] : error);
  }
  console.log(calls, 'OpenAI responses, estimated standard cost USD', (total / 1e6).toFixed(6));
  assert.equal(failures, 0);
  assert.equal(calls, examples.length);
} finally {
  server.close();
}
