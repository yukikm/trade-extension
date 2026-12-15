import './history-market.js';
import { installPanelBridge, isDashboard } from './panel-sender.js';
import { createAutoHistory } from './auto-history-worker.js';
import { estimateBulkTime } from './bulk-time.js';
import { publicFundamentals as publicComparisons } from './fundamentals-endpoint.js';
import { installFundamentalsWorker } from './fundamentals-worker.js';
import { installPublicReads, publicMarketFetch, scopedMarketFetch } from './public-market-reads.js';
import { readCandleNews, newsPermission, newsSessionKey } from './candle-news.js';
import { explanationOrigin as newsOrigin } from './explanation-endpoint.js';
import { readAccountFence, accountWrite } from './account-erasure.js';
import { tr, ready, currentLanguage } from './i18n.js';
import { isOrderAsset } from './markets.js';
import { contextFromUrl, dashboardUrl, venueTabPatterns } from './venue-context.js';
import { chartBar, observedChartBar, pickChartBar } from './live-chart.js';
import { createLiveService } from './live-worker.js';
import { timedBulkReceipt } from './bulk-receipt.js';
import { competingJupiterPlan } from './jupiter-match.js';
import { jupiterOrderReceipt, jupiterRpcOrigin, jupiterSignature, jupiterSubmissionWindow, jupiterReceiptRevision } from './jupiter-receipt.js';
import { verifyResult, watchablePlan } from './submission-result.js';
import { replaceEntryReference, attachBulkReceipt, getPlan, replaceGmSubmission, replaceJupiterReceipt } from './storage.js';
import { gmPickerEligible, gmRpc, gmSignature, gmSubmission } from './gmtrade-submission.js';
import { openClickReview } from './click-review.js';
import { clickCandle } from './click-candle.js';
import { candleReplay, replayTerms } from './candle-replay.js';
import { formatVolumeRatio } from './spot-regime.js';
import { clickCandleActivity } from './click-history.js';
import { clickAnalysis, marketSymbol } from './click-service.js';
import { createMarketOverview } from './click-market-overview.js';

import { listPresets, savePreset } from './presets.js';
import { guardOrderLot } from './order-lots.js';
import { createGuardService, guardObservationMs } from './guard-evidence.js';
import { isGuardScope, retireGuardObservations, withGuardHistoryRead, withGuardObservation } from './guard-history-update.js';
import { createSnapshotService, consistentGuardPosition, snapshotMarketId } from './account-snapshot.js';
import { installBulkGuardIdentity } from './bulk-guard.js';
import { createGuardSettings } from './guard-settings.js';
import { writeIntervention } from './interventions.js';
import { installVenueGuardIdentity } from './venue-guard-identity.js';
import { installJupiterGuardIdentity } from './jupiter-guard-identity.js';

import { installExplanationWorker } from './explanation-worker.js';

installPanelBridge(chrome);
const invalidateFundamentals = installFundamentalsWorker(chrome);
const invalidateExplanations = installExplanationWorker(chrome);
installPublicReads(chrome.runtime);
const live = createLiveService();
const publicRequests = new Map();
const autoHistory = createAutoHistory();
chrome.storage?.onChanged?.addListener((changes, area) => {
  if (area === 'local' && changes['perp-atlas/auto-history']) autoHistory.invalidate();
});
chrome.permissions?.onRemoved?.addListener(() => autoHistory.invalidate());
const readTypes = new Set(['live-market','live-candle','live-candle-replay','live-click-market','live-click-exits']);

function cancelTabReads(tabId) {
  autoHistory.forget(tabId);
  cancelResult(tabId);
  const reads = publicRequests.get(tabId);
  if (reads) for (const entry of reads.values()) entry.controller.abort();
  publicRequests.delete(tabId);
}
chrome.tabs.onUpdated?.addListener((id, change) => {
  if (change.url || change.status === 'loading') cancelTabReads(id);
});
const marketOverview = createMarketOverview({
  permitted: () => chrome.permissions.contains({ origins: ['http://127.0.0.1/*'] }),
});
// Short-lived one-use authorizations. Worker suspension falls back to the
// regular manual order picker; never recover a receipt from a different tab.
const pendingResults = new Map();
const resultOrigins = {
  pacifica:'https://api.pacifica.fi/*', phoenix:'https://perp-api.phoenix.trade/*',
  gmtrade:gmRpc+'/*', jupiter:jupiterRpcOrigin,
};
function cancelResult(tabId,item=pendingResults.get(tabId)) {
  if (!item || pendingResults.get(tabId)!==item) return;
  pendingResults.delete(tabId);
  clearTimeout(item.timeout);
  item.controller.abort();
}
function resultDelay(ms,signal) {
  if (signal.aborted) return;
  return new Promise(resolve=>{
    function done() {
      clearTimeout(timer);
      signal.removeEventListener('abort',done);
      resolve();
    }
    const timer=setTimeout(done,ms);
    signal.addEventListener('abort',done,{once:true});
  });
}
const pendingBulk = new Map();
const pendingJupiter = new Map();
const pendingGmTrade = new Map();
const guard = createGuardService({
  session: chrome.storage?.session ?? null,
  withPhoenixWrite: (account, generation, write) => accountWrite({venue:'phoenix',account}, generation, write),
});
const snapshots = createSnapshotService();
const snapshotRequests = new Map();
const guardSettings = createGuardSettings();
const gmtradeIndexer = { origins: ['https://gmx-solana-sqd.squids.live/*'] };
chrome.tabs.onRemoved?.addListener((tabId) => {
  for (const key of pendingGmTrade.keys()) if (key.startsWith(tabId+':')) pendingGmTrade.delete(key);
  cancelTabReads(tabId);
  marketOverview.forget(tabId);
  snapshots.cancel(tabId);
  snapshotRequests.delete(tabId);
  void live.closeTab(tabId);
});
const requests = new Set(['live-auto-history', 'live-public-stop', 'read-venue', 'open-analysis', 'live-chart', 'live-chart-close', 'live-candle', 'live-candle-replay', 'live-candle-news', 'live-click-review', 'live-market', 'live-estimate', 'live-save', 'live-result', 'live-result-abort', 'live-entry-prepare', 'live-entry-save', 'live-bulk-receipt', 'live-jupiter-submission', 'live-gmtrade-submission', 'live-guard', 'live-account-snapshot', 'live-account-permission', 'live-account-stop', 'live-account-changed', 'live-intervention', 'live-guard-settings', 'live-guard-invalidate', 'live-rules', 'live-rule-save', 'live-analysis', 'live-daily-editor']);
const clickRequests = new Set(['live-click-market', 'live-click-commentary', 'live-click-history', 'live-click-exits']);

