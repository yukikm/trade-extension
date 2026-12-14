// The only web-accessible page is an empty bootstrap. A URL, even one on
// the extension origin, never authorizes a frame to act as the dashboard.
const panels = new Map();

export function isPanelSender(sender, runtime, view) {
  if (!sender?.documentId || sender.id !== runtime.id || !(sender.frameId > 0) ||
      sender.url?.split(/[?#]/)[0] !== runtime.getURL('panel.html')) return false;
  const panel = panels.get(sender.documentId);
  return panel?.view === view && panel.tabId === sender.tab?.id && panel.frameId === sender.frameId;
}

export function isDashboard(sender, runtime) {
  return (sender?.id === runtime.id && sender.frameId === 0 &&
    sender.url?.split(/[?#]/)[0] === runtime.getURL('dashboard.html')) ||
    isPanelSender(sender, runtime, 'dashboard');
}

export function installPanelBridge(api) {
  api.runtime.onConnect?.addListener(port => {
    if (port.name !== 'perp-panel-detail') return;
    const { id, documentId, frameId, tab, url } = port.sender ?? {};
    if (id !== api.runtime.id || !documentId || !(frameId > 0) || !Number.isInteger(tab?.id) ||
        url?.split(/[?#]/)[0] !== api.runtime.getURL('panel.html')) return port.disconnect();
    const panel = { tabId:tab.id, frameId };
    let closed = false, started = false;
    port.onDisconnect.addListener(() => {
      closed = true;
      if (panels.get(documentId) === panel) panels.delete(documentId);
    });
    async function dispatch({ op, key, href }) {
      if (closed) return;
      if (op === 'attach' && !started) {
        started = true;
        // Only the isolated top-frame controller knows the pending key.
        // It binds it to this Chromium document, including on worker restart.
        const target = await api.tabs.sendMessage(tab.id,
          { type:'panel-detail', op, key, documentId }, { frameId:0 });
        if (closed) return;
        if (!target?.view) return port.disconnect();
        panel.view = target.view;
        panels.set(documentId, panel);
        port.postMessage({ ...target, tabId:tab.id });
      } else if (panels.get(documentId) === panel && ['ready','close','error','replace'].includes(op)) {
        await api.tabs.sendMessage(tab.id, { type:'panel-detail', op, documentId, href }, { frameId:0 });
      }
    }
    port.onMessage.addListener(message => dispatch(message).catch(() => port.disconnect()));
  });
}
