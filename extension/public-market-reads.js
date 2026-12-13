// Only public price sources participate. Account data, order actions, AI and
// authenticated requests always use their caller's original transport.
const routes = new Map([
  ['https://api.geckoterminal.com', /^\/api\/v2\/(?:search\/pools|networks\/[^/]+\/pools\/[^/]+\/ohlcv\/minute)$/],
  ['https://mainnet-api1.bulk.trade', /^\/api\/v1\/(?:klines|l2book|ticker\/[A-Z0-9._-]+)$/],
  ['https://api.pacifica.fi', /^\/api\/v1\/(?:kline(?:\/mark)?|book|trades|info\/prices)$/],
  ['https://perp-api.phoenix.trade', /^\/v1\/(?:candles_v2\/[A-Z0-9._-]+|trades\/[A-Z0-9._-]+\/fills|view\/orderbook\/[A-Z0-9._-]+|funding\/[A-Z0-9._-]+\/rates)$/],
  ['https://perps-api.jup.ag', /^\/(?:v1\/pyth\/fixed_rate%40200ms\/history|v2\/pool-info)$/],
  ['https://gmtrade-web-backend.gmtrade.xyz', /^\/(?:v2\/cache\/prices\/candles|cache\/prices\/tickers)$/],
  ['http://127.0.0.1:8787', /^\/v1\/markets\/[a-zA-Z0-9._:-]+\/bars$/],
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

// The dashboard can identify public observations, but cannot supply the
// prices for an analysis. Keep a bounded worker-only copy of the responses
// and replay them through the existing market readers. Neither a market
// file nor an extension restart can manufacture a valid receipt.
const receipts = new Map(), receiptRequest = Symbol('market receipt');
function rememberRead(sender, target, record) {
  const tabId = sender.tab?.id, documentId = sender.documentId;
  const url = marketURL(target);
  if (!Number.isInteger(tabId) || !documentId || record.status !== 200 ||
      !record.body || record.body.length > 1_048_576 ||
      !/\/(?:search|ohlcv|klines|kline|candles_v2|history|candles|bars)(?:\/|$)/.test(url.pathname)) return record;
  const token = crypto.randomUUID();
  receipts.set(token, { tabId, documentId, url:url.href, record, at:Date.now() });
  if (receipts.size > 64) receipts.delete(receipts.keys().next().value);
  return { ...record, token };
}

function responseOf(record) {
  return new Response(record.body, { status: record.status, headers: {...record.headers, 'X-Perp-Atlas-Rate-Handled': '1'} });
}

export function captureMarketReads(fetcher, reads) {
  if (!reads || globalThis.location?.protocol !== 'chrome-extension:' || !globalThis.document) return fetcher;
  return (url, options) => fetcher(url, { ...options, [receiptRequest]:reads });
}

export function recordedMarketReads(reads, { tabId, documentId }) {
  if (!Array.isArray(reads?.tokens) || !reads.tokens.length || reads.tokens.length > 8) return null;
  const selected = new Map();
  for (const token of reads.tokens) {
    const receipt = receipts.get(token);
    if (!receipt || receipt.tabId !== tabId || receipt.documentId !== documentId ||
        selected.has(receipt.url)) return null;
    selected.set(receipt.url, receipt);
  }
  return {
    retrievedAt: Math.max(...[...selected.values()].map(item => item.at)),
    fetcher: async url => {
      const item = selected.get(marketURL(url)?.href);
      if (!item) throw Error('Missing public observation');
      return responseOf(item.record);
    },
  };
}

// A local bars response carries all revisions observed by the server. Older
// cutoffs may select an earlier revision or turn a covered slot into a gap.
function localBarWindow(url, now) {
  if (url.origin !== 'http://127.0.0.1:8787') return null;
  const q = url.searchParams;
  if (q.size !== 5 || q.get('intervalMs') !== '300000' || q.get('quote') !== 'USD') return null;
  const fields = ['from', 'to', 'knownThrough'];
  if (!fields.every(k => /^(0|[1-9]\d{0,15})$/.test(q.get(k)) && Number.isSafeInteger(Number(q.get(k))))) return null;
  const [from, to, cutoff] = fields.map(k => Number(q.get(k)));
  if (from >= to || from % 300000 || to % 300000 || to - from > 1000 * 300000 || cutoff > now) return null;
  return { from, to, cutoff };
}

function selectLocalBars(record, { from, to, cutoff }) {
  if (record.status !== 200) return record;
  const snapshot = JSON.parse(record.body), step = 300000;
  if (!Number.isSafeInteger(snapshot.knownThrough) || !Array.isArray(snapshot.data) ||
      !Array.isArray(snapshot.gaps) || snapshot.intervalMs !== step)
    throw Error('Invalid local bar revision envelope');
  if (cutoff > snapshot.knownThrough) return null;
  const data = snapshot.data.filter(row => Number.isSafeInteger(row.availableAt) && row.availableAt <= cutoff);
  const covered = new Set(data.map(row => row.startAt));
  const reasons = new Map();
  for (const gap of snapshot.gaps) {
    if (!Number.isSafeInteger(gap.from) || !Number.isSafeInteger(gap.to) || gap.from < from || gap.to > to ||
        gap.from % step || gap.to % step || gap.to <= gap.from) throw Error('Invalid local bar gap');
    for (let time = gap.from; time < gap.to; time += step) reasons.set(time, gap.reason);
  }
  const gaps = [];
  for (let time = from; time < to; time += step) {
    if (covered.has(time)) continue;
    const reason = reasons.get(time) || 'version_unavailable', previous = gaps.at(-1);
    if (previous?.to === time && previous.reason === reason) previous.to += step;
    else gaps.push({ from: time, to: time + step, reason });
  }
  return { ...record, body: JSON.stringify({ ...snapshot, data, gaps, knownThrough: cutoff,
    coverage: !covered.size ? 'none' : gaps.length ? 'partial' : 'complete' }) };
}

export function createPublicReads({ fetcher = (...args) => fetch(...args), clock = Date.now, sleep = delay, session } = {}) {
  const pending = new Map(), cooldown = new Map(), restored = new Map(), writes = new Map();
  const storageKey = origin => 'perp-atlas/public-market-retry:' + origin;
  function restore(origin) {
    if (!restored.has(origin)) {
      const key = storageKey(origin);
      const task = session.get(key).then(values => {
        const until = values[key];
        if (Number.isSafeInteger(until) && until > clock()) cooldown.set(origin, Math.max(cooldown.get(origin) || 0, until));
      }).catch(error => { restored.delete(origin); throw error; });
      restored.set(origin, task);
    }
    return restored.get(origin);
  }
  function persist(origin) {
    const previous = writes.get(origin) || Promise.resolve();
    // Calls for distinct windows may receive 429s in a different order.
    const next = previous.catch(() => {}).then(() => session.set({ [storageKey(origin)]: cooldown.get(origin) }));
    writes.set(origin, next);
    return next;
  }
  function limited(wait) {
    return {status:429, headers:{'Retry-After': String(Math.ceil(wait / 1000))}, body:null};
  }
  async function read(url, signal) {
    if (session) await restore(url.origin);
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
        const until = Math.min(Number.MAX_SAFE_INTEGER, now + retryDelay(headers['Retry-After'], now));
        cooldown.set(url.origin, Math.max(until, cooldown.get(url.origin) || 0));
        if (session) await persist(url.origin);
        if (!attempt && until - now <= maxWait) {
          await response.body?.cancel();
          continue;
        }
      }
      const body = response.body === null ? null : await response.text();
      return { status: response.status, headers, body };
    }
  }
  function shared(url, signal) {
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
  }
  return async function get(target, signal) {
    signal?.throwIfAborted();
    const url = marketURL(target);
    if (!url) throw Error('Unsupported public market URL');
    const window = localBarWindow(url, clock());
    if (!window) return shared(url, signal);
    const versions = new URL(url);
    versions.searchParams.set('knownThrough', 'latest');
    // A later tab can join after the server serialized the first envelope.
    // Only readers outside that envelope share a second observation.
    for (let attempt = 0; attempt < 2; attempt++) {
      signal?.throwIfAborted();
      const result = await shared(versions, signal);
      if (result.status === 400) {
        let error;
        try { error = JSON.parse(result.body); } catch { return result; }
        if (error?.code !== 'invalid_request') return result;
        break;
      }
      const selected = selectLocalBars(result, window);
      if (selected) return selected;
    }
    // A legacy server or a server whose clock is behind must evaluate the
    // original numeric cutoff itself. Never advance the envelope's timestamp.
    signal?.throwIfAborted();
    return shared(url, signal);
  };
}