// A selected market can change without navigation. Re-read the control in
// the sender's isolated document before using a ticker absent from the URL.
// This scope never grants access to a native order, account or saved draft.
async function screenMarket(sender, url, context, symbol) {
  if (!isOrderAsset(symbol) || !Number.isInteger(sender.tab.id) || !sender.documentId ||
      !globalThis.PerpAtlasHistoryMarket.isTradingPage(url)) return null;
  const [probe] = await chrome.scripting.executeScript({
    target: { tabId:sender.tab.id, documentIds:[sender.documentId] }, world:'ISOLATED',
    func: (venue, path, fallback) => location.pathname === path &&
      globalThis.PerpAtlasHistoryMarket?.current(venue, location.href, fallback),
    args: [context.venue, url.pathname, context.symbol ?? null],
  });
  if (probe?.documentId !== sender.documentId || probe.result !== symbol) return null;
  const side = context.venue === 'jupiter' && /^\/perps\/(short|long)(?:\/|$)/.exec(url.pathname)?.[1];
  return { ...context, symbol, ...(side && { side }) };
}

function dashboardView(context, section, bar) {
  const url = new URL(dashboardUrl(chrome.runtime.getURL('/'), context));
  if (bar) url.searchParams.set('bar', JSON.stringify(bar));
  if (section === 'connections') url.searchParams.set('view', 'connections');
  if (section === 'plans' || section === 'journal') url.hash = section;
  return { opened:true, url:url.href };
}

const openings = new Map();
const orderViewPrefix = 'perp-atlas/order-view/';
async function discardExpiredOrderViews(storage) {
  const allKeys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
  const keys = allKeys.filter(key => key.startsWith(orderViewPrefix));
  if (!keys.length) return;
  const receipts = await storage.get(keys);
  const expired = keys.filter(key => !receipts[key] || receipts[key].until <= Date.now());
  if (expired.length) await storage.remove(expired);
}
async function showInTab(tab) {
  const target = { frameId: 0 };
  const message = { type: 'show-analysis-panel' };
  try {
    await chrome.tabs.sendMessage(tab.id, message, target);
  } catch {
    const current = await chrome.tabs.get(tab.id);
    if (!current.url || current.url !== tab.url || !contextFromUrl(current.url))
      throw new Error(tr('取引タブが移動しました。', 'The trading tab has navigated away.'));
    const manifest = chrome.runtime.getManifest();
    const files = manifest.content_scripts.find((s) => s.js.includes('content.js')).js;
    await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files });
    await chrome.tabs.sendMessage(tab.id, message, target);
  }
}

// Enabling the extension does not replay document_idle in existing tabs.
// Check the isolated world first, so restarting the worker never reopens a
// dismissed panel. Pin injection to the document we just checked.
async function attachTradingTabs() {
  const scripts = chrome.runtime.getManifest?.().content_scripts?.find(s => s.js.includes('content.js'));
  if (!scripts || !chrome.tabs.query || !chrome.scripting?.executeScript) return;
  const tabs = await chrome.tabs.query({ status: 'complete', url: scripts.matches });
  await Promise.allSettled(tabs.map(async tab => {
    if (tab.discarded || !globalThis.PerpAtlasHistoryMarket.isTradingPage(tab.url)) return;
    const [probe] = await chrome.scripting.executeScript({
      target: { tabId:tab.id, frameIds:[0] },
      func: () => !globalThis.PerpAtlasPanelInstalled,
    });
    if (probe?.result && probe.documentId)
      await chrome.scripting.executeScript({ target: { tabId:tab.id, documentIds:[probe.documentId] }, files:scripts.js });
  }));
}
void attachTradingTabs().catch(() => { /* Normal document_idle injection is still available. */ });

chrome.action.onClicked.addListener(async (tab) => {
  const context = contextFromUrl(tab.url);
  if (context && Number.isInteger(tab.id)) {
    if (openings.has(tab.id)) return openings.get(tab.id);
    // Existing DEX tabs predate installation. Install just the extension's
    // declared scripts into the tab identified by the explicit toolbar click.
    const opening = showInTab(tab)
      .then(() => chrome.action.setTitle?.({tabId:tab.id, title:''}).catch(() => {}))
      .catch(() => chrome.action.setTitle?.({tabId:tab.id, title:tr(
        'パネルを開けません。取引画面を再読み込みしてください。', 'Cannot open panel. Reload the trading page.'
      )}).catch(() => {}))
      .finally(() => openings.delete(tab.id));
    openings.set(tab.id, opening);
    return opening;
  }
  if (!context) return chrome.tabs.create({ url: dashboardUrl(chrome.runtime.getURL('/'), null) });
});

function contentUrl(message, sender) {
  const origin = new URL(sender.url);
  // Current top-frame scripts are isolated; Chrome can retain the initial URL
  // in sender metadata after pushState. Only accept a path on the same origin.
  if (typeof message.path === 'string' && /^\/(?!\/)/.test(message.path)) origin.pathname = message.path;
  return origin;
}

// Only explicitly enabled guards open a port. The sending tab never has to
// read an account, order, or quantity to retire old observations in its venue.
const guardPorts = new Map();
chrome.runtime.onConnect?.addListener(port => {
  if (port.name !== 'perp-atlas-guard') return;
  const sender = port.sender;
  const venue = contextFromUrl(sender?.url)?.venue;
  if (!venue || sender.id !== chrome.runtime.id || sender.frameId !== 0 || !Number.isInteger(sender.tab?.id)) {
    port.disconnect();
    return;
  }
  guardPorts.set(port, {venue, tabId:sender.tab.id});
  port.onDisconnect.addListener(() => guardPorts.delete(port));
});

function notifyGuardAction(venue, fromTab) {
  for (const [port, scope] of guardPorts) {
    if (scope.venue !== venue || scope.tabId === fromTab) continue;
    try { port.postMessage({type:'guard-peer-action'}); }
    catch { guardPorts.delete(port); }
  }
}

async function notifyGuardTabs(venue, scope, exceptTab, signal) {
  const {account, pdaIndex = 0, subaccount = 0, positionsChanged = false} = scope;
  const tabs = await chrome.tabs.query({url:venueTabPatterns(venue)});
  signal?.throwIfAborted();
  const clock = venue === 'phoenix' && scope.pdaCoordinate;
  const notice = {type:clock && !positionsChanged ? 'phoenix-position-version' : 'guard-invalidated',
    venue,account,pdaIndex,subaccount,positionsChanged,
    ...(clock && {pdaCoordinate:clock,symbol:scope.symbol,witness:scope.positionVersion?.witness,
      pdaConflicted:scope.pdaConflicted === true, conflicted:scope.positionVersion?.conflicted === true})};
  await Promise.allSettled(tabs.filter(tab => tab.id !== exceptTab).map(tab =>
    chrome.tabs.sendMessage(tab.id, notice, {frameId:0})));
}

