// Keep one view inside the existing closed shadow root. The iframe contains
// extension-owned controls so venue capture listeners never see their input.
(() => {
  const tr = globalThis.PerpAtlasI18n.tr;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .card[data-detail] #context-nav, .card[data-detail] #inspect-status,
    .card[data-detail] #body, .card[data-detail] #insight,
    .card.compact #panel-detail {display:none}
    .card[data-detail]:not(.compact) {
      width:var(--panel-width,clamp(374px,29vw,442px));
      height:var(--panel-height,min(880px,calc(100dvh - 24px)));overflow:hidden;
      display:grid;grid-template-columns:minmax(0,1fr);grid-template-rows:auto minmax(0,1fr)
    }
    .card[data-detail="daily-editor"]:not(.compact) {height:var(--panel-height,min(468px,calc(100dvh - 24px)));width:var(--panel-width,396px)}
    @media(min-width:960px) {
      .card[data-detail][data-wide]:not(.compact,[data-detail="daily-editor"]) {width:max(min(640px,48vw),calc(var(--panel-width,0px) + 120px))}
    }
    @media(max-width:959px){#detail-resize {display:none}}
    .card[data-detail] .brand,.card[data-detail="daily-editor"] #detail-resize {display:none}
    .card[data-detail] .bar {gap:4px;padding:6px 8px;flex-wrap:nowrap}
    #panel-detail {display:grid;grid-template:minmax(0,1fr) / minmax(0,1fr);min-height:0;background:#142638}
    #detail-head {display:flex;align-items:center;gap:6px;min-width:0;font-size:12px;color:#c5d3dd}
    #detail-label {white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-weight:600}
    #detail-back {background:transparent;border-color:transparent;color:#fae6c4;font-weight:600;white-space:nowrap;padding-inline:4px}
    .card[data-detail] .tools {flex:none}
    .detail-actions {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:8px}
    .detail-actions button {min-width:0;overflow-wrap:anywhere}
    #detail-back:hover {background:#20374c}
    #panel-detail iframe,#detail-loading {grid-area:1/1;width:100%;height:100%;border:none;min-height:0}
    #detail-loading {padding:20px 16px;color:#c5d3dd;background:#142638;z-index:1;overflow:auto}
    #detail-retry {display:block;margin-top:12px}
    #detail-loading:empty {display:none}
    #detail-loading[role=status]::after {display:block;content:"";margin-top:16px;border-radius:6px;
      height:76px;background:#20374c;box-shadow:0 88px #1a3045}
    .card .detail-action {display:flex;align-items:center;justify-content:space-between;gap:8px;
      background:#1c3449;color:#e8eff4;text-align:left;padding:8px 11px;font-size:12px;font-weight:550}
    .card .detail-action::after {content:"";width:6px;height:6px;flex:none;border-right:2px solid #a2b7ca;
      border-top:2px solid #a2b7ca;transform:rotate(45deg);margin-right:3px}

    .panel-source {display:flex;flex-wrap:wrap;gap:6px;align-items:center;margin-block:6px;min-width:0}
    .panel-source input {flex-basis:100%;width:100%;min-width:0}
    @media(pointer:coarse){#detail-back,.detail-action {min-height:40px}}
  `);

  let current;
  function mount({shadow, active, name, onClose}) {
    globalThis.PerpAtlasLinks.install(shadow);
    const card = shadow.querySelector('.card');
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
    const el = (tag, id, text = '') => Object.assign(document.createElement(tag), {id,textContent:text});
    const box = el('section','panel-detail');
    const bar = el('div','detail-head');
    const back = el('button','detail-back',tr('← 戻る','← Back'));
    back.type = 'button';
    const label = el('span','detail-label');
    bar.append(back,label);
    const resize = el('button','detail-resize');
    resize.type = 'button';
    function width(wide) {
      card.toggleAttribute('data-wide', wide);
      resize.textContent = wide ? tr('幅を戻す','Narrow') : tr('広げる','Widen');
      resize.setAttribute('aria-controls', box.id);
    }
    width(false);
    resize.onclick = () => width(!card.hasAttribute('data-wide'));
    const loading = el('div','detail-loading');
    let state, timer, lastFocus, revision = 0;
    // Detail launchers disable themselves while the worker validates the
    // selection. Keep the original trigger across the resulting blur.
    shadow.addEventListener('focusin', event => {
      if (!state) lastFocus = event.target;
    });
    function close(restore = true) {
      revision++;
      if (!state) return;
      clearTimeout(timer);
      const previous = state;
      state = null;
      bar.remove();
      resize.remove();
      box.remove();
      box.replaceChildren();
      card.removeAttribute('data-detail');
      card.scrollTop = previous.scroll;
      if (restore && previous.focus?.isConnected) previous.focus.focus({preventScroll:true});
      onClose(previous.view);
    }
    back.onclick = () => close();
    shadow.addEventListener('keydown', e => {
      if (state && e.key === 'Escape' && !e.isComposing && !e.defaultPrevented) {
        e.preventDefault();
        close();
      }
    });
    function error(timeout = false) {
      if (!state || state.failed) return;
      clearTimeout(timer);
      const previous = state;
      // Retry a transient bootstrap failure once, before a dashboard can
      // consume a single-use receipt. Never replay a live request here.
      if (!timeout && !state.ready && !state.retried && open(state.href, state.request, true)) return;
      state.failed = true;
      state.frame.remove();
      loading.setAttribute('role','alert');
      loading.textContent = timeout
        ? tr('拡張機能からの応答がありません。', 'The extension did not respond.')
        : tr('詳細画面を開けませんでした。', 'Could not open the detail view.');
      const retry = el('button','detail-retry',tr('もう一度開く','Retry'));
      retry.type = 'button';
      retry.onclick = async event => {
        if (!event.isTrusted || retry.disabled || previous !== state || !active()) return;
        if (!state.request) return open(state.href);
        // A one-use receipt may already have been consumed. Revalidate the
        // original estimate in the worker and never substitute a default.
        retry.disabled = true;
        let reply;
        try { reply = await instance.request(previous.request); }
        catch { /* A disabled or replaced extension cannot service retries. */ }
        if (previous !== state) return;
        loading.textContent = reply?.error || tr('シミュレーションに戻り、条件を確認してください。',
          'Go back to the simulator and check your inputs.');
        back.focus({preventScroll:true});
      };
      loading.append(retry);
      retry.focus({preventScroll:true});
    }
    function open(href, request, retried = false) {
      if (!active()) return false;
      const url = new URL(href);
      const view = ['dashboard','daily-editor','fundamentals'].find(page =>
        url.href.split(/[?#]/)[0] === chrome.runtime.getURL(page + '.html'));
      if (!view) return false;
      const frame = document.createElement('iframe');
      const key = crypto.randomUUID();
      frame.referrerPolicy = 'no-referrer';
      frame.title = url.hash === '#brackets' ? tr('売買条件の比較','Compare strategies') :
        view === 'daily-editor' ? tr('当日の確定損益','Realized P&L') :
        view === 'fundamentals' ? tr('AI総合分析','AI analysis') : tr('分析と取引レビュー','Analysis and trade review');
      const bootstrap = chrome.runtime.getURL('panel.html') + '#' + key;
      frame.src = bootstrap;
      // An empty srcdoc can be added as the frame is inserted. It takes
      // precedence over src and leaves this view at about:srcdoc. Restore
      // our own unchanged bootstrap once, before any document is bound.
      frame.addEventListener('load', () => {
        if (state?.frame === frame && !state.failed && !state.documentId && active() &&
            frame.src === bootstrap && frame.getAttribute('srcdoc') === '')
          frame.removeAttribute('srcdoc');
      }, {once:true});
      clearTimeout(timer);
      state = {view, href, key, frame, request, retried, scroll:state?.scroll ?? card.scrollTop, focus:state?.focus ?? shadow.activeElement ?? lastFocus};
      revision++;
      label.textContent = [name, url.searchParams.get('symbol') ?? shadow.querySelector('.bar .symbol')?.textContent]
        .filter(Boolean).join(' · ');
      label.title = label.textContent;
      loading.setAttribute('role','status');
      loading.textContent = tr('読み込み中…','Loading…');
      card.dataset.detail = view;
      box.replaceChildren(loading,frame);
      if (!box.isConnected) {
        card.querySelector('.brand').before(bar);
        card.querySelector('.tools').prepend(resize);
        card.append(box);
      }
      card.scrollTop = 0;
      back.focus({preventScroll:true});
      timer = setTimeout(() => error(true), 5000);
      return true;
    }
    function receive({op, key, documentId, href}) {
      if (!state || state.failed || !active() || !documentId) return;
      if (op === 'attach' && state.key === key && (!state.documentId || state.documentId === documentId)) {
        if (!state.documentId) {
          clearTimeout(timer);
          timer = setTimeout(() => error(true), 12000);
        }
        state.documentId = documentId;
        return {view:state.view, href:state.href};
      }
      if (state.documentId !== documentId) return;
      if (op === 'close') close();
      if (op === 'error') error();
      if (op === 'ready') {
        clearTimeout(timer);
        state.ready = true;
        loading.textContent = '';
      }
      if (op === 'replace' && state.view === 'dashboard') open(href);
    }
    const instance = {
      open, close, receive, setWide:width,
      owns(sender, view, key) {
        return state?.view === view && !state.failed && state.documentId && sender?.id === chrome.runtime.id &&
          sender.url?.split(/[?#]/)[0] === chrome.runtime.getURL('panel.html') &&
          // tabs.sendMessage/connect may omit documentId and report the
          // current (sanitized) URL instead of the original document URL.
          (sender.documentId ? sender.documentId === state.documentId : key === state.key);
      },
      async request(message) {
        const own = ++revision;
        const reply = await chrome.runtime.sendMessage(message);
        if (own !== revision || !active()) return {opened:false};
        if (reply?.url && !open(reply.url, message.type === 'live-analysis' ? message : undefined)) return {opened:false};
        return reply;
      },
      destroy() { close(false); if (current === instance) current = null; },
    };
    current = instance;
    return instance;
  }
  globalThis.PerpAtlasDetails = Object.freeze({mount, open: url => current?.open(url),
    owns: (sender, view, key) => current?.owns(sender, view, key)});
})();