const localGet = createPublicReads({ session: globalThis.chrome?.storage?.session });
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
        if (!lifetime.signal.aborted)
          port.postMessage({ result: message.receipt ? rememberRead(port.sender, message.url, result) : result });
      } catch {
        if (!lifetime.signal.aborted) port.postMessage({ error:true });
      }
    };
    port.onMessage.addListener(receive);
  });
}

function workerGet(url, signal, reads) {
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
      if (message.result) {
        if (message.result.token) reads?.tokens.push(message.result.token);
        resolve(message.result);
      }
      else reject(Error('Public market request failed'));
      disconnect();
    });
    port.postMessage({url, receipt:!!reads});
  });
}

export async function publicMarketFetch(target, options = {}) {
  if ((options.method && options.method !== 'GET') || options.body || options.headers ||
      (options.credentials && options.credentials !== 'omit') || !marketURL(target))
    return globalThis.fetch(target, options);
  const dashboard = globalThis.location?.protocol === 'chrome-extension:' && globalThis.document &&
    location.pathname === '/dashboard.html' && globalThis.chrome?.runtime?.connect;
  return responseOf(await (dashboard ? workerGet : localGet)(String(target), options.signal, options[receiptRequest]));
}

export function scopedMarketFetch(fetcher, signal) {
  if (!signal) return fetcher;
  return (url, options = {}) => fetcher(url, { ...options, signal: options.signal ?
    AbortSignal.any([signal, options.signal]) : signal });
}
