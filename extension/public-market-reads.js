// Only public price sources participate. Account data, order actions, AI and
// authenticated requests always use their caller's original transport.
const routes = new Map([
  ['https://api.geckoterminal.com', /^\/api\/v2\/networks\/[^/]+\/pools\/[^/]+\/ohlcv\/minute$/],
  ['https://mainnet-api1.bulk.trade', /^\/api\/v1\/(?:klines|l2book|ticker\/[A-Z0-9-]+)$/],
  ['https://api.pacifica.fi', /^\/api\/v1\/(?:kline|book|trades|info\/prices)$/],
  ['https://perp-api.phoenix.trade', /^\/v1\/(?:candles_v2\/[A-Z0-9-]+|trades\/[A-Z0-9-]+\/fills|view\/orderbook\/[A-Z0-9-]+|funding\/[A-Z0-9-]+\/rates)$/],
  ['https://perps-api.jup.ag', /^\/(?:v1\/pyth\/fixed_rate%40200ms\/history|v2\/pool-info)$/],
  ['https://gmtrade-web-backend.gmtrade.xyz', /^\/(?:v2\/cache\/prices\/candles|cache\/prices\/tickers)$/],
  ['http://127.0.0.1:8787', /^\/v1\/markets\/[a-z0-9-]+\/bars$/],
]);
const channel = 'perp-atlas-public-market-get';
const timeout = 12_000;
const maxWait = 4_000;

function marketURL(target) {
  const url = new URL(target);
  if (url.username || url.password || url.hash || !routes.get(url.origin)?.test(url.pathname)) return null;
  url.searchParams.sort();
  return url;
}

function retryDelay(header, now) {
  const value = header?.trim();
  if (value && /^\d+$/.test(value)) return Math.min(Number.MAX_SAFE_INTEGER, Number(value) * 1000);
  const date = Date.parse(value);
  return Number.isFinite(date) ? Math.max(0, date - now) : 1000;
}

function delay(ms, signal) {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const stop = () => { clearTimeout(timer); reject(signal.reason); };
    const timer = setTimeout(() => { signal.removeEventListener('abort', stop); resolve(); }, ms);
    signal.addEventListener('abort', stop, { once: true });
  });
}

// A shared operation remains live while at least one caller still wants its
// result. Aborting a single view never aborts another tab's request.
export function subscribe(operation, signal) {
  if (signal?.aborted) return Promise.reject(signal.reason);
  operation.users++;
  return new Promise((resolve, reject) => {
    let active = true;
    function finish(callback, value) {
      if (!active) return;
      active = false;
      signal?.removeEventListener('abort', leave);
      operation.users--;
      callback(value);
    }
    function leave() {
      finish(reject, signal.reason);
      if (!operation.users) operation.controller.abort();
    }
    signal?.addEventListener('abort', leave, { once:true });
    operation.promise.then(value => finish(resolve, value), error => finish(reject, error));
  });
}

function responseOf(record) {
  return new Response(record.body, { status: record.status, headers: {...record.headers, 'X-Perp-Atlas-Rate-Handled': '1'} });
}

export function createPublicReads({ fetcher = (...args) => fetch(...args), clock = Date.now, sleep = delay } = {}) {
  const pending = new Map(), cooldown = new Map();
  function limited(wait) {
    return {status:429, headers:{'Retry-After': String(Math.ceil(wait / 1000))}, body:null};
  }
  async function read(url, signal) {
    const waitUntil = clock() + maxWait;
    for (let attempt = 0; ; attempt++) {
      let wait = (cooldown.get(url.origin) || 0) - clock();
      while (wait > 0) {
        if (clock() + wait > waitUntil) return limited(wait);
        await sleep(wait, signal);
        wait = (cooldown.get(url.origin) || 0) - clock();
      }
      signal.throwIfAborted();
      const response = await fetcher(url.href, { credentials:'omit', redirect:'error', referrerPolicy:'no-referrer',
        cache:'no-store', signal:AbortSignal.any([signal, AbortSignal.timeout(timeout)]) });
      const headers = {};
      for (const name of ['Content-Type', 'Retry-After']) {
        const value = response.headers.get(name);
        if (value !== null) headers[name] = value;
      }
      if (response.status === 429) {
        const now = clock();
        const until = now + retryDelay(headers['Retry-After'], now);
        cooldown.set(url.origin, Math.max(until, cooldown.get(url.origin) || 0));
        if (!attempt && until - now <= maxWait) {
          await response.body?.cancel();
          continue;
        }
      }
      const body = response.body === null ? null : await response.text();
      return { status: response.status, headers, body };
    }
  }
  return async function get(target, signal) {
    signal?.throwIfAborted();
    const url = marketURL(target);
    if (!url) throw Error('Unsupported public market URL');
    const key = url.href;
    let operation = pending.get(key);
    if (!operation || operation.controller.signal.aborted) {
      operation = {controller:new AbortController(), users:0};
      pending.set(key, operation);
      operation.promise = read(url, operation.controller.signal).finally(() => {
        if (pending.get(key) === operation) pending.delete(key);
      });
    }
    return subscribe(operation, signal);
  };
}

const localGet = createPublicReads();
export function installPublicReads(runtime) {
  runtime.onConnect?.addListener(port => {
    if (port.name !== channel) return;
    const page = runtime.getURL('dashboard.html');
    if (port.sender?.id !== runtime.id || port.sender?.frameId !== 0 || port.sender?.url?.split(/[?#]/)[0] !== page) {
      port.disconnect(); return;
    }
    const lifetime = new AbortController();
    port.onDisconnect.addListener(() => lifetime.abort());
    const receive = async message => {
      port.onMessage.removeListener(receive);
      try {
        const result = await localGet(message.url, lifetime.signal);
        if (!lifetime.signal.aborted) port.postMessage({ result });
      } catch {
        if (!lifetime.signal.aborted) port.postMessage({ error:true });
      }
    };
    port.onMessage.addListener(receive);
  });
}

function workerGet(url, signal) {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const port = chrome.runtime.connect({name: channel});
    function disconnect() {
      signal?.removeEventListener('abort', abort);
      port.disconnect();
    }
    function abort() { disconnect(); reject(signal.reason); }
    signal?.addEventListener('abort', abort, { once:true });
    port.onDisconnect.addListener(() => {
      signal?.removeEventListener('abort', abort);
      reject(Error(chrome.runtime.lastError?.message || 'Market data service disconnected'));
    });
    port.onMessage.addListener(message => {
      if (message.result) resolve(message.result);
      else reject(Error('Public market request failed'));
      disconnect();
    });
    port.postMessage({url});
  });
}

export async function publicMarketFetch(target, options = {}) {
  if ((options.method && options.method !== 'GET') || options.body || options.headers ||
      (options.credentials && options.credentials !== 'omit') || !marketURL(target))
    return globalThis.fetch(target, options);
  const dashboard = globalThis.location?.protocol === 'chrome-extension:' && globalThis.document &&
    location.pathname === '/dashboard.html' && globalThis.chrome?.runtime?.connect;
  return responseOf(await (dashboard ? workerGet : localGet)(String(target), options.signal));
}

export function scopedMarketFetch(fetcher, signal) {
  if (!signal) return fetcher;
  return (url, options = {}) => fetcher(url, { ...options, signal: options.signal ?
    AbortSignal.any([signal, options.signal]) : signal });
}