async function eraseNotice(scope) {
  invalidateFundamentals(scope);
  autoHistory.invalidate(scope.venue, scope.account);
  for (const [id,item] of pendingResults)
    if (item.venue===scope.venue && item.account===scope.account) cancelResult(id,item);
  retireGuardObservations(scope.venue, scope.account);
  await guard.invalidateAccount(scope.venue, scope.account);
  invalidateExplanations(scope);
  for (const [id, p] of pendingBulk) if (scope.venue === 'bulk' && p.account === scope.account) pendingBulk.delete(id);
  for (const [id, pending] of snapshotRequests)
    if (pending.venue === scope.venue && pending.account === scope.account) snapshotRequests.delete(id);
  await live.forgetConfirmations(scope.venue,scope.account);
  snapshots.invalidate(scope.venue,scope.account);
  // After a confirmed journal commit, a frozen tab cannot extend a previously
  // issued stop beyond its existing lease. A missing response is not an ACK.
  let expire;
  const expired = new Promise(resolve => { expire = setTimeout(resolve, guardObservationMs); });
  try {
    const tabs = await chrome.tabs.query({});
    const replies = Promise.all(tabs.filter(tab => contextFromUrl(tab.url)?.venue === scope.venue).map(async tab => {
      try {
        const result = await chrome.tabs.sendMessage(tab.id,{type:'account-erased',...scope},{frameId:0});
        return result?.invalidated === true;
      } catch { return false; }
    }));
    await Promise.race([expired, replies.then(acks => acks.every(Boolean) || expired)]);
  } finally { clearTimeout(expire); }
  return { ok: true };
}

async function verifySnapshot(sender, url, context, account, channel, operation, until = Date.now() + 5000) {
  const target = { tabId: sender.tab.id, documentIds: [sender.documentId] };
  const args = [account, channel, url.pathname, until];
  const { venue, symbol } = context;
  if (venue === 'pacifica' || venue === 'jupiter') {
    const [ticket] = await chrome.scripting.executeScript({ target, world: 'ISOLATED',
      func: (venue, symbol, path, account) => location.pathname === path &&
        globalThis.PerpAtlasAccountSnapshot?.ticketMarketMatches(venue, symbol) === true &&
        (venue !== 'pacifica' || globalThis.PerpAtlasGuard?.pacificaAccount() === account),
      args: [venue, symbol, url.pathname, account],
    });
    if (ticket?.documentId !== sender.documentId || ticket.result !== true) return false;
    if (venue === 'pacifica') return true;
  }
  let func;
  if (venue === 'bulk') {
    func = installBulkGuardIdentity;
    args.push(null, symbol, operation);
  } else if (venue === 'jupiter') {
    func = installJupiterGuardIdentity;
    args.push(symbol, operation);
  } else {
    func = installVenueGuardIdentity;
    args.push(venue, 0, 0, symbol, operation);
  }
  const [result] = await chrome.scripting.executeScript({ target, world: 'MAIN', func, args });
  return result?.documentId === sender.documentId && result.result === true;
}

function orderScope(tabId, documentId, venue, pathname) {
  return tabId + ':' + JSON.stringify([documentId ?? null, venue, pathname]);
}

// Keep the account supplying cost basis and the account supplying daily P&L
// current through the eventual write. Acquire distinct wallet locks in order.
function withOrderAccounts(venue, position, daily, action) {
  const scopes = [position, daily].filter(scope => scope?.account)
    .sort((a, b) => a.account < b.account ? -1 : a.account > b.account ? 1 : 0);
  if (scopes.length === 2 && scopes[0].account === scopes[1].account) {
    if ((scopes[0].generation ?? null) !== (scopes[1].generation ?? null))
      throw Error(tr('口座の明細が変わりました。再試算してください。','The account observation changed. Refresh the estimate.'));
    scopes.pop();
  }
  return scopes.reduceRight((next, {account, generation}) => () => accountWrite({venue, account}, generation, next), action)();
}

