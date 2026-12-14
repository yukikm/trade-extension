import { evidenceWindow, selectEvidence, validPage, modelInput, canonicalHash, validOutput,
  evaluateEvidence } from './fundamentals.js';
import { verifiedMarket } from './fundamentals-market.js';
import { matchesPosition } from './fundamentals-position.js';
import { erasureKey } from './account-erasure.js';
import { database } from './storage.js';
import { newsPermission } from './candle-news.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { publicFundamentals } from './fundamentals-endpoint.js';
import { contextFromUrl } from './venue-context.js';
import { ready, currentLanguage } from './i18n.js';
import { isDashboard, isPanelSender } from './panel-sender.js';

const searchKey = 'perp-atlas/fundamentals-session';
const aiKey = 'perp-atlas/explanation-session';
const permission = newsPermission(explanationOrigin);
const token = value => typeof value === 'string' && /^[A-Za-z0-9_-]{43}$/.test(value);
const active = value => value?.origin === explanationOrigin && token(value.token) &&
  Number.isSafeInteger(value.expiresAt) && Date.now() < value.expiresAt;
const failed = (code, erase = false, revoke = false) => Object.assign(Error(), { code, erase: erase || revoke, revoke });
const stale = () => failed('expired', true);

// Public searches need a fresh capability only for this operation, including
// its preview and any panel handoff. It never leaves the worker except as a
// bearer sent to the packaged server. It is not an installation identifier.
function publicOperation() {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const token = btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').slice(0, 43);
  return { token, origin: explanationOrigin, expiresAt: Date.now() + 300_000 };
}

async function checkAccount(owner, target) {
  // Read the deletion marker, revision and position in the same transaction.
  // An erasure must not slip between a separate fence read and the journal.
  const marker = await erasureKey(owner);
  const db = await database();
  const tx = db.transaction(['journalMeta', 'journalDerived']);
  const store = tx.objectStore('journalMeta');
  const deleting = store.get(marker);
  const accounts = store.get('accounts'), history = store.get('revision');
  const derived = store.get('derivedRevision');
  const position = tx.objectStore('journalDerived').get(['scope', owner.scope, 'position', owner.positionId]);
  await new Promise((resolve, reject) => {
    tx.oncomplete = resolve;
    tx.onabort = reject;
  });
  if (deleting.result || derived.result !== history.result || !matchesPosition(target, position.result, {
    accountRevisions: accounts.result, revision: history.result,
  })) throw stale();
}

function validTarget(c, venue) {
  if (!c || !evidenceWindow(c) || !Number.isSafeInteger(c.minutes) || c.minutes < 1 || c.minutes > 1440 ||
      (c.minutes !== 1 && c.minutes % 5) || c.end - c.start !== c.minutes * 60_000 ||
      c.start % (c.end - c.start) || c.start < Date.UTC(2020, 0, 1) || c.time > Date.now()) return false;
  if (c.kind === 'position') {
    const o = c.owner;
    return !venue && c.mode === 'live' && c.minutes === 5 && c.time < c.end + 300_000 &&
      ['open','close'].includes(c.phase) && o?.phase === c.phase && o.venue === c.venue &&
      o.account && Object.hasOwn(o, 'subaccount') && o.positionId && o.revision && o.history &&
      (c.phase === 'open' || (Number.isSafeInteger(c.openedAt) && c.openedAt <= c.time));
  }
  if (c.time !== c.end || c.subMs || c.afterMs || c.owner) return false;
  if (c.kind === 'spot') return !venue && c.mode === 'live' && c.minutes === 5 && !c.bar && !c.reads &&
    c.end === Math.floor(Date.now() / 300_000) * 300_000;
  return venue ? c.venue === venue && ['overview','candle'].includes(c.kind) && c.token &&
    (c.kind !== 'overview' || c.minutes === 5) : c.kind === 'dashboard' && c.mode === 'live';
}

