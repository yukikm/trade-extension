import { isDashboard } from './panel-sender.js';
import { assistancePermission, assistanceSpec, validAssistance } from './assistance-contract.js';
import { database } from './storage.js';
import { readAccountFence } from './account-erasure.js';
import { explanationSpec, validExplanation } from './explanation-contract.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { publicFundamentals } from './fundamentals-endpoint.js';

const endpoint = explanationOrigin + '/v2/';
const key = 'perp-atlas/explanation-session';
const validToken = token => typeof token === 'string' && /^[A-Za-z0-9_-]{43}$/.test(token);
const failed = code => Object.assign(Error(), { code });
const quota = value => {
  if (![value?.standard, value?.detail].every(n => Number.isSafeInteger(n) && n >= 0))
    throw failed('invalid_explanation');
  return { standard: value.standard, detail: value.detail };
};

async function checkHistory(owner) {
  const scoped = owner.venue && owner.account;
  if (scoped) await readAccountFence(owner);
  const db = await database();
  const revision = await new Promise((resolve, reject) => {
    const req = db.transaction('journalMeta').objectStore('journalMeta').get(scoped ? 'accounts' : 'revision');
    req.onsuccess = () => resolve(scoped ? req.result?.[JSON.stringify([owner.venue,owner.account])] : req.result);
    req.onerror = () => reject(req.error);
  });
  if (!revision || revision !== owner.revision) throw failed('invalid_request');
}

