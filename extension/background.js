import { contextFromUrl, dashboardUrl } from './venue-context.js';

function openDashboard(context) {
  return chrome.tabs.create({ url: dashboardUrl(chrome.runtime.getURL('/'), context) });
}

chrome.action.onClicked.addListener((tab) => openDashboard(contextFromUrl(tab.url)));

chrome.runtime.onMessage.addListener((message, sender, respond) => {
  if (sender.id !== chrome.runtime.id || !sender.tab || sender.frameId !== 0) return;
  // The sender authenticates the origin. Read the path again on each SPA request.
  let url;
  try {
    url = new URL(sender.url);
  } catch {
    return;
  }
  if (typeof message?.path === 'string') url.pathname = message.path;
  const context = contextFromUrl(url);
  if (message?.type === 'read-venue') {
    respond({ available: Boolean(context) });
  } else if (message?.type === 'open-analysis' && context) {
    openDashboard(context).then(
      () => respond({ opened: true }),
      () => respond({ opened: false })
    );
    return true;
  }
});