async function request(publicMode, route, signal, bearer, body, id) {
  const headers = {};
  if (body) headers['Content-Type'] = 'application/json';
  if (bearer) headers.Authorization = 'Bearer ' + bearer;
  if (id) headers['X-Request-Id'] = id;
  const path = publicMode ? 'public/fundamentals/' + route : route === 'quota' ? 'quota' : 'fundamentals/' + route;
  const res = await fetch(explanationOrigin + '/v2/' + path, {
    method: body ? 'POST' : 'GET', headers, body: body && JSON.stringify(body),
    credentials: 'omit', cache: 'no-store', redirect: 'error', referrerPolicy: 'no-referrer',
    signal: AbortSignal.any([signal, AbortSignal.timeout(id || route === 'search' ? 16_500 : 10_000)]),
  });
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const code = /^[a-z_]{1,48}$/.test(data?.code ?? '') ? data.code : 'source_unavailable';
    // The public capability covers all stages. Paired searches have a
    // separate AI license, so losing that license needn't erase the news.
    const aiOnly = (!publicMode && route === 'quota') || (route === 'analyze' &&
      (code === 'feature_disabled' || code === 'duplicate_request'));
    const revoke = code === 'fundamentals_disabled' || ((publicMode || route === 'search') && res.status === 401);
    throw failed(code, !aiOnly && [403,409].includes(res.status), revoke);
  }
  return data;
}

// Only the bucket and the opaque continuation cross this boundary. Never
// filter a page in isolation: a later page can retire an earlier headline.
async function loadSearch(query, read) {
  const seen = new Set(), versions = [], exclusions = [];
  let first, next = query;
  do {
    let page;
    try { page = await read(next); }
    catch (err) { throw first && !err.erase ? failed('partial') : err; }
    if (!validPage(query, page, Date.now(), first) || seen.has(page.cursor)) throw failed('partial');
    first ??= page;
    versions.push(...page.versions);
    exclusions.push(...page.exclusions);
    seen.add(page.cursor);
    next = page.cursor && { version: 1, snapshotId: first.snapshotId, cursor: page.cursor };
  } while (next);
  return { ...first, versions, exclusions, cursor: null };
}

