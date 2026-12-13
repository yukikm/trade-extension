import { createServer } from 'node:http';
import { randomBytes } from 'node:crypto';
import { homedir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { ApiError, marketDirectory, publicMarketAllowed } from './market-data.js';
import { localFundamentals } from './fundamentals-loopback.js';
import { personalFundamentalsEnv } from './fundamentals-personal.js';
import { fundamentalsRoute } from './fundamentals-api.js';
import { createExplanations } from './explanations.js';

const textMetrics = new Set([
  'spotReturnPct',
  'perpReturnPct',
  'volumeVsMedianRatio',
  'meanNetUsd',
  'lowerTailMeanUsd',
]);
const countMetrics = new Set(['baselineBarCount', 'evaluatedCount']);
const object = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

function checkCommentary(body, now) {
  if (
    !object(body) ||
    Object.keys(body).length !== 3 ||
    !publicMarketAllowed(body.market) ||
    !Number.isSafeInteger(body.asOf) ||
    body.asOf < 0 ||
    body.asOf > now ||
    !object(body.metrics) ||
    !Object.keys(body.metrics).length
  )
    throw new ApiError(400, 'invalid_request');
  for (const [name, value] of Object.entries(body.metrics)) {
    const decimal = typeof value === 'string' && value.length <= 32 && /^-?(0|[1-9]\d*)(\.\d+)?$/.test(value);
    if (textMetrics.has(name) && decimal && !(name === 'volumeVsMedianRatio' && Number(value) < 0)) continue;
    if (countMetrics.has(name) && Number.isSafeInteger(value) && value >= 0) continue;
    throw new ApiError(400, 'invalid_request');
  }
}

async function readBody(req, parse = JSON.parse, allowEmpty = false) {
  const json = req.headers['content-type']?.split(';')[0].trim() === 'application/json';
  if (!json && !allowEmpty) throw new ApiError(400, 'invalid_request');
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 4096) throw new ApiError(400, 'invalid_request');
    chunks.push(chunk);
  }
  if (allowEmpty && !size) return {};
  if (!json) throw new ApiError(400, 'invalid_request');
  try {
    return parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks)));
  } catch {
    throw new ApiError(400, 'invalid_request');
  }
}

function validateCommentary(data, input) {
  if (
    !object(data) ||
    typeof data.text !== 'string' ||
    !data.text.trim() ||
    [...data.text].length > 240 ||
    /[<>\u0000-\u001f]/u.test(data.text) ||
    !Array.isArray(data.evidence) ||
    !data.evidence.length ||
    !data.evidence.every((k) => typeof k === 'string' && Object.hasOwn(input.metrics, k))
  ) {
    throw new ApiError(503, 'commentary_unavailable');
  }
  return { text: data.text.trim(), evidence: [...new Set(data.evidence)] };
}

async function summarize(input, config, english) {
  if (!config.commentaryEnabled || !config.modelKey) throw new ApiError(503, 'commentary_disabled');
  const response = await config.fetcher('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    redirect: 'error',
    headers: { 'content-type': 'application/json', authorization: 'Bearer ' + config.modelKey },
    signal: AbortSignal.timeout(12_000),
    body: JSON.stringify({
      model: 'gpt-4.1-mini',
      max_completion_tokens: 400,
      store: false,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: english
            ? 'Explain the market in English using only the supplied metrics. Do not give investment advice, suggest orders or speculate about causes. Return JSON with text (plain text, maximum 240 characters) and evidence (an array of the metrics keys used).'
            : '許可された数値だけから日本語で市場を説明してください。投資助言、原因の推測、注文の提案は禁止です。text（240文字以内のプレーンテキスト）とevidence（使用したmetricsキーの配列）のJSONを返してください。',
        },
        { role: 'user', content: JSON.stringify(input) },
      ],
    }),
  });
  if (response.status === 429) throw new ApiError(429, 'commentary_rate_limited');
  if (!response.ok) throw new ApiError(503, 'commentary_unavailable');
  try {
    const payload = await response.json();
    return validateCommentary(JSON.parse(payload.choices[0].message.content), input);
  } catch {
    throw new ApiError(503, 'commentary_unavailable');
  }
}

