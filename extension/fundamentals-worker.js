import { evidenceWindow, selectEvidence, validPage, modelInput, canonicalHash, validOutput,
  evaluateEvidence, validReview, reviewDisplay } from './fundamentals.js';
import { verifiedMarket } from './fundamentals-market.js';
import { matchesPosition } from './fundamentals-position.js';
import { erasureKey } from './account-erasure.js';
import { database } from './storage.js';
import { newsPermission } from './candle-news.js';
import { explanationOrigin } from './explanation-endpoint.js';
import { publicFundamentals } from './fundamentals-endpoint.js';
import { contextFromUrl } from './venue-context.js';
import { automaticReviews, reviewPreference } from './review-preference.js';
import { ready, currentLanguage } from './i18n.js';
import { isDashboard, isPanelSender } from './panel-sender.js';
import { collectTrendContext, validTrendPoints } from './trend-context.js';
import { validTrendInput, validTrendOutput } from './trend-review.js';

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
  if (c.review) {
    const kind = ['position','trade'].includes(c.kind) ? 'trade' :
      ['overview','spot'].includes(c.kind) ? 'market' : 'candle';
    if (!validReview(c.review) || c.review.kind !== kind ||
        (c.kind === 'position' && c.review.action !== c.phase)) return false;
  }
  // A screen row provides a timestamp, never market observations or a wallet.
  // The worker independently loads the last fully closed bar at that instant.
  if (c.kind === 'trade') return !!c.review && c.mode === 'live' && (!venue || c.venue === venue) &&
    c.minutes === 5 && c.time < c.end + 300_000 && !c.owner && !c.reads && !c.bar &&
    !c.phase && !c.afterMs && !c.subMs;
  if (c.kind === 'position') {
    const o = c.owner;
    return !venue && c.mode === 'live' && c.minutes === 5 && c.time < c.end + 300_000 &&
      ['open','close'].includes(c.phase) && o?.phase === c.phase && o.venue === c.venue &&
      o.account && Object.hasOwn(o, 'subaccount') && o.positionId && o.revision && o.history &&
      (c.phase === 'open' || (Number.isSafeInteger(c.openedAt) && c.openedAt <= c.time));
  }
  if ((c.time !== c.end && !(c.review && c.kind === 'overview' && c.time < c.end + 300_000)) ||
      c.subMs || c.afterMs || c.owner) return false;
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
    const aiOnly = (!publicMode && route === 'quota') || (['analyze','trends'].includes(route) &&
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
  // Never trigger a new generation in another tab just because a preference
  // changed. Only the checkbox that initiated an enable can request it.
  function notifyPreference(enabled, source) {
    for (const other of views) {
      if (!other.articles?.autoDefault || other.articles.automatic === enabled && other !== source) continue;
      other.articles.automatic = enabled;
      other.notify?.({ op:'auto-setting', automatic:enabled, userAction:other === source });
    }
  }
  let changing = false;
  function cancelWhere(matches) {
    for (const view of views) if (matches(view)) {
      // Navigation, account deletion and loss of access really do invalidate
      // the display. An idle MV3 service worker disconnect does not.
      if (view.articles?.autoDefault) view.notify?.({ op:'invalidate' });
      view.close();
    }
  }
  // A trading site can switch markets without replacing its document. An
  // open port and the old panel receipt alone do not prove it is still shown.
  api.tabs?.onUpdated?.addListener((id, change) => {
    if (change.url || change.status === 'loading') cancelWhere(view => view.panelTab === id);
  });
  api.storage?.onChanged?.addListener((changes, area) => {
    if (area === 'local' && changes['perp-atlas/language']) cancelWhere(() => true);
    if (area === 'local' && changes[reviewPreference]) {
      const { newValue } = changes[reviewPreference];
      notifyPreference(newValue === undefined || newValue === true);
    }
    if (!publicMode && area === 'session') {
      if (changes[searchKey]) cancelWhere(view => !!view.context || view.trends);
      if (changes[aiKey]) cancelWhere(view => !!view.ai || !!view.review);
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
    let stage = 'start', timer, transferred, preview, closed = false;
    function close() {
      if (closed) return;
      closed = true;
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
    async function autoEnabled() {
      return !!view.review && await automaticReviews(api);
    }
    async function setAutomatic(enabled) {
      if (handoff || !view.articles?.autoDefault || closed) return;
      try {
        await api.storage.local.set({ [reviewPreference]:enabled });
        notifyPreference(enabled, view);
      } catch {
        view.notify({ op:'auto-setting', automatic:view.articles.automatic, failed:true });
      }
    }
    // The original, visible source must still own its one-use verification.
    function cancelAutomatic() {
      preview = null;
      reply({op:'cancelled', automatic:view.articles.automatic}, 'articles');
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
    function retire() {
      if (closed || stage === 'reading') return;
      if (handoff || !view.articles?.autoDefault) return close();
      // Keep only the channel for preference changes and invalidations.
      // No payload, credential or challenge may be reused after this point.
      stage = 'reading';
      control.abort();
      clearTimeout(timer);
      if (transferred) transfers.delete(transferred);
      view.child?.close();
      view.articles = { autoDefault:true, automatic:view.articles.automatic };
      view.context = { owner:view.context.owner };
      view.source = view.snapshot = view.search = view.ai = preview = null;
      view.notify({ op:'reading' });
    }
    function showArticles() {
      current();
      timer = setTimeout(retire, view.until - Date.now());
      timer.unref?.();
      reply(view.articles, 'articles');
    }
    // A trend review is always manual. Nothing is looked up until the source
    // panel has confirmed that the selected history is still on screen.
    async function prepareTrends({ locale, stats, points, historyOnly }) {
      view.trends = true;
      await ready;
      const input = { version:1, locale, stats };
      if (locale !== currentLanguage() || !validTrendInput(input) || !validTrendPoints(points, stats))
        throw failed('invalid_request');
      view.locale = locale;
      await permitted();
      view.ai = publicMode ? publicOperation() : await session(aiKey);
      if (!active(view.ai)) throw failed('settings');
      view.search = publicMode ? null : await session(searchKey);
      view.until = Math.min(view.ai.expiresAt, (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000);
      // Wall-clock-only samples can establish counts but cannot date a
      // market query. Discard their points after the usual validation.
      preview = { challenge:crypto.randomUUID(), input, points:historyOnly === true ? null : points };
      reply({ op:'verify', challenge:preview.challenge }, 'verify-trends');
    }
    async function analyzeTrends() {
      async function checkTrends() {
        await permitted();
        if (!publicMode && (await session(aiKey))?.token !== view.ai.token) throw failed('unauthorized');
        signal.throwIfAborted();
        if (!active(view.ai) || currentLanguage() !== view.locale || Date.now() >= view.until) throw stale();
      }
      const { input, points } = preview;
      await checkTrends();
      if (!publicMode) {
        const { remaining } = await sendRequest('quota', signal, view.ai.token);
        if (!Number.isSafeInteger(remaining?.standard) || remaining.standard <= 0) throw failed('quota_exceeded');
      }
      if (points && (publicMode || active(view.search))) {
        const marketContext = await collectTrendContext(points, query => {
          // Each lookup owns its own snapshot and continuation chain. Only
          // the rounded market query ever leaves the extension here.
          const search = publicMode ? publicOperation() : view.search;
          return loadSearch(query, async body => {
            await checkTrends();
            if (!active(search) || (!publicMode && (await session(searchKey))?.token !== search.token)) throw stale();
            return sendRequest('search', signal, search.token, body);
          });
        }, signal);
        if (marketContext) input.marketContext = marketContext;
      }
      await checkTrends();
      if (!validTrendInput(input)) throw failed('invalid_request');
      const { analysis, remaining } = await sendRequest('trends', signal, view.ai.token, input, crypto.randomUUID());
      await checkTrends();
      if (!validTrendOutput(input, analysis)) throw failed('invalid_output');
      reply({ op:'result', output:analysis, remaining, marketContext:input.marketContext });
    }
    async function search({ context, locale }) {
      await ready;
      if (!validTarget(context, venue) || locale !== currentLanguage()) throw failed('invalid_request');
      view.context = context;
      view.locale = locale;
      view.search = publicMode ? publicOperation() : await session(searchKey);
      if (!active(view.search)) {
        // The public spot lookup is independent of the two local codes.
        // Do not ask the venue for an execution day just to show spot.
        if (context.review && ['position','trade','dashboard'].includes(context.kind)) {
          const owner = context.owner;
          if (owner) await account(owner, context);
          const data = await market(context, {tabId, documentId, signal, spotOnly:true}).catch(() => null);
          if (owner) await account(owner, context);
          if (data?.spot && data.market?.start === context.start && data.market.end === context.end) {
            const { open, high, low, close, volume } = data.spot;
            return reply({op:'error', code:'settings', fallback:{spot:{open, high, low, close, volume},
              spotSource:data.label, relativeVolume:data.market.volume}});
          }
        }
        throw failed('settings');
      }
      const latest = ['overview','spot'].includes(context.kind);
      view.until = Math.min(view.search.expiresAt, latest ? context.end + 300_000 : Infinity);
      await check();
      const evidence = await market(context, { tabId, documentId, signal });
      if (!evidence) throw stale();
      // A verified selection is identified by its original timestamp. A new
      // bar must not discard a review started while this one was current.
      if (context.review && latest) view.until = view.search.expiresAt;
      if (venue && context.kind !== 'trade') view.source = { tabId, documentId,
        ...(context.review && latest && { selected:true }) };
      if (evidence?.market && (evidence.market.start !== context.start || evidence.market.end !== context.end)) throw stale();
      const { query } = evidenceWindow(context);
      const read = async body => {
        await check();
        return sendRequest('search', signal, view.search.token, body);
      };
      let response;
      try {
        response = await loadSearch(context.review ? { ...query, reviewVersion:1 } : query, read);
      } catch (error) {
        // The previous hosted worker only accepts the shorter search. Never
        // retry network errors, permission failures or a model invocation.
        if (!context.review || error.code !== 'invalid_request') throw error;
        response = await loadSearch(query, read);
      }
      view.review = response.reviewVersion === 1 ? context.review : undefined;
      // Older servers can still produce the overview. Never retry an AI call
      // to negotiate output shape after a snapshot has been consumed.
      view.detail = !!view.review && response.reviewDetail === true;
      const metrics = evidence.market ?? (view.review ? {start:context.start, end:context.end} : null);
      const selection = selectEvidence({ ...context, review:view.review }, response, metrics);
      view.until = Math.min(view.until, response.expiresAt);
      view.snapshot = response.snapshotId;
      view.model = response.model;
      view.articles = { op: 'articles', context, selection, evidence:{ ...evidence, market:metrics },
        ...reviewDisplay(response, context, selection),
        review:!!view.review, autoDefault:!!view.review, automatic:await autoEnabled(), fetchedAt: response.fetchedAt, searchOnly: !view.model,
        searchMode: response.searchMode, expiresAt: view.until, ai: !!view.model && (publicMode || active(await session(aiKey))) };
      await check();
      view.notify = message => {
        if (closed) return;
        try { port.postMessage(message); } catch { close(); }
      };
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
      view.finish = pending.finish;
      for (const name of ['locale','context','search','snapshot','model','articles','until','source','review','detail']) view[name] = source[name];
      await check();
      showArticles();
    }
    async function prepare(automatic = false) {
      view.ai = publicMode ? view.search : await session(aiKey);
      if (!active(view.ai)) throw failed('unauthorized');
      const { selection, evidence, context } = view.articles;
      const input = modelInput(context.asset, view.locale, evidence.market, selection.articles, selection.coinGecko,
        view.review, selection.archive, selection.retrospective);
      const inputHash = await canonicalHash(input);
      await check();
      const midnight = (Math.floor(Date.now() / 86_400_000) + 1) * 86_400_000;
      const { remaining } = await sendRequest('quota', signal, view.ai.token, publicMode ? {} : undefined);
      await check();
      if (Date.now() >= midnight) throw stale();
      if (!Number.isSafeInteger(remaining?.standard) || remaining.standard <= 0) throw failed('quota_exceeded');
      if (automatic && !await autoEnabled()) return cancelAutomatic();
      preview = { challenge: crypto.randomUUID(), input, inputHash, midnight, automatic };
      if (automatic) return reply({ op:'verify', challenge:preview.challenge }, 'verify');
      reply({ op: 'preview', challenge: preview.challenge, input, inputHash, model: view.model, remaining }, 'preview');
    }
    async function analyze() {
      const { selection, evidence } = view.articles;
      const body = { version: 1, locale: view.locale, asset: view.context.asset, snapshotId: view.snapshot,
        refs: selection.refs, market: evidence.market, inputHash: preview.inputHash,
        ...(view.review && { review:view.review }), ...(view.detail && { detail:true }),
        ...(selection.archive && { archiveReview:true }),
        ...(selection.retrospective && { tradeReview:true }) };
      await check();
      if (preview.automatic && !await autoEnabled()) return cancelAutomatic();
      current();
      if (Date.now() >= preview.midnight) throw stale();
      view.sent = true;
      view.submitted?.();
      const response = await sendRequest('analyze', signal, view.ai.token, body, crypto.randomUUID());
      await check();
      const { analysis, remaining } = response ?? {};
      if (!validOutput(preview.input, analysis, view.detail)) throw failed('invalid_output');
      const result = { op: 'result', output: analysis, evaluation: evaluateEvidence(preview.input, analysis), remaining };
      if (view.context.review) {
        result.automatic = await autoEnabled();
        view.finish?.(result);
      }
      reply(result);
    }
    async function handle(message) {
      const prior = stage, { op } = message;
      stage = 'busy';
      if (prior === 'start') {
        if (!handoff && op === 'trends') return prepareTrends(message);
        if (dashboard && !publicMode && ['pair','unpair','status'].includes(op)) return settings(message);
        if (handoff && op === 'claim') return claim(message.token);
        if (!handoff && op === 'search') return search(message);
      }
      if (prior === 'verify-trends' && op === 'verified' && message.challenge === preview.challenge)
        return analyzeTrends();
      if (prior === 'articles' && view.articles.ai && !view.articles.selection.reason) {
        if (op === 'auto' && !handoff && view.review) {
          if (!view.articles.automatic || !await autoEnabled()) return cancelAutomatic();
          return prepare(true);
        }
        if (venue && op === 'handoff') {
          // Returning from a preview leaves the original articles available.
          // Reopening always invalidates the previous receipt and challenge.
          if (transferred) transfers.delete(transferred);
          view.child?.close();
          await check();
          transferred = crypto.randomUUID();
          const url = api.runtime.getURL('fundamentals.html') + '#' + transferred;
          transfers.set(transferred, { view, signal, until: Date.now() + 60_000,
            submitted: () => reply({ op: 'submitted' }), finish: result => reply(result) });
          return reply({ op: 'opened', url }, 'articles');
        }
        if (!venue && op === 'preview') return prepare();
      }
      if (prior === 'preview' && dashboard && op === 'cancel') {
        preview = null;
        return reply({op:'cancelled'}, 'articles');
      }
      if (prior === 'verify' && preview?.automatic && op === 'cancel-auto') return cancelAutomatic();
      if (preview && message.challenge === preview.challenge) {
        if (!venue && prior === 'preview' && op === 'confirm') {
          await check();
          return reply({ op: 'verify', challenge: preview.challenge }, 'verify');
        }
        if (prior === 'verify' && op === 'verified') return analyze();
      }
      throw failed('invalid_request');
    }
    port.onMessage.addListener(message => {
      if (message.op === 'disable-auto' || message.op === 'enable-auto') {
        void setAutomatic(message.op === 'enable-auto');
        return;
      }
      if (stage === 'reading') return;
      if (!handoff && view.articles?.autoDefault && Date.now() >= view.until) return retire();
      if (['busy','done'].includes(stage)) return;
      handle(message).catch(async err => {
        if (signal.aborted) return;
        const code = err.name === 'TimeoutError' ? 'source_timeout' : typeof err.code === 'string' ? err.code : 'offline';
        if (code === 'expired' && !handoff && view.articles?.autoDefault && Date.now() >= view.until) return retire();
        const failure = { op: 'error', code, erase: !!err.erase };
        if (view.context?.review && view.sent) view.finish?.(failure);
        reply(failure);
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
  // Trend inputs deliberately have no account identifiers. Cancel all active
  // trend requests on erasure instead of trying to match an anonymous set.
  return ({ venue, account }) => cancelWhere(({ context, trends }) => trends ||
    context?.owner?.venue === venue && context.owner.account === account);
}