async function handle(message, sender, snapshotRequest, clickedDraft, signal) {
  const fetcher = scopedMarketFetch(publicMarketFetch, signal);
  await ready;
  let url = contentUrl(message, sender);
  // Confirm live-data and persistence requests against the current tab when
  // Chrome discloses its URL. A tab switched during the request cannot save an
  // estimate from another origin, another market or a previous document.
  // A native order can navigate immediately. Its old document still has to
  // invalidate observations for the account on which the action occurred.
  if ((message.type.startsWith('live-') || message.type === 'open-analysis') && message.type !== 'live-guard-invalidate' &&
      Number.isInteger(sender.tab.id) && chrome.tabs.get) {
    const tab = await chrome.tabs.get(sender.tab.id);
    if (tab.url) {
      const current = new URL(tab.url);
      if (current.origin !== url.origin || current.pathname !== url.pathname)
        throw new Error(tr('市場が切り替わりました。取引画面で再試算してください。', 'The market changed. Recalculate on the trading page.'));
      url = current;
    }
  }
  signal?.throwIfAborted();
  const context = contextFromUrl(url);
  if (message.type === 'read-venue') {
    const from = message.fromPath && contentUrl({ path: message.fromPath }, sender);
    const previous = from && contextFromUrl(from);
    return {
      available: Boolean(context), context, ...(publicComparisons && {publicComparisons:true}),
      accountSupported: !!context && !!snapshotMarketId(context.venue, context.symbol),
      marketSymbol: context && marketSymbol(context, url),
      previousMarket: previous && marketSymbol(previous, from),
    };
  }
  if (!context) throw new Error(tr('この画面は取引所の分析対象外です。', 'This page is not supported for exchange analysis.'));
  const fromScreen = Object.hasOwn(message, 'screenSymbol');
  let inspection = context;
  if (fromScreen) {
    inspection = await screenMarket(sender, url, context, message.screenSymbol);
    if (!inspection) return { ok:false };
    signal?.throwIfAborted();
  }
  if (message.type === 'live-click-review' && Number.isInteger(sender.tab.id))
    return openClickReview(context.venue, message);
  if (['live-click-market', 'live-click-commentary'].includes(message.type) && Number.isInteger(sender.tab.id)) {
    if (message.symbol !== inspection.symbol || !isOrderAsset(message.symbol)) return { ok: false };
    const { venue } = context;
    if (message.type === 'live-click-commentary')
      return marketOverview.comment(sender.tab.id, sender.documentId, venue, message.symbol, message.token);
    return marketOverview.read(sender.tab.id, sender.documentId, venue, message.symbol, signal, message.brief === true);
  }
  if (clickRequests.has(message.type) && Number.isInteger(sender.tab.id))
    return clickAnalysis(context, url, message, venue => live.marketBars(venue, signal), fetcher);
  if (message.type === 'open-analysis') {
    const bar = message.bar && chartBar(inspection.venue, message.bar, Date.now(), inspection.symbol);
    if (message.bar && (!bar || !isOrderAsset(inspection.symbol))) throw Error(tr('選択足の市場または時刻を確認できません。', 'Cannot verify the selected candle’s market or time.'));
    // A review or list of saved plans can have no selected market at all.
    if (!bar && ['journal','plans'].includes(message.section) && globalThis.PerpAtlasHistoryMarket.isTradingPage(url)) {
      const symbol = Object.hasOwn(message, 'historySymbol')
        ? globalThis.PerpAtlasHistoryMarket.normalize(message.historySymbol)
        : globalThis.PerpAtlasHistoryMarket.fromUrl(url);
      inspection = { ...context, symbol };
    }
    return dashboardView(inspection, message.section, bar);
  }
  if (message.type === 'live-auto-history') {
    const history = globalThis.PerpAtlasHistoryMarket;
    if (!Number.isInteger(sender.tab.id) || !history.isTradingPage(url)) return { ok: false };
    // The page may have changed its selector before replacing the route.
    // An address lookup requires agreement. Otherwise use local rows only.
    const route = history.fromUrl(url);
    const symbol = route && route === message.historySymbol ? route : null;
    if (Object.hasOwn(message, 'bulkFill')) {
      if (!symbol || context.venue !== 'bulk') return null;
      const verified = await autoHistory.resolveBulkTime(sender, url, { venue:context.venue, symbol }, message.bulkFill);
      return verified ?? estimateBulkTime(message.bulkFill);
    }
    return autoHistory.read(sender, url, { venue:context.venue, symbol }, message.token);
  }
  if (!Number.isInteger(sender.tab.id) || !isOrderAsset(inspection.symbol) ||
      (!fromScreen && globalThis.PerpAtlasHistoryMarket.nativeSymbol(url) !== context.symbol))
    throw new Error(tr('この機能に対応する市場を取引所URLから確認できません。', 'Cannot confirm a supported market for this feature from the exchange URL.'));
  if (['live-entry-save', 'live-guard', 'live-account-snapshot', 'live-jupiter-submission', 'live-gmtrade-submission'].includes(message.type) &&
      !snapshotMarketId(context.venue, context.symbol))
    throw Error(tr('市場の識別子を照合できないため口座連携を保留しています。','Account linking is on hold because the market ID is unverified.'));
  if (message.type === 'live-daily-editor') {
    if (typeof message.token !== 'string' || !/^[a-f0-9-]{36}$/.test(message.token))
      throw Error(tr('入力元の注文パネルを確認できません。', 'Cannot verify the originating order panel.'));
    // Only routing information goes in the URL. The editor talks directly to
    // this panel over the extension channel, even if the worker goes to sleep.
    const editor = new URL(chrome.runtime.getURL('daily-editor.html'));
    editor.hash = sender.tab.id + '/' + message.token;
    return { opened:true, url:editor.href };
  }
  if (message.type === 'live-candle-news') {
    const bar = chartBar(inspection.venue, message.bar, Date.now(), inspection.symbol);
    if (!bar) return { status: 'unavailable' };
    return readCandleNews(inspection.symbol, bar);
  }
  if (message.type === 'live-candle') {
    const { venue, symbol } = inspection;
    const candle = await clickCandle(venue, message.bar, { tabId: sender.tab.id, documentId: sender.documentId, readCache: live.cachedBars, symbol, fetcher });
    // Read the journal only after verifying the public interval, so a deleted
    // import cannot linger across the network wait. No private fields leave it.
    const activity = await clickCandleActivity(venue, message.bar.start, candle.end, symbol);
    return { ok: true, candle: { ...candle, volumeRatioLabel: formatVolumeRatio(candle.volumeRatio) }, activity };
  }
  if (message.type === 'live-chart' || message.type === 'live-chart-close') {
    const { venue, symbol } = inspection;
    const closing = message.type === 'live-chart-close';
    const expected = closing && observedChartBar(venue, message.bar, Date.now(), symbol);
    if (typeof message.token !== 'string' || !/^[a-f0-9-]{36}$/.test(message.token) ||
        (closing && (!expected?.provisional || Date.now() < expected.start + expected.minutes * 60_000)))
      throw Error(tr('選択した足を確認できません。', 'Cannot verify the selected candle.'));
    const target = sender.documentId ? { tabId: sender.tab.id, documentIds: [sender.documentId] }
      : { tabId: sender.tab.id, frameIds: [0] };
    const [{ result } = {}] = await chrome.scripting.executeScript({
      target, world: 'MAIN', func: pickChartBar, args: [url.pathname, currentLanguage(), message.token, expected || null],
    });
    const bar = closing ? chartBar(venue, result?.bar, Date.now(), symbol)
      : observedChartBar(venue, result?.bar, Date.now(), symbol);
    if (!bar) throw Error(result?.error || tr('選択した足の市場・時間足・四本値を特定できません。', 'Cannot identify the market, timeframe or OHLC prices of the selected candle.'));
    return { bar: bar.provisional ? { ...bar, token: message.token } : bar };
  }
  const scope = orderScope(sender.tab.id, sender.documentId, context.venue, url.pathname);
  const observed = account => snapshots.current(sender.tab.id,sender.documentId,context.venue,context.symbol,account);
  if (message.type === 'live-candle-replay') {
    const readDraft = message.id === undefined ? undefined : () => live.pendingDraft(scope, message.id, observed);
    return candleReplay(inspection, message.bar, { fetcher, readDraft, signal });
  }
  if (message.type === 'live-account-snapshot') {
    if (snapshotRequests.get(sender.tab.id) !== snapshotRequest) return { ok: false, error: 'account_changed' };
    const owner = {venue:context.venue,account:message.account};
    const accountGeneration = await readAccountFence(owner);
    if ((Object.hasOwn(message,'accountGeneration') && message.accountGeneration !== accountGeneration) ||
        snapshotRequests.get(sender.tab.id) !== snapshotRequest) return {ok:false,error:'account_changed'};
    const channel = crypto.randomUUID();
    const snapshot = await snapshots.read({ tabId: sender.tab.id, documentId: sender.documentId,
      venue: context.venue, symbol: context.symbol, account: message.account, subaccount: message.subaccount,
      pdaIndex: message.pdaIndex }, (mode, until) => verifySnapshot(sender, url, context, message.account, channel, mode, until));
    if (snapshotRequests.get(sender.tab.id) !== snapshotRequest || await readAccountFence(owner) !== accountGeneration)
      return {ok:false,error:'account_changed'};
    return { ok: true, snapshot, identityChannel: channel, accountGeneration };
  }
  if (message.type === 'live-guard-invalidate') {
    snapshots.invalidate(context.venue, message.account);
    retireGuardObservations(context.venue, message.account, message.pdaIndex ?? 0, message.subaccount ?? 0);
    guard.invalidate(context.venue, message);
    await notifyGuardTabs(context.venue, message, sender.tab.id);
    return {ok:true};
  }
  const ownerScope = { venue: context.venue, account: message.account };
  if (message.type === 'live-intervention') {
    if (!['start', 'pause', 'answer'].includes(message.operation))
      throw Error(tr('対象の休止操作を確認できません。', 'Cannot verify this safeguard action.'));
    return { ok: true, ...await accountWrite(ownerScope, message.accountGeneration, () => writeIntervention(context.venue, {...message, symbol:context.symbol})) };
  }
  if (message.type === 'live-guard-settings') {
    const {venue} = context;
    if (message.operation === 'list') {
      const records = await guardSettings.list(venue);
      const available = await Promise.all(records.map(async record => {
        try { await readAccountFence({venue,account:record.config.account}); return record; }
        catch { return null; }
      }));
      return {ok:true,records:available.filter(Boolean)};
    }
    if (message.operation === 'read') return {ok:true, accountGeneration:await readAccountFence(ownerScope), record:await guardSettings.read(venue, message)};
    const record = await accountWrite(ownerScope, message.accountGeneration, () => guardSettings.write(venue, message));
    retireGuardObservations(venue, message.account, message.pdaIndex ?? 0, message.subaccount ?? 0);
    guard.invalidate(venue, message);
    await notifyGuardTabs(venue, message);
    return {ok:true, record};
  }
  if (message.type === 'live-guard') {
    const assertGeneration = async () => {
      const generation = await readAccountFence(ownerScope);
      signal?.throwIfAborted();
      if ((message.accountGeneration ?? null) !== generation) throw Error(tr('口座をもう一度有効にしてください。','Enable the account again.'));
    };
    await assertGeneration();
    if (context.venue === 'gmtrade' && !(await chrome.permissions.contains(gmtradeIndexer)))
      throw Error(tr('GMTradeの履歴照会を許可してください。', 'Allow access to GMTrade history first.'));
    // A one-tab ledger read has no rule revision or order hook.
    if (message.dailyOnly === true) {
      const result = await guard(context.venue, {...message, symbol:context.symbol}, signal);
      await assertGeneration();
      return { ...result, ruleRevision: null };
    }
    const initial = await guardSettings.current(context.venue, message);
    signal?.throwIfAborted();
    if (!initial.matches) return {ok:false, settingsChanged:true, record:initial.record};
    // An unavailable sizing rule must not delay safeguards for same-side entries.
    let observedLot = null;
    if (context.venue === 'bulk') {
      void guardOrderLot({ venue:'bulk', symbol:context.symbol, marketId:context.symbol + '-USD' })
        .then(lot => { observedLot = lot; }, () => {});
    }
    const evidence = await guard(context.venue, {...message, symbol:context.symbol,
      ruleVersion:initial.record?.version ?? null, ruleRevision:initial.record?.revision ?? null}, signal);
    signal?.throwIfAborted();
    // The poller may have changed settings or switched to tracking while the
    // snapshot was in flight. Invalidate every matching tab before checking revisions.
    if (evidence.positionsChanged || evidence.pdaAdvanced) await notifyGuardTabs(context.venue, evidence, undefined, signal);
    const latest = await guardSettings.current(context.venue, message);
    signal?.throwIfAborted();
    if (!latest.matches) return {ok:false, settingsChanged:true, record:latest.record};
    const accountSnapshot = snapshots.current(sender.tab.id, sender.documentId, context.venue, context.symbol, message.account);
    if (accountSnapshot && evidence.mode === 'net' &&
        !consistentGuardPosition(accountSnapshot, evidence.position)) evidence.position = null;
    evidence.ruleRevision = latest.record?.revision ?? null;
    if (observedLot && observedLot.validUntil > Date.now()) evidence.orderLot = observedLot;
    const identityUntil = message.observeAdvice === true ? Math.max(evidence.validUntil, evidence.observationValidUntil || 0) : evidence.validUntil;
    if (sender.documentId && ['jupiter', 'bulk', 'phoenix', 'gmtrade'].includes(context.venue) && identityUntil > Date.now()) {
      const channel = crypto.randomUUID();
      try {
        const bulk = context.venue === 'bulk';
        const extended = ['phoenix', 'gmtrade'].includes(context.venue);
        const args = [evidence.account, channel, url.pathname, identityUntil];
        if (bulk) args.push(evidence.position);
        if (extended) args.push(context.venue, evidence.pdaIndex, evidence.subaccount);
        args.push(context.symbol);
        if (bulk) args.push(null, evidence.orderLot?.validUntil ?? null);
        const [{ result } = {}] = await chrome.scripting.executeScript({
          target: { tabId: sender.tab.id, documentIds: [sender.documentId] },
          world: 'MAIN',
          func: extended ? installVenueGuardIdentity : bulk ? installBulkGuardIdentity : installJupiterGuardIdentity,
          args,
        });
        if (result === true && !signal?.aborted) evidence.identityChannel = channel;
      } catch { /* A moved or closed document cannot verify the active account. */ }
    }
    await assertGeneration();
    // Recheck after the asynchronous account identity handshake and settings lookup.
    if (!guard.deliveryIsCurrent(evidence)) {
      evidence.validUntil = 0;
      evidence.observationValidUntil = 0;
      evidence.freshness = {...evidence.freshness, validUntil:0, reason:'invalidated'};
      if (evidence.daily) evidence.daily = {...evidence.daily, validUntil:0};
    }
    if (!guard.positionIsCurrent(evidence)) evidence.position = null;
    return evidence;
  }
  if (message.type === 'live-rules') return {ok:true, records:await listPresets(context.venue,'live')};
  if (message.type === 'live-rule-save' || message.type === 'live-analysis') {
    const draft = await live.pendingDraft(scope, message.id, observed);
    if (message.type === 'live-rule-save') {
      if (typeof message.name !== 'string') throw Error(tr('ルール名を指定してください。', 'Enter a rule name.'));
      const record = await savePreset({venue:context.venue,mode:'live',name:message.name,draft});
      return {ok:true,id:record.id};
    }
    const url = new URL(dashboardUrl(chrome.runtime.getURL('/'),context));
    // Jupiter's route can describe the opposite side of a typed scenario.
    // Carry the simulated side only in the scoped order receipt.
    if (draft.manualSize) url.searchParams.delete('side');
    if (message.bar) {
      const bar = chartBar(context.venue, message.bar, Date.now(), context.symbol);
      if (!bar) throw Error(tr('選択足の市場または時刻を確認できません。', 'Cannot verify the selected candle’s market or time.'));
      url.searchParams.set('bar', JSON.stringify(bar));
    }
    const token = crypto.randomUUID();
    const key = orderViewPrefix + token;
    await discardExpiredOrderViews(chrome.storage.session);
    const values = replayTerms(draft);
    if (message.section === 'brackets') {
      // Pass only the frozen public candles and the simulated terms that
      // produced this estimate. The detail page never needs an account.
      const { market, asOf, state } = draft.reproduction ?? {};
      const until = Math.min(draft.validUntil, Date.now() + 60_000);
      if (state !== 'recorded' || !market || !Number.isFinite(until) || until <= Date.now() || !(draft.results?.signals >= 10))
        throw Error(tr('試算を更新してから比較してください。', 'Refresh the simulation to compare strategies.'));
      await chrome.storage.session.set({ [key]: {
        venue:context.venue, symbol:context.symbol, values, explain:true, until,
        brackets:{ market, asOf }, evaluated:draft.evaluated, mean:draft.mean,
        comparisonMean:draft.comparisonMean, reference:draft.reference ?? null,
        compareNow:publicComparisons && message.compareNow === true,
      } });
      url.searchParams.set('order',token);
      url.hash = 'brackets';
      return { opened:true, url:url.href };
    }
    const similar = message.section === 'similar';
    const matches = message.section === 'matches';
    // These jumps share the single-use, short-lived order view. Only the
    // dashboard can read records or request explanation consent.
    const explain = message.section === 'explain' || matches;
    const expires = draft.validUntil ?? draft.quote.validUntil;
    await chrome.storage.session.set({[key]:{venue:context.venue,symbol:context.symbol,values,similar,
      ...(draft.manualSize && {manualSize:true}),
      inputValue:draft.inputValue,inputUnit:draft.inputUnit,preset:draft.preset ?? null,...(explain ? {
        explain, until: Math.min(expires, Date.now() + 60_000),
        ...(matches ? {openMatches:true, focusHistory:true, historyRevision:draft.similarSnapshot?.ledgerRevision ?? null}
          : message.focusHistory === true && draft.similarSnapshot?.stats.count > 0 &&
            {focusHistory:true, historyRevision:draft.similarSnapshot.ledgerRevision}),
        ...(!matches && message.preview === true && {
          preview:true, historyRevision:draft.similarSnapshot?.ledgerRevision ?? null,
          ...(publicComparisons && message.compareNow === true && { compareNow:true }),
        }),
        reference: draft.reference ?? null, evaluated: draft.evaluated,
        mean: draft.mean, comparisonMean: draft.comparisonMean,
      } : {until:expires})}});
    url.searchParams.set('order',token);
    if (similar) url.hash = 'journal';
    return {opened:true, url:url.href};
  }
  if (message.type === 'live-market') return live.refresh(context.venue, scope, context.symbol, signal);
  if (message.type === 'live-estimate') {
    const draft = message.draft, observation = draft.orderDraft?.observation;
    return withOrderAccounts(context.venue, observation, {account:draft.dailyAccount, generation:draft.dailyGeneration},
      () => live.estimate(context.venue, scope, draft, context.symbol, observed));
  }
  if (message.type === 'live-entry-save') {
    const action = message.action;
    // Register candidates before the first await. Another tab may submit while
    // either plan's durable write or the matching RPC is still pending.
    let selection;
    if(context.venue==='jupiter' && sender.documentId && typeof action?.eventId==='string') {
      const now=Date.now(), id='native-'+action.eventId;
      for(const [key,item] of pendingJupiter) if(item.until<=now) pendingJupiter.delete(key);
      selection={id,scope,account:action.account,until:action.clickedAt+jupiterSubmissionWindow,
        plan:{id,venue:'jupiter',mode:'live',dataMode:'live-order',account:action.account,symbol:context.symbol,side:action.side,
          time:action.clickedAt,inputUnit:action.unit,capture:{purpose:action.purpose,rawQuantity:action.rawQuantity,orderType:action.orderType}}};
      pendingJupiter.set(id,selection);
    }
    const pending = await clickedDraft;
    let result;
    try { result = await withOrderAccounts(context.venue, {account:action.account, generation:action.accountGeneration},
      {account:pending?.dailyAccount, generation:pending?.dailyGeneration},
      () => live.capture(context.venue, scope, {...action, symbol:context.symbol, documentId:sender.documentId}, observed, pending));
    } finally {
      if(selection && !result?.ok && pendingJupiter.get(selection.id)===selection) pendingJupiter.delete(selection.id);
    }
    if (result.ok && context.venue === 'gmtrade' && sender.documentId) {
      for (const [key,item] of pendingGmTrade) if (item.until<=Date.now()) pendingGmTrade.delete(key);
      const previous=pendingGmTrade.get(scope);
      pendingGmTrade.set(scope,{id:result.id,account:action.account,generation:action.accountGeneration,
        until:action.clickedAt+120000,conflict:previous && (previous.id!==result.id || previous.conflict)});
    }
    if (result.ok && context.venue === 'bulk' && sender.documentId && ['open','increase'].includes(action.purpose)) {
      const now = Date.now();
      for (const [id, item] of pendingBulk) if (item.until <= now) pendingBulk.delete(id);
      if (pendingBulk.size >= 100) pendingBulk.delete(pendingBulk.keys().next().value);
      const { account, clickedAt } = message.action;
      pendingBulk.set(result.id, { scope, account, clickedAt, until: clickedAt + 16000 });
    }
    return result;
  }
  if(message.type==='live-jupiter-submission') {
    const item=pendingJupiter.get(message.id), submit=jupiterSignature(message.submit);
    const unambiguous=receipt=>item && pendingJupiter.get(item.id)===item && item.scope===scope && item.until>Date.now() &&
      !Array.from(pendingJupiter.values()).some(other=>other.until>Date.now() && competingJupiterPlan(item.plan,other.plan,receipt));
    if(!submit || context.venue!=='jupiter' || !sender.documentId || !unambiguous()) return {ok:false};
    const verify=()=>verifySnapshot(sender,url,context,item.account,crypto.randomUUID(),'check');
    if(!await verify())return {ok:false};
    const plan=await getPlan(item.id);
    if(!plan || plan.account!==item.account || plan.entryReference || plan.jupiterReceipt || jupiterReceiptRevision(plan)!==null)return {ok:false};
    let receipt={submit,status:'unconfirmed',fills:[]};
    if(await chrome.permissions.contains({origins:[jupiterRpcOrigin]})){
      try{receipt={...await jupiterOrderReceipt(plan,submit),checkedAt:Date.now()};}
      catch { /* No status can be certified from this read. Allow retry from Saved plans. */ }
    }
    if(!unambiguous(receipt) || !await verify()) return {ok:false};
    await replaceJupiterReceipt(plan,receipt,()=>unambiguous(receipt));
    pendingJupiter.delete(item.id);
    const channel=new BroadcastChannel('perp-atlas/plan-changes');
    channel.postMessage('reference');channel.close();
    return {ok:true};
  }
  if (message.type === 'live-gmtrade-submission') {
    const item=pendingGmTrade.get(scope), submit=gmSignature(message.submit);
    const current=()=>item && item===pendingGmTrade.get(scope) && !item.conflict && item.until>Date.now();
    if (!submit || context.venue!=='gmtrade' || !sender.documentId || !current() || item.id!==message.id) return {ok:false};
    const verify=()=>verifySnapshot(sender,url,context,item.account,crypto.randomUUID(),'check');
    if (!await chrome.permissions.contains({origins:[gmRpc+'/*']}) || !await verify()) return {ok:false};
    const plan=await getPlan(item.id);
    if (!gmPickerEligible(plan,item.account)) return {ok:false};
    const receipt=await gmSubmission(plan,submit);
    if (!current() || !await verify()) return {ok:false};
    await accountWrite({venue:'gmtrade',account:item.account},item.generation,()=>replaceGmSubmission(plan,receipt,current));
    pendingGmTrade.delete(scope);
    const channel=new BroadcastChannel('perp-atlas/plan-changes'); channel.postMessage('reference'); channel.close();
    return {ok:true};
  }
  if (message.type === 'live-bulk-receipt') {
    const item = pendingBulk.get(message.id);
    if (context.venue !== 'bulk' || !item || item.scope !== scope || Date.now() < item.clickedAt ||
        Date.now() >= item.until) return { ok: false };
    pendingBulk.delete(message.id);
    const ok = await attachBulkReceipt(message.id, item.account, plan =>
      plan.time === item.clickedAt && timedBulkReceipt(plan, message.response, Date.now()));
    if (ok) {
      const owner = {account:item.account, pdaIndex:0, subaccount:0};
      snapshots.invalidate('bulk', item.account);
      retireGuardObservations('bulk', item.account);
      guard.invalidate('bulk', owner);
      await notifyGuardTabs('bulk', owner);
    }
    return { ok };
  }
  if (message.type === 'live-save') {
    const record = await live.pendingDraft(scope, message.id, observed);
    const tabId=sender.tab.id;
    cancelResult(tabId);
    const result=await withOrderAccounts(context.venue, record.observation, {account:record.dailyAccount, generation:record.dailyGeneration},
      () => live.save(scope, message.id, observed));
    if (!result.ok || !message.watch || !sender.documentId || !record.orderIntent || record.saved) return result;
    const token=crypto.randomUUID();
    const watch={token,id:result.id,scope,documentId:sender.documentId,venue:context.venue,account:record.account,
      until:Date.now()+120000,controller:new AbortController()};
    cancelResult(tabId);
    pendingResults.set(tabId,watch);
    watch.timeout=setTimeout(()=>cancelResult(tabId,watch),120000);
    return {...result,token};
  }
  if (message.type === 'live-result') {
    const tabId=sender.tab.id, item=pendingResults.get(tabId);
    const current=()=>!!item && pendingResults.get(tabId)===item && item.scope===scope && item.id===message.id &&
      item.token===message.token && Date.now()<item.until;
    if (!current() || item.used) return {ok:false};
    item.used=true;
    try {
      const plan=await getPlan(item.id);
      const verify=()=>verifySnapshot(sender,url,context,plan.account,crypto.randomUUID(),'check');
      if (!watchablePlan(plan) || plan.venue!==context.venue || plan.symbol!==context.symbol ||
          !current() || !await verify()) return {ok:false};
      const signal=item.controller.signal;
      const permitted=async()=>{
        if (!current()) return false;
        const allowed=await chrome.permissions.contains({origins:[resultOrigins[plan.venue]]}).catch(()=>false);
        if (!allowed) cancelResult(tabId,item);
        return allowed && current();
      };
      // Public APIs may index the notification a few seconds later.
      for (const delay of [0,3000,9000,18000]) {
        if (delay) await resultDelay(delay,signal);
        if (!current() || !await verify() || !current()) break;
        const result=await verifyResult(plan,message,{signal,permitted}).catch(()=>null);
        if (!result) continue;
        if (!current() || !await verify() || !await permitted()) break;
        await accountWrite({venue:plan.venue,account:plan.account},plan.observation.generation,()=>{
          if (!current()) throw Error('expired');
          if (plan.venue==='jupiter') return replaceJupiterReceipt(plan,result.proof,current);
          if (plan.venue==='gmtrade') return replaceGmSubmission(plan,result.proof,current);
          return replaceEntryReference(plan,result.id,current,result.proof);
        });
        const channel=new BroadcastChannel('perp-atlas/plan-changes');
        channel.postMessage('reference');channel.close();
        return {ok:true};
      }
      return {ok:false};
    } finally {
      cancelResult(tabId,item);
    }
  }
}