function originAllowed(origin) {
  return (
    /^chrome-extension:\/\/[a-p]{32}$/.test(origin) ||
    /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)
  );
}

export function createMarketServer(options = {}) {
  const { now = Date.now, fetcher = fetch } = options;
  const demoKey = options.demoKey ?? process.env.COINGECKO_DEMO_API_KEY;
  const config = {
    now,
    fetcher,
    proKey: process.env.COINGECKO_PRO_API_KEY || (demoKey ? undefined : process.env.COINGECKO_API_KEY),
    demoKey,
    modelKey: process.env.OPENAI_API_KEY,
    commentaryEnabled: process.env.COMMENTARY_ENABLED === '1',
    explanationsEnabled: process.env.EXPLANATIONS_ENABLED === '1',
    assistanceFeatures: process.env.ASSISTANCE_FEATURES,
    pairingCode: process.env.EXPLANATIONS_PAIRING_CODE,
    invitesFile: process.env.EXPLANATIONS_INVITES_FILE,
    extensionOrigin: process.env.EXPLANATIONS_EXTENSION_ORIGIN,
    ...options,
  };
  const beta = !!(config.invitesFile || config.extensionOrigin);
  const origins = (config.extensionOrigin || '').split(',').map(value => value.trim());
  if (beta && (!isAbsolute(config.invitesFile || '') ||
      !origins.every(value => /^chrome-extension:\/\/[a-p]{32}$/.test(value))))
    throw Error('Set an absolute EXPLANATIONS_INVITES_FILE and exact EXPLANATIONS_EXTENSION_ORIGIN values together');
  const marketData = marketDirectory(config);
  const explanations = createExplanations(config);
  const fundamentals = beta ? null : localFundamentals(config, explanations);
  const server = createServer(
    { requestTimeout: 15_000, headersTimeout: 10_000, maxHeaderSize: 8192 },
    async (req, res) => {
      res.setHeader('content-type', 'application/json; charset=utf-8');
      res.setHeader('x-content-type-options', 'nosniff');
      res.setHeader('cache-control', 'no-store');
      const send = (status, value) => {
        res.writeHead(status);
        res.end(JSON.stringify(value));
      };
      try {
        if (!/^(localhost|127\.0\.0\.1)(:\d+)?$/i.test(req.headers.host || ''))
          throw new ApiError(403, 'forbidden');
        const url = new URL(req.url, 'http://127.0.0.1');
        const v2 = url.pathname.startsWith('/v2/');
        // A beta proxy must never expose the unauthenticated market API or v1 commentary.
        if (beta && !v2) throw new ApiError(404, 'not_found');
        const origin = req.headers.origin;
        if (
          (beta && !origins.includes(origin) && (origin || req.method !== 'GET')) ||
          (v2 && origin && !origin.startsWith('chrome-extension://')) ||
          (origin && !originAllowed(origin)) ||
          (!origin && req.headers['sec-fetch-site'] === 'cross-site')
        ) {
          throw new ApiError(403, 'forbidden');
        }
        const action = fundamentalsRoute.exec(url.pathname)?.[1];
        if (!action && url.pathname.startsWith('/v2/fundamentals/')) throw new ApiError(404, 'not_found');
        if (action) {
          if (!fundamentals) throw new ApiError(404, 'not_found');
          fundamentals.check(req);
          if (url.search || req.headers['content-encoding'] !== undefined) throw new ApiError(400, 'invalid_request');
        }
        if (origin) {
          res.setHeader('access-control-allow-origin', origin);
          res.setHeader('vary', 'Origin');
        }
        if (req.method === 'OPTIONS') {
          res.setHeader('access-control-allow-methods', action ? 'POST, OPTIONS' : 'GET, POST, OPTIONS');
          res.setHeader('access-control-allow-headers', v2 ? 'Content-Type, Authorization, X-Request-Id' : 'Content-Type');
          res.writeHead(204);
          res.end();
          return;
        }
        if (v2) {
          if (url.search || req.headers['content-encoding'] !== undefined) throw new ApiError(400, 'invalid_request');
          const controller = new AbortController();
          res.once('close', () => controller.abort());
          send(200, action ? await fundamentals.handle(req, action, readBody, controller.signal) :
            await explanations(req, url.pathname, readBody, controller.signal));
          return;
        }
        if (url.pathname === '/v1/commentaries') {
          if (req.method !== 'POST') throw new ApiError(405, 'method_not_allowed');
          if (url.search) throw new ApiError(400, 'invalid_request');
          const input = await readBody(req);
          checkCommentary(input, now());
          send(200, await summarize(input, config, req.headers['accept-language'] === 'en'));
          return;
        }
        const match = /^\/v1\/markets\/([^/]+)\/(snapshot|bars|materials)$/.exec(url.pathname);
        if (!match) throw new ApiError(404, 'not_found');
        if (!publicMarketAllowed(match[1])) throw new ApiError(404, 'unknown_market');
        if (req.method !== 'GET') throw new ApiError(405, 'method_not_allowed');
        send(200, await marketData(match[1], match[2], url.searchParams));
      } catch (e) {
        const err =
          e instanceof ApiError
            ? e
            : ['TimeoutError', 'AbortError'].includes(e?.name)
              ? new ApiError(504, 'source_timeout')
              : new ApiError(503, 'source_unavailable');
        if (err.retryAfter && /^(\d{1,7}|[A-Za-z0-9,: -]{1,40})$/.test(err.retryAfter))
          res.setHeader('retry-after', err.retryAfter);
        send(err.status, { code: err.code, lastSuccessAt: null, gaps: err.gaps ?? [] });
      }
    }
  );
  if (fundamentals) server.once('close', fundamentals.close);
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.env.PORT ?? 8787);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535)
    throw new Error('PORT must be between 1 and 65535');
  const personal = process.argv.includes('--personal-fundamentals');
  if (personal && port !== 8787) throw Error('Set PORT=8787 for the local extension.');
  const fundamentalsEnv = personal ? personalFundamentalsEnv(process.env) : process.env;
  const enabled = personal || (process.env.EXPLANATIONS_ENABLED === '1' && !!process.env.OPENAI_API_KEY?.trim());
  const beta = !!(process.env.EXPLANATIONS_INVITES_FILE || process.env.EXPLANATIONS_EXTENSION_ORIGIN);
  const generate = enabled && !beta && !process.env.EXPLANATIONS_PAIRING_CODE && process.stdout.isTTY;
  const pairingCode = generate ? randomBytes(16).toString('hex') : process.env.EXPLANATIONS_PAIRING_CODE;
  if (enabled && !beta && (!/^[!-~]{16,128}$/.test(pairingCode || '') || (personal && /^sk-/i.test(pairingCode))))
    throw Error('Set EXPLANATIONS_PAIRING_CODE to 16–128 printable non-space ASCII characters');
  const generateSearch = personal && !fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE && process.stdout.isTTY;
  if (generateSearch) fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE = randomBytes(16).toString('hex');
  if (personal && (!/^[A-Za-z0-9_-]{32,128}$/.test(fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE || '') ||
      /^sk-/i.test(fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE) || fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE === pairingCode))
    throw Error('Set a separate FUNDAMENTALS_PAIRING_CODE or run interactively.');
  createMarketServer({
    pairingCode, explanationsEnabled: enabled, fundamentalsEnv,
    fundamentalsFile: join(homedir(), '.perp-atlas', 'fundamentals-budget.db'),
    usageFile: join(homedir(), '.perp-atlas', beta ? 'explanations-beta-usage.json' : 'explanations-usage.json'),
  }).listen(port, '127.0.0.1', () => {
    console.log('Perp Atlas market API listening on http://127.0.0.1:' + port);
    if (generateSearch) console.log('ファンダメンタル記事の検索  ' + fundamentalsEnv.FUNDAMENTALS_PAIRING_CODE);
    if (generate) console.log((personal ? 'AI解説  ' : 'Perp Atlas pairing code for this process: ') + pairingCode);
  });
}
