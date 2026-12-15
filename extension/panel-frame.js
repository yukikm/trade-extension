// No page markup, routes or data are available until the isolated controller
// confirms this exact document. Never accept instructions via window messages.
let bridge, starting = false, latest;
const key = location.hash.slice(1);
if (window !== window.top && window.parent === window.top && /^[a-f0-9-]{36}$/.test(key)) connect();

function connect(retry = true) {
  const port = chrome.runtime.connect({name:'perp-panel-detail'});
  const connectedAt = performance.now();
  let attached = false;
  port.onDisconnect.addListener(() => {
    if (bridge === port) bridge = null;
    if (!chrome.runtime?.id) return;
    // A worker can disappear during the first handshake, as well as while
    // idle. Only retry once without a reply. The controller must authorize
    // this same key and Chromium document again before anything is rendered.
    if (attached && performance.now() - connectedAt > 1000) connect();
    else if (retry) setTimeout(() => connect(false), 180);
  });
  port.onMessage.addListener(route => {
    if (attached) return;
    attached = true;
    bridge = port;
    // A disconnect can also race the page fetch, or the ready message on
    // its way back to the controller. Do not consume an AI handoff twice.
    if (starting) {
      if (latest) port.postMessage(latest);
      return;
    }
    starting = true;
    start(route).catch(() => notify('error'));
  });
  port.postMessage({op:'attach',key});
}
function notify(op, href) {
  latest = {op, href};
  bridge?.postMessage(latest);
}

async function start({ view, href, tabId }) {
  const url = new URL(href);
  if (!['dashboard','daily-editor','fundamentals'].includes(view) ||
      url.href.split(/[?#]/)[0] !== chrome.runtime.getURL(view + '.html')) throw Error();
  if (view === 'dashboard' && url.hash === '#brackets') {
    // The authenticated panel can replay its own frozen snapshot without
    // booting the dashboard, querying history or refreshing market prices.
    history.replaceState(null, '', location.pathname + url.search + url.hash);
    const { openStrategyReport } = await import('./strategy-report.js');
    return openStrategyReport(url, notify);
  }
  const response = await fetch(chrome.runtime.getURL(view + '.html'));
  if (!response.ok) throw Error();
  const page = new DOMParser().parseFromString(await response.text(), 'text/html');
  page.querySelectorAll('script').forEach(script => script.remove());
  document.documentElement.dataset.view = view;
  history.replaceState(null, '', location.pathname + url.search + url.hash);
  document.title = page.title;
  const css = document.createElement('link');
  css.rel = 'stylesheet';
  css.href = 'panel-detail.css';
  const styles = [...page.head.querySelectorAll('link[rel=stylesheet],style'), css];
  const styled = Promise.all(styles.filter(node => node.tagName === 'LINK').map(link =>
    new Promise((resolve, reject) => { link.onload = resolve; link.onerror = reject; })));
  document.head.append(...styles);
  document.body.replaceWith(page.body);
  globalThis.PerpAtlasDetail = Object.freeze({
    tabId, key, ready: () => notify('ready'), close: () => notify('close'),
    replace(href) {
      const next = new URL(href);
      notify('replace', chrome.runtime.getURL('dashboard.html') + next.search + next.hash);
    }
  });
  document.addEventListener('keydown', event => {
    if (event.key !== 'Escape' || event.isComposing || event.defaultPrevented ||
        document.querySelector('dialog[open]')) return;
    event.preventDefault();
    notify('close');
  });
  const {ready, tr} = await import('./i18n.js');
  await Promise.all([ready, styled, import('./panel-links.js')]);
  globalThis.PerpAtlasLinks.install(document);
  if (view === 'dashboard') {
    const settings = document.createElement('details');
    settings.className = 'panel-settings';
    const summary = document.createElement('summary');
    settings.append(summary);
    const source = document.querySelector('.source');
    source.before(settings);
    settings.append(source, document.querySelector('.utilities'), document.getElementById('language'));
    summary.textContent = tr('市場・データ・AI設定','Market, data & AI settings');
    settings.addEventListener('toggle', event => {
      if (event.target !== settings && event.target.open) settings.open = true;
    }, true);
  }
  if (view === 'fundamentals') {
    await import('./fundamentals-handoff.js');
    notify('ready');
  } else {
    await import('./page-language.js');
    if (view === 'dashboard' && url.searchParams.get('view') === 'connections') {
      const search = document.getElementById('fundamentals-settings');
      document.querySelector('.panel-settings').open = true;
      search.open = true;
      document.getElementById('ai-settings').open = true;
      search.scrollIntoView({block:'start'});
    }
  }
}