export function installFundamentalsWorker(api, { market = verifiedMarket, account = checkAccount,
  publicMode = publicFundamentals, sendRequest = request.bind(null, publicMode) } = {}) {
  const views = new Set(), transfers = new Map();
  let changing = false;
  function cancelWhere(matches) {
    for (const view of views) if (matches(view)) view.close();
  }
  // A trading site can switch markets without replacing its document. An
  // open port and the old panel receipt alone do not prove it is still shown.
  api.tabs?.onUpdated?.addListener((id, change) => {
    if (change.url || change.status === 'loading') cancelWhere(view => view.panelTab === id);
  });
  api.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes['perp-atlas/language']) cancelWhere(() => true);
    if (!publicMode && area === 'session') {
      if (changes[searchKey]) cancelWhere(view => !!view.context);
      if (changes[aiKey]) cancelWhere(view => !!view.ai);
    }
  });
  api.permissions?.onRemoved?.addListener(({ origins }) => {
    if (origins?.includes(permission)) {
      cancelWhere(() => true);
      if (!publicMode) void api.storage.session.remove(searchKey);
    }
  });

  api.runtime.onConnect?.addListener(port => {
    if (port.name !== 'perp-fundamentals-v1') return;
    const sender = port.sender, tabId = sender?.tab?.id, documentId = sender?.documentId;
    if (sender?.id !== api.runtime.id || !Number.isInteger(tabId) || !documentId) return port.disconnect();
    const dashboard = isDashboard(sender, api.runtime);
    const handoff = isPanelSender(sender, api.runtime, 'fundamentals');
    const venue = sender.frameId === 0 ? contextFromUrl(sender.url)?.venue : null;
    if (!dashboard && !handoff && !venue) return port.disconnect();

    const control = new AbortController(), { signal } = control;
    const view = { close, panelTab: venue ? tabId : null };
    views.add(view);
    let stage = 'start', timer, transferred, preview;
    function close() {
      if (signal.aborted) return;
      control.abort();
      views.delete(view);
      clearTimeout(timer);
      if (transferred) transfers.delete(transferred);
      view.child?.close();
      port.disconnect();
    }
    port.onDisconnect.addListener(close);
    function reply(message, state = 'done') {
      signal.throwIfAborted();
      stage = state;
      port.postMessage(message);
    }
    async function session(key) {
      return (await api.storage.session.get(key))[key];
    }
    async function permitted() {
      if (!await api.permissions.contains({ origins: [permission] })) throw failed('permission', true);
      signal.throwIfAborted();
    }
    async function settings({ op, code }) {
      if (op === 'status') {
        const saved = await session(searchKey);
        return reply({ op, expiresAt: active(saved) ? saved.expiresAt : null });
      }
      if (changing) throw failed('busy');
      changing = true;
      try {
        await permitted();
        const old = await session(searchKey);
        if (op === 'pair') {
          if (typeof code !== 'string' || /^sk-/i.test(code) || !/^[A-Za-z0-9_-]{32,128}$/.test(code))
            throw failed('invalid_request');
          const { token, expiresAt } = await sendRequest(op, signal, null, { code });
          const saved = { token, expiresAt, origin: explanationOrigin };
          if (!active(saved)) throw failed('unauthorized');
          await permitted();
          await api.storage.session.set({ [searchKey]: saved });
          reply({ op: 'status', expiresAt });
        } else {
          await api.storage.session.remove(searchKey);
          if (active(old)) await sendRequest(op, signal, old.token, {});
          reply({ op: 'status', expiresAt: null });
        }
      } finally { changing = false; }
    }
    function current() {
      signal.throwIfAborted();
      if (view.locale !== currentLanguage() || !active(view.search) || Date.now() >= view.until) throw stale();
      if (view.ai && !active(view.ai)) throw failed('unauthorized');
    }
    async function check() {
      await permitted();
      if (!publicMode) {
        if ((await session(searchKey))?.token !== view.search.token) throw stale();
        if (view.ai && (await session(aiKey))?.token !== view.ai.token) throw failed('unauthorized');
      }
      // Recheck the source panel receipt even from a claimed handoff.
      // A refresh can keep the same symbol and interval but change the data.
      if (view.source && !await market(view.context, { ...view.source, signal })) throw stale();
      if (view.context.owner) {
        try { await account(view.context.owner, view.context); } catch { throw stale(); }
      }
      current();
    }
    function showArticles() {
      current();
      timer = setTimeout(close, view.until - Date.now());
      timer.unref?.();
      reply(view.articles, 'articles');
    }
    async function search({ context, locale }) {
      await ready;
      if (!validTarget(context, venue) || locale !== currentLanguage()) throw failed('invalid_request');
      view.context = context;
      view.locale = locale;
      view.search = publicMode ? publicOperation() : await session(searchKey);
      if (!active(view.search)) throw failed('settings');
      view.until = Math.min(view.search.expiresAt, ['overview','spot'].includes(context.kind) ? context.end + 300_000 : Infinity);
      await check();
      const evidence = await market(context, { tabId, documentId, signal });
      if (!evidence) throw stale();
      if (venue) view.source = { tabId, documentId };
      if (evidence?.market && (evidence.market.start !== context.start || evidence.market.end !== context.end)) throw stale();
      const response = await loadSearch(evidenceWindow(context).query, async body => {
        await check();
        return sendRequest('search', signal, view.search.token, body);
      });
      const selection = selectEvidence(context, response, evidence?.market);
      view.until = Math.min(view.until, response.expiresAt);
      view.snapshot = response.snapshotId;
      view.model = response.model;
      view.articles = { op: 'articles', context, selection, evidence, fetchedAt: response.fetchedAt, searchOnly: !view.model,
        searchMode: response.searchMode, expiresAt: view.until, ai: !!view.model && (publicMode || active(await session(aiKey))) };
      await check();
      showArticles();
    }
    async function claim(key) {
      const pending = transfers.get(key);
      // Only the originating panel's authenticated detail can consume this
      // receipt. The content script never receives the model input.
      if (!pending || pending.view.panelTab !== tabId || pending.until <= Date.now() || pending.signal.aborted) throw stale();
      signal.throwIfAborted();
      transfers.delete(key);
      const source = pending.view;
      source.child = view;
      view.submitted = pending.submitted;
      for (const name of ['locale','context','search','snapshot','model','articles','until','source']) view[name] = source[name];
      await check();
      showArticles();
    }
    async function prepare() {
      view.ai = publicMode ? view.search : await session(aiKey);
      if (!active(view.ai)) throw failed('unauthorized');
      const { selection, evidence, context } = view.articles;
      const input = modelInput(context.asset, view.locale, evidence.market, selection.articles, selection.coinGecko);
      const inputHash = await canonicalHash(input);
      await check();
      const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
      const { remaining } = await sendRequest('quota', signal, view.ai.token, publicMode ? {} : undefined);
      await check();
      if (Date.now() >= midnight) throw stale();
      if (!Number.isSafeInteger(remaining?.standard) || remaining.standard <= 0) throw failed('quota_exceeded');
      preview = { challenge: crypto.randomUUID(), input, inputHash, midnight };
      reply({ op: 'preview', challenge: preview.challenge, input, inputHash, model: view.model, remaining }, 'preview');
    }
    async function analyze() {
      const { selection, evidence } = view.articles;
      const body = { version: 1, locale: view.locale, asset: view.context.asset, snapshotId: view.snapshot,
        refs: selection.refs, market: evidence.market, inputHash: preview.inputHash };
      await check();
      if (Date.now() >= preview.midnight) throw stale();
      view.submitted?.();
      const response = await sendRequest('analyze', signal, view.ai.token, body, crypto.randomUUID());
      await check();
      const { analysis, remaining } = response ?? {};
      if (!validOutput(preview.input, analysis)) throw failed('invalid_output');
      reply({ op: 'result', output: analysis, evaluation: evaluateEvidence(preview.input, analysis), remaining });
    }
    async function handle(message) {
      const prior = stage, { op } = message;
      stage = 'busy';
      if (prior === 'start') {
        if (dashboard && !publicMode && ['pair','unpair','status'].includes(op)) return settings(message);
        if (handoff && op === 'claim') return claim(message.token);
        if (!handoff && op === 'search') return search(message);
      }
      if (prior === 'articles' && view.articles.ai && !view.articles.selection.reason) {
        if (venue && op === 'handoff') {
          // Returning from a preview leaves the original articles available.
          // Reopening always invalidates the previous receipt and challenge.
          if (transferred) transfers.delete(transferred);
          view.child?.close();
          await check();
          transferred = crypto.randomUUID();
          const url = api.runtime.getURL('fundamentals.html') + '#' + transferred;
          transfers.set(transferred, { view, signal, until: Date.now() + 60_000,
            submitted: () => reply({ op: 'submitted' }) });
          return reply({ op: 'opened', url }, 'articles');
        }
        if (!venue && op === 'preview') return prepare();
      }
      if (!venue && preview && message.challenge === preview.challenge) {
        if (prior === 'preview' && op === 'confirm') {
          await check();
          return reply({ op: 'verify', challenge: preview.challenge }, 'verify');
        }
        if (prior === 'verify' && op === 'verified') return analyze();
      }
      throw failed('invalid_request');
    }
    port.onMessage.addListener(message => {
      if (['busy','done'].includes(stage)) return;
      handle(message).catch(async err => {
        if (signal.aborted) return;
        const code = err.name === 'TimeoutError' ? 'source_timeout' : typeof err.code === 'string' ? err.code : 'offline';
        reply({ op: 'error', code, erase: !!err.erase });
        if (err.revoke) {
          // A rejected search credential invalidates all its snapshots,
          // including views already handed off to extension pages.
          const revoked = view.search?.token;
          const all = publicMode && code === 'fundamentals_disabled';
          cancelWhere(other => other === view || (other.context && (all || !revoked || other.search?.token === revoked)));
          if (!publicMode && (!revoked || (await session(searchKey))?.token === revoked))
            await api.storage.session.remove(searchKey);
        } else if (err.erase) {
          // The source panel retains the same articles after a handoff.
          cancelWhere(other => other === view || (view.snapshot && other.snapshot === view.snapshot));
        }
      });
    });
  });
  return ({ venue, account }) => cancelWhere(({ context }) => context?.owner?.venue === venue &&
    context.owner.account === account);
}
