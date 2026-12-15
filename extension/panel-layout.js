// One placement per venue, shared by the order card and its embedded detail views.
(() => {
  const minWidth = 304, minHeight = 200;
  const clamp = (value, low, high) => Math.min(high, Math.max(low, value));

  async function read(venue) {
    const key = 'perp-atlas/panel-layout/' + venue;
    const state = {};
    try {
      const saved = (await chrome.storage.local.get(key))[key];
      if (saved?.right === true) state.right = true;
      for (const field of ['x', 'y', 'width', 'height']) {
        const value = saved?.[field];
        if (Number.isFinite(value) && value >= 0) state[field] = value;
      }
    } catch { /* Storage is optional. The panel still works in this tab. */ }
    return { key, state };
  }

  function mount({ shadow, tr, layout, setWide }) {
    const card = shadow.querySelector('.card');
    const bar = shadow.querySelector('.bar');
    const dock = shadow.getElementById('dock');
    const sheet = new CSSStyleSheet();
    // Percentages in translate refer to the panel itself. Clamp the rendered
    // position without overwriting the preferred one on zoom, collapse or resize.
    sheet.replaceSync(`
      :host {
        --gap-y:12px; --x:0px; --y:var(--default-y,100vh);
        translate:clamp(12px,var(--x),100vw - 100% - 12px) clamp(var(--gap-y),var(--y),100vh - 100% - var(--gap-y));
      }
      @media(max-height:560px) { :host {--gap-y:6px} }
      .bar, #panel-move {cursor:grab;user-select:none;touch-action:none}
      .bar:active, .bar:active #panel-move {cursor:grabbing}
      :host(:active) .drag-cover {position:fixed;inset:-100vh -100vw;z-index:3}
      #panel-move,.panel-resize {border:0;background:transparent;display:grid;place-items:center;padding:0;color:#a2b7ca}
      #panel-move {flex:none;min-height:28px;width:18px;margin-left:-4px}
      #panel-move::before {content:"";width:10px;height:15px;background:radial-gradient(circle,currentColor 1.3px,transparent 1.5px) 0 0/5px 5px}
      .panel-resize {position:absolute;z-index:2;width:20px;height:20px;min-height:0;touch-action:none;outline-offset:-2px}
      .panel-resize::before {content:"";width:10px;height:10px;background:linear-gradient(135deg,transparent 42%,currentColor 44% 52%,transparent 54% 66%,currentColor 68% 76%,transparent 78%)}
      .panel-resize[data-edge=se] {right:-3px;bottom:-3px;cursor:nwse-resize}
      .panel-resize[data-edge=sw] {left:-3px;bottom:-3px;cursor:nesw-resize;transform:scaleX(-1)}
      .panel-resize[data-edge=ne] {right:-4px;top:-4px;cursor:nesw-resize;transform:scaleY(-1)}
      .panel-resize[data-edge=nw] {left:-4px;top:-4px;cursor:nwse-resize;transform:rotate(180deg)}
      .panel-resize:is([data-edge=ne],[data-edge=nw]) {width:14px;height:14px;opacity:0}
      #panel-move:is(:hover,:focus-visible),.panel-resize:is(:hover,:focus-visible,:active) {color:#ffc580;opacity:1}
      .card.compact ~ .panel-resize {display:none}
      @container (max-width:380px) {
        .card[data-detail] :is(#dock,#toggle) {font-size:0;width:29px;padding:0}
        .card[data-detail] #toggle::before {content:"−" / "";font-size:16px}
        .card[data-detail] #dock::before {content:"→" / "";font-size:16px}
        .card[data-detail] #dock[data-right]::before {content:"←" / ""}
      }
      @container (max-width:326px) {
        .brand .mark {display:none}
        #detail-head {font-size:11px}
      }
      @media(pointer:coarse) {
        #panel-move,.tools button,.tools #dismiss,.panel-resize {min-width:40px;min-height:40px}
        .bar,.card[data-detail] .bar {flex-wrap:wrap}
        .panel-resize:is([data-edge=ne],[data-edge=nw]) {display:none}
      }
    `);
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
    const position = sheet.cssRules[0].style;
    const moveHint = tr('ドラッグか矢印キーで移動。ダブルクリックまたは Enter で位置とサイズをリセット',
      'Drag or use arrow keys to move. Double-click or press Enter to reset position and size.');
    const resizeHint = tr('ドラッグか矢印キーでサイズ変更', 'Drag or use arrow keys to resize');
    function handle(id, hint) {
      const button = document.createElement('button');
      button.type = 'button';
      button.id = id;
      button.title = hint;
      button.setAttribute('aria-label', hint);
      button.setAttribute('aria-keyshortcuts', 'ArrowUp ArrowDown ArrowLeft ArrowRight Home');
      return button;
    }
    const move = handle('panel-move', moveHint);
    move.addEventListener('click', event => {
      if (event.isTrusted && event.detail === 0 && !drag) reset();
    });
    bar.querySelector('.brand').title = moveHint;
    bar.prepend(move);
    for (const edge of ['se', 'sw', 'ne', 'nw']) {
      const grip = handle(edge === 'se' ? 'panel-resize' : 'panel-resize-' + edge, resizeHint);
      grip.className = 'panel-resize';
      grip.dataset.edge = edge;
      if (edge !== 'se') grip.tabIndex = -1;
      shadow.append(grip);
    }

    let state = layout.state;
    function render(next) {
      state = next;
      position.setProperty('--x', state.x == null ? (state.right ? '100vw' : '0px') : state.x + 'px');
      position.setProperty('--y', state.y == null ? 'var(--default-y,100vh)' : state.y + 'px');
      for (const field of ['width', 'height']) {
        const size = state[field];
        card.style.setProperty('--panel-' + field, size == null ? '' : Math.max(field === 'width' ? minWidth : minHeight, size) + 'px');
      }
      const label = state.right ? tr('左へ移動', 'Move left') : tr('右へ移動', 'Move right');
      if (dock.title !== label) {
        dock.title = dock.textContent = label;
        dock.toggleAttribute('data-right', !!state.right);
      }
    }
    async function save() {
      try {
        if (Object.keys(state).length) await chrome.storage.local.set({ [layout.key]: state });
        else await chrome.storage.local.remove(layout.key);
      } catch { /* Keep the in-memory layout if local storage is unavailable. */ }
    }
    function reset() {
      setWide?.(false);
      render({});
      void save();
    }
    dock.onclick = () => {
      const next = { ...state, right: !state.right };
      delete next.x;
      render(next);
      void save();
    };

    function adjust({ rect, initial, edge }, dx, dy) {
      const gap = innerHeight <= 560 ? 6 : 12;
      if (!edge) {
        const x = clamp(rect.left + dx, 12, innerWidth - rect.width - 12);
        const y = clamp(rect.top + dy, gap, innerHeight - rect.height - gap);
        render({ ...initial, x, y, right: x + rect.width / 2 > innerWidth / 2 });
        return;
      }
      // Keep the opposite corner fixed, including when resizing over an iframe.
      const west = edge.endsWith('w'), north = edge.startsWith('n');
      const width = clamp(rect.width + (west ? -dx : dx), minWidth, (west ? rect.right : innerWidth - rect.left) - 12);
      const height = clamp(rect.height + (north ? -dy : dy), minHeight, (north ? rect.bottom : innerHeight - rect.top) - gap);
      const x = west ? rect.right - width : rect.left;
      const y = north ? rect.bottom - height : rect.top;
      if (card.hasAttribute('data-wide')) setWide?.(false);
      render({ x, y, width, height, right: x + width / 2 > innerWidth / 2 });
    }

    let drag;
    // Pointer capture alone can miss fast moves across out-of-process frames.
    // Cover both the venue chart and the detail frame only during the gesture.
    const cover = document.createElement('div');
    cover.className = 'drag-cover';
    const canMove = target => bar.contains(target) && (!target.closest('button') || target === move);
    shadow.addEventListener('pointerdown', event => {
      if (!event.isTrusted || drag || !event.isPrimary || event.button !== 0) return;
      const edge = event.target.dataset.edge;
      if (!edge && !canMove(event.target)) return;
      const grip = edge ? event.target : move;
      event.preventDefault();
      event.stopPropagation();
      grip.focus({ preventScroll: true });
      grip.setPointerCapture(event.pointerId);
      cover.style.cursor = edge ? getComputedStyle(grip).cursor : 'grabbing';
      shadow.append(cover);
      drag = { id: event.pointerId, grip, edge, initial: state, wide: card.hasAttribute('data-wide'), rect: card.getBoundingClientRect(),
        startX: event.clientX, startY: event.clientY };
    });
    shadow.addEventListener('pointermove', event => {
      if (drag?.id !== event.pointerId) return;
      event.stopPropagation();
      const dx = event.clientX - drag.startX, dy = event.clientY - drag.startY;
      if (state === drag.initial && Math.hypot(dx, dy) < 3) return;
      adjust(drag, dx, dy);
    });
    function finish(commit) {
      const { id, grip, initial, wide } = drag;
      drag = null;
      cover.remove();
      if (grip.hasPointerCapture(id)) grip.releasePointerCapture(id);
      if (state === initial) return;
      if (commit) void save();
      else {
        setWide?.(wide);
        render(initial);
      }
    }
    for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) {
      shadow.addEventListener(type, event => {
        if (drag?.id !== event.pointerId) return;
        event.stopPropagation();
        finish(type === 'pointerup');
      });
    }
    bar.addEventListener('dblclick', event => {
      if (event.isTrusted && canMove(event.target)) reset();
    });
    shadow.addEventListener('keydown', event => {
      if (drag && event.key === 'Escape') {
        event.preventDefault();
        finish(false);
        return;
      }
      const edge = event.target.dataset.edge;
      if (drag || (!edge && event.target !== move) || event.altKey || event.ctrlKey || event.metaKey) return;
      const step = event.shiftKey ? 1 : 16;
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0;
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0;
      if (dx || dy) {
        event.preventDefault();
        adjust({ rect: card.getBoundingClientRect(), initial: state, edge }, dx, dy);
        void save();
      } else if (event.key === 'Home') {
        event.preventDefault();
        reset();
      }
    }, true);
    render(state);
  }

  globalThis.PerpAtlasPanelLayout = Object.freeze({ read, mount });
})();