// A port belongs to one verified extension document and one comparison. A
// navigation, tab close or local invalidation disconnects it, aborting fetch.
export function installExplanationWorker(api, fetcher = (...args) => fetch(...args), { publicMode = publicFundamentals } = {}) {
  const ports = new Map(), owners = new Map(), features = new Map();
  let pairing = false;
  let sessionVersion = 0;
  const cancelAll = () => {
    sessionVersion++;
    for (const [active, pending] of ports) { pending.abort(); active.disconnect(); }
    ports.clear();
    owners.clear();
  };
  api.storage?.onChanged?.addListener((changes,area) => {
    if (area !== 'local') return;
    for (const [port,feature] of features) {
      const change = changes[assistancePermission(feature)];
      if (change && change.newValue !== true) { ports.get(port)?.abort(); port.disconnect(); }
    }
  });
  api.permissions?.onRemoved?.addListener(({ origins }) => {
    const host = new URL(explanationOrigin);
    if (origins?.includes(host.protocol + '//' + host.hostname + '/*')) {
      cancelAll();
      void api.storage.session.remove(key);
    }
  });
  const session = async () => {
    const current = (await api.storage.session.get(key))[key];
    if (!validToken(current?.token) || current.origin !== explanationOrigin ||
        !Number.isSafeInteger(current.expiresAt) || current.expiresAt <= Date.now()) throw failed('unauthorized');
    return current;
  };

  async function request(route, signal, token, body, id) {
    const headers = {};
    if (body) headers['Content-Type'] = 'application/json';
    if (token) headers.Authorization = 'Bearer ' + token;
    if (id) headers['X-Request-Id'] = id;
    const res = await fetcher(endpoint + route, {
      method: route === 'quota' ? 'GET' : 'POST', headers,
      body: body && JSON.stringify(body),
      credentials: 'omit', redirect: 'error', cache: 'no-store', referrerPolicy: 'no-referrer',
      signal: AbortSignal.any([signal, AbortSignal.timeout(id ? 16500 : 9500)]),
    });
    if (res.status === 401) throw failed('unauthorized');
    const data = await res.json();
    if (!res.ok) throw failed(typeof data?.code === 'string' ? data.code : 'source_unavailable');
    return data;
  }

  api.runtime.onConnect?.addListener(port => {
    const assistance = port.name === 'perp-assistance-v1';
    if (!assistance && port.name !== 'perp-explanation-v2') return;
    const sender = port.sender;
    if (!Number.isInteger(sender?.tab?.id) || !isDashboard(sender, api.runtime)) {
      port.disconnect();
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    port.onDisconnect.addListener(() => {
      controller.abort();
      ports.delete(port);
      owners.delete(port);
      features.delete(port);
    });
    const send = msg => {
      if (signal.aborted) return;
      try { port.postMessage(msg); } catch { controller.abort(); ports.delete(port); }
    };
    let stage = 'start', input, challenge, paired, generation, version, dayEnd;
    async function requireFeature(feature) {
      const key = assistancePermission(feature);
      if ((await api.storage.local.get(key))[key] !== true) throw failed('feature_disabled');
      signal.throwIfAborted();
    }
    function requireCurrentPreview() {
      signal.throwIfAborted();
      const now = Date.now();
      if (version !== sessionVersion || paired.expiresAt <= now) throw failed('unauthorized');
      if (now >= dayEnd) throw failed('invalid_request');
    }
    async function sendPreview() {
      requireCurrentPreview();
      const { remaining } = await request('quota', signal, paired.token);
      requireCurrentPreview();
      stage = 'preview';
      send({ op: 'preview', challenge, generation, remaining: quota(remaining) });
    }
    async function handle(message) {
      const prior = stage;
      stage = 'busy';
      if (!assistance && prior === 'start' && message.op === 'pair') {
        if (pairing || typeof message.code !== 'string' || /^sk-/i.test(message.code) ||
            !/^[!-~]{16,128}$/.test(message.code)) throw failed('invalid_request');
        const version = ++sessionVersion;
        pairing = true;
        ports.set(port, controller);
        try {
          const data = await request('pair', signal, null, { code: message.code });
          if (!validToken(data.token) ||
              !Number.isSafeInteger(data.expiresAt) || data.expiresAt <= Date.now()) throw failed('unauthorized');
          const remaining = quota(data.remaining);
          signal.throwIfAborted();
          if (version !== sessionVersion) throw failed('unauthorized');
          await api.storage.session.set({ [key]: {
            token: data.token, expiresAt: data.expiresAt, origin: explanationOrigin,
          } });
          send({ op: 'paired', expiresAt: data.expiresAt, remaining });
        } finally {
          ports.delete(port);
          pairing = false;
        }
        return;
      }
      if (!assistance && prior === 'start' && message.op === 'unpair') {
        cancelAll();
        const current = (await api.storage.session.get(key))[key];
        await api.storage.session.remove(key);
        if (current?.origin === explanationOrigin) await request('unpair', signal, current.token);
        send({ op: 'unpaired' });
        return;
      }
      const compare = publicMode && !assistance && message.op === 'compare' &&
        (message.mode === undefined || message.mode === 'live');
      if (prior === 'start' && (compare || (message.op === (assistance ? 'preview' : 'prepare') && message.mode === 'live')) &&
          typeof message.generation === 'string' && /^[a-f0-9-]{36}$/.test(message.generation) &&
          (assistance ? assistanceSpec(message.input) : explanationSpec(message.input))) {
        if (!compare) dayEnd=(Math.floor(Date.now()/86400000)+1)*86400000;
        ports.set(port, controller);
        if (assistance) {
          if (message.input.scope !== 'public' && !(message.owner?.account && message.owner?.venue && message.owner?.revision))
            throw failed('invalid_request');
          features.set(port,message.input.task);
          await requireFeature(message.input.task);
        }
        if (message.input.scope !== 'public') owners.set(port, message.owner || null);
        // Build a fresh payload. No tab IDs, receipt, generation, consent or
        // extension storage fields go into the model request.
        const { task, locale, scope, basis, facts, limits } = message.input;
        input = assistance ? { version:3,task,locale,scope,facts:[...facts] } :
          { version: 2, task, locale, scope, basis, facts: [...facts], limits: [...limits] };
        generation = message.generation;
        if (compare) {
          stage = 'sent';
          if (scope !== 'public') {
            const owner = owners.get(port);
            if (!owner?.revision || (('venue' in owner || 'account' in owner) && !(owner.venue && owner.account)))
              throw failed('invalid_request');
            await checkHistory(owner);
          }
          signal.throwIfAborted();
          if (!isDashboard(sender, api.runtime)) throw failed('invalid_request');
          const data = await request('public/explanations', signal, null, input, crypto.randomUUID());
          if (!validExplanation(input, data?.explanation)) throw failed('invalid_explanation');
          send({ op:'result', generation, explanation:data.explanation });
          return;
        }
        version = sessionVersion;
        paired = await session();
        signal.throwIfAborted();
        challenge = crypto.randomUUID();
        // The assistance panel opens this port only after its own explicit review action.
        if (assistance) return sendPreview();
        stage = 'prepared';
        send({ op: 'prepared', generation, challenge });
        return;
      }
      if (prior === 'prepared' && message.op === 'allowance' && message.authorized === true &&
          message.generation === generation && message.challenge === challenge) {
        if (version !== sessionVersion || (await session()).token !== paired.token) throw failed('unauthorized');
        signal.throwIfAborted();
        stage = 'check-allowance';
        send({ op: 'verify-allowance', generation, challenge });
        return;
      }
      if (prior === 'check-allowance' && message.op === 'allowance-verified' && message.challenge === challenge &&
          message.generation === generation && version === sessionVersion && paired.expiresAt > Date.now() && !signal.aborted) {
        return sendPreview();
      }
      if (prior === 'preview' && message.op === 'confirm' && message.challenge === challenge &&
          message.generation === generation && (!assistance || message.feature === input.task) && message.public === (input.scope !== 'personal') &&
          message.personal === (input.scope !== 'public')) {
        if ((await session()).token !== paired.token) throw failed('unauthorized');
        signal.throwIfAborted();
        stage = 'verify';
        send({ op: 'verify', challenge, generation });
        return;
      }
      // The page verifies the mounted data version and both consent controls
      // again after async storage reads. Check the owning ledger before sending.
      if (prior === 'verify' && message.op === 'verified' && message.challenge === challenge &&
          message.generation === generation && version === sessionVersion && paired.expiresAt > Date.now() && !signal.aborted) {
        stage = 'sent';
        const owner = owners.get(port);
        if (owner) {
          await checkHistory(owner);
          signal.throwIfAborted();
        }
        if ((await session()).token!==paired.token) throw failed('unauthorized');
        if (assistance) await requireFeature(input.task);
        // IndexedDB and permission reads above can finish after expiry or midnight.
        // Keep this final boundary synchronous with dispatching the request.
        requireCurrentPreview();
        const data = await request(assistance ? 'assistance' : 'explanations', signal, paired.token, input, crypto.randomUUID());
        if (assistance) await requireFeature(input.task);
        if (!(assistance ? validAssistance(input,data.explanation) : validExplanation(input, data.explanation))) throw failed('invalid_explanation');
        send({ op: 'result', generation, explanation: data.explanation, remaining: quota(data.remaining) });
        return;
      }
      throw failed('invalid_request');
    }
    port.onMessage.addListener(message => {
      if (stage === 'sent' || stage === 'busy') return;
      handle(message).catch(error => {
        stage = 'sent';
        send({ op: 'error', code: error.name === 'TimeoutError' ? 'source_timeout' : error.code || 'offline' });
        // Revocation and a local server restart can invalidate the token well
        // before expiry. A delayed 401 must never erase a newer pairing.
        if (error.code === 'unauthorized' && paired && version === sessionVersion) {
          ports.delete(port);
          cancelAll();
          void api.storage.session.remove(key);
        }
      });
    });
  });
  return ({ venue, account }) => {
    for (const [port, owner] of owners) {
      if (owner?.venue && owner.account && (owner.venue !== venue || owner.account !== account)) continue;
      ports.get(port)?.abort();
      port.disconnect();
      owners.delete(port);
      features.delete(port);
    }
  };
}