async function invalidateJournalGuards(scopes) {
  if (!Array.isArray(scopes) || !scopes.every(isGuardScope)) return { ok: false };
  for (const { venue, account } of scopes) {
    invalidateFundamentals({ venue, account });
    retireGuardObservations(venue, account);
    guard.invalidateAccount(venue, account, {forgetPosition:false});
  }
  const expires = Date.now() + guardObservationMs;
  const tabs = await chrome.tabs.query({});
  const results = await Promise.allSettled(tabs.filter(tab => tab.url && Number.isInteger(tab.id)).map(async tab => {
    const venue = contextFromUrl(tab.url)?.venue;
    const accounts = scopes.filter(scope => scope.venue === venue).map(scope => scope.account);
    if (!accounts.length) return true;
    const reply = await chrome.tabs.sendMessage(tab.id, { type: 'guard-journal-invalidated', venue, accounts }, { frameId: 0 });
    return reply?.invalidated === true;
  }));
  // An unresponsive or frozen tab may still hold an earlier stop decision.
  // The writer holds the account lock, so no fresh observation can be issued
  // before every unacknowledged stop has expired.
  const remaining = expires - Date.now();
  if (remaining > 0 && results.some(r => r.status !== 'fulfilled' || !r.value))
    await new Promise(resolve => setTimeout(resolve, remaining));
  return { ok: true };
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (message?.type === 'erase-account-notice' && sender.tab && isDashboard(sender, chrome.runtime)) {
    eraseNotice({ venue: message.venue, account: message.account, markets:message.markets }).then(respond, () => respond({ok:false}));
    return true;
  }
  if (message?.type === 'journal-guard-invalidate') {
    if (!isDashboard(sender, chrome.runtime)) return;
    invalidateJournalGuards(message.scopes).then(respond, () => respond({ ok: false }));
    return true;
  }
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 ||
      (!requests.has(message?.type) && !clickRequests.has(message?.type)))
    return;
  if (Object.hasOwn(message, 'screenSymbol') &&
      (!globalThis.PerpAtlasHistoryMarket.usesSelection(message.type, message) || message.id !== undefined)) {
    respond({ ok:false });
    return;
  }
  let url;
  try {
    url = contentUrl(message, sender);
  } catch {
    return;
  }
  if (!contextFromUrl(url) && message.type !== 'read-venue') return;
  // Chrome drops the transient user gesture after an async tab lookup. A
  // trusted panel click may request this one optional host, never read data.
  if (message.type === 'live-account-permission') {
    const { venue, symbol } = contextFromUrl(url);
    if (!['gmtrade','jupiter'].includes(venue) || !snapshotMarketId(venue, symbol) ||
        globalThis.PerpAtlasHistoryMarket.nativeSymbol(url) !== symbol) return;
    chrome.permissions.request({ origins: ['https://api.mainnet-beta.solana.com/*'] })
      .then(ok => respond({ ok }), () => respond({ ok: false }));
    return true;
  }
  if (message.type === 'live-guard-settings' && message.operation === 'grant-indexer') {
    const symbol = contextFromUrl(url)?.symbol;
    if (url.origin !== 'https://gmtrade.xyz' || !snapshotMarketId('gmtrade', symbol) ||
        globalThis.PerpAtlasHistoryMarket.nativeSymbol(url) !== symbol) return;
    chrome.permissions.request(gmtradeIndexer).then(ok => respond({ ok }), () => respond({ ok:false }));
    return true;
  }
  // Establish order at receipt, before tab lookups can reorder a read with
  // a dismissal or an order action from another, possibly navigating document.
  const tabId = sender.tab.id;
  if (message.type === 'live-guard-invalidate' && message.account == null && isOrderAsset(contextFromUrl(url)?.symbol)) {
    const { venue } = contextFromUrl(url);
    retireGuardObservations(venue);
    guard.invalidateVenue(venue);
    notifyGuardAction(venue, tabId);
    respond({ok:true});
    return;
  }
  if (message.type === 'live-public-stop') {
    const entry = publicRequests.get(tabId)?.get(message.token);
    if (entry?.documentId === sender.documentId) entry?.controller.abort();
    respond({ok:true});
    return;
  }
  let read;
  if (readTypes.has(message.type) && typeof message.publicToken === 'string' &&
      /^[a-f0-9-]{36}$/.test(message.publicToken)) {
    read = {documentId:sender.documentId, controller:new AbortController()};
    if (!publicRequests.has(tabId)) publicRequests.set(tabId, new Map());
    publicRequests.get(tabId).set(message.publicToken, read);
  }
  if (message.type === 'live-result-abort') {
    const watch = pendingResults.get(tabId);
    if (watch && watch.documentId === sender.documentId && watch.token === message.token) cancelResult(tabId,watch);
    respond({ok:true});
    return;
  }
  if (message.type === 'live-account-changed') {
    const { venue } = contextFromUrl(url);
    autoHistory.invalidate(venue);
    for (const [id,item] of pendingResults) if (id!==tabId && item.venue===venue) cancelResult(id,item);
    for (const [id, pending] of snapshotRequests) if (pending.venue === venue) snapshotRequests.delete(id);
    if (venue==='gmtrade') pendingGmTrade.clear();
    snapshots.invalidate(venue);
    retireGuardObservations(venue);
    guard.invalidateVenue(venue);
    notifyGuardAction(venue);
    chrome.tabs.query({}).then(tabs => Promise.allSettled(tabs
      .filter(tab => contextFromUrl(tab.url)?.venue === venue)
      .map(tab => chrome.tabs.sendMessage(tab.id, { type: 'snapshot-invalidated', venue }, { frameId: 0 }))))
      .then(() => respond({ ok: true }), () => respond({ ok: false }));
    return true;
  }
  if (message.type === 'live-account-stop') {
    const pending = snapshotRequests.get(tabId);
    if (pending?.documentId === sender.documentId) snapshotRequests.delete(tabId);
    snapshots.cancel(tabId, sender.documentId);
    respond({ ok: true });
    return;
  }
  let snapshotRequest;
  if (message.type === 'live-account-snapshot') {
    snapshotRequest = { venue: contextFromUrl(url).venue, account:message.account, documentId: sender.documentId };
    snapshotRequests.set(tabId, snapshotRequest);
    snapshots.cancel(tabId, sender.documentId);
  }
  let clickedDraft;
  if (message.type === 'live-entry-prepare' || message.type === 'live-entry-save') {
    const { venue, symbol } = contextFromUrl(url), action = message.action;
    const scope = orderScope(tabId, sender.documentId, venue, url.pathname);
    const observed = account => snapshots.current(tabId, sender.documentId, venue, symbol, account);
    if (message.type === 'live-entry-prepare') {
      if (!snapshotMarketId(venue, symbol) || !sender.documentId ||
          globalThis.PerpAtlasHistoryMarket.nativeSymbol(url) !== symbol) { respond({ok:false}); return; }
      live.prepareConfirmation(venue,scope,action,observed);
      respond({ok:true});
      return;
    }
    clickedDraft = live.confirmationDraft(scope,action,observed);
  }
  const operation = (signal = read?.controller.signal) => handle(message, sender, snapshotRequest, clickedDraft, signal);
  const context = contextFromUrl(url);
  const scope = { venue: context?.venue, symbol: context?.symbol, account: message.account, dailyOnly:message.dailyOnly === true,
    pdaIndex: message.pdaIndex, subaccount: message.subaccount };
  // Wait before taking the shared history lock. Erasure and native action
  // invalidations must proceed while another tab is waiting to check this leg.
  const result = message.type === 'live-guard' && isGuardScope(scope)
    ? withGuardObservation(scope, sender, signal =>
      withGuardHistoryRead(scope.venue, scope.account, () => operation(signal), navigator.locks, signal))
    : operation();
  if (read) {
    const release = () => {
      const reads = publicRequests.get(tabId);
      if (reads?.get(message.publicToken) === read) reads.delete(message.publicToken);
      if (reads?.size === 0) publicRequests.delete(tabId);
    };
    result.then(release, release);
  }
  result.then(respond, (error) => {
    if (message.type === 'live-market' && read?.controller.signal.aborted) {
      respond({ ok:false, canceled:true, error:tr('価格の更新を中断しました。', 'Price refresh paused.') });
      return;
    }
    respond({ ok: false, error: error.message || tr('照会に失敗しました。', 'Request failed.') });
  });
  return true;
});

chrome.permissions?.onRemoved?.addListener(({ origins }) => {
  for (const [id,item] of pendingResults)
    if (origins?.includes(resultOrigins[item.venue])) cancelResult(id,item);
  if (origins?.includes(newsPermission(newsOrigin))) void chrome.storage.session.remove(newsSessionKey);
});
