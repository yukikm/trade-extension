import { contextFromUrl, dashboardUrl } from './venue-context.js';
import { createLiveService } from './live-worker.js';

const live = createLiveService();
chrome.tabs.onRemoved?.addListener((tabId) => {
  void live.closeTab(tabId);
});
const requests = new Set(['read-venue', 'open-analysis', 'live-market', 'live-estimate', 'live-save']);

function openDashboard(context, section) {
  const url = new URL(dashboardUrl(chrome.runtime.getURL('/'), context));
  if (section === 'plans' || section === 'journal') url.hash = section;
  return chrome.tabs.create({ url: url.href });
}

const openings = new Map();
async function showInTab(tab) {
  const target = { frameId: 0 };
  const message = { type: 'show-analysis-panel' };
  try {
    await chrome.tabs.sendMessage(tab.id, message, target);
  } catch {
    const current = await chrome.tabs.get(tab.id);
    if (!current.url || current.url !== tab.url || !contextFromUrl(current.url))
      throw new Error('取引タブが移動しました。');
    const manifest = chrome.runtime.getManifest();
    const files = manifest.content_scripts.find((s) => s.js.includes('content.js')).js;
    await chrome.scripting.executeScript({ target: { tabId: tab.id, frameIds: [0] }, files });
    await chrome.tabs.sendMessage(tab.id, message, target);
  }
}

chrome.action.onClicked.addListener(async (tab) => {
  const context = contextFromUrl(tab.url);
  if (context && Number.isInteger(tab.id)) {
    if (openings.has(tab.id)) return openings.get(tab.id);
    // Existing DEX tabs predate installation. Install just the extension's
    // declared scripts into the tab identified by the explicit toolbar click.
    const opening = showInTab(tab)
      .catch(() => openDashboard(context))
      .finally(() => openings.delete(tab.id));
    openings.set(tab.id, opening);
    return opening;
  }
  return openDashboard(context);
});

function contentUrl(message, sender) {
  const origin = new URL(sender.url);
  // Current top-frame scripts are isolated; Chrome can retain the initial URL
  // in sender metadata after pushState. Only accept a path on the same origin.
  if (typeof message.path === 'string' && /^\/(?!\/)/.test(message.path)) origin.pathname = message.path;
  return origin;
}

async function handle(message, sender) {
  let url = contentUrl(message, sender);
  // Confirm live-data and persistence requests against the current tab when
  // Chrome discloses its URL. A tab switched during the request cannot save an
  // estimate from another origin, another market or a previous document.
  if (message.type.startsWith('live-') && Number.isInteger(sender.tab.id) && chrome.tabs.get) {
    const tab = await chrome.tabs.get(sender.tab.id);
    if (tab.url) {
      const current = new URL(tab.url);
      if (current.origin !== url.origin || current.pathname !== url.pathname)
        throw new Error('市場が切り替わりました。取引画面で再試算してください。');
      url = current;
    }
  }
  const context = contextFromUrl(url);
  if (message.type === 'read-venue') return { available: Boolean(context), context };
  if (!context) throw new Error('この画面は取引所の分析対象外です。');
  if (message.type === 'open-analysis') {
    await openDashboard(context, message.section);
    return { opened: true };
  }
  if (context.symbol !== 'SOL' || !Number.isInteger(sender.tab.id))
    throw new Error('SOLの市場を取引所URLから確認できません。');
  const scope =
    sender.tab.id + ':' + JSON.stringify([sender.documentId ?? null, context.venue, url.pathname]);
  if (message.type === 'live-market') return live.refresh(context.venue, scope);
  if (message.type === 'live-estimate') return live.estimate(context.venue, scope, message.draft);
  if (message.type === 'live-save') return live.save(scope, message.id);
}

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0 || !requests.has(message?.type))
    return;
  let url;
  try {
    url = contentUrl(message, sender);
  } catch {
    return;
  }
  if (!contextFromUrl(url) && message.type !== 'read-venue') return;
  handle(message, sender).then(respond, (error) =>
    respond({ ok: false, error: error.message || '照会に失敗しました。' })
  );
  return true;
});
