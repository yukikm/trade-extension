(() => {
  let host = null;
  let dismissed = false;
  let revision = 0;

  function mount() {
    if (host?.isConnected || dismissed) return;
    host = document.createElement('aside');
    host.setAttribute('aria-label', 'Perp Atlas');
    const shadow = host.attachShadow({ mode: 'closed' });
    const style = document.createElement('style');
    style.textContent = `
      :host { all: initial; position: fixed; bottom: 16px; left: 12px; z-index: 2147483646; }
      .tools { display: inline-flex; align-items: center; background: #102b27;
        border: 1px solid #85c3a1; border-radius: 10px; box-shadow: 0 2px 8px #0003; }
      button { font: 600 13px/1.4 system-ui,sans-serif; color: #eff6ea; background: transparent;
        border: none; border-radius: 8px; cursor: pointer; padding: 8px 10px; }
      button:hover, button:focus-visible { background: #254d44; }
      button:focus-visible { outline: 2px solid #d3f184; }
      .close { font-size: 16px; padding: 5px 9px; }`;
    const tools = document.createElement('div');
    tools.className = 'tools';
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '注文前分析 ↗';
    button.title = 'Perp Atlas の分析画面を開く';
    button.addEventListener('click', async (event) => {
      if (!event.isTrusted || button.disabled) return;
      button.disabled = true;
      try {
        const result = await chrome.runtime.sendMessage({ type: 'open-analysis', path: location.pathname });
        if (!result?.opened) throw new Error();
      } catch {
        button.textContent = '拡張アイコンから開く';
      } finally {
        button.disabled = false;
      }
    });
    const close = document.createElement('button');
    close.type = 'button';
    close.className = 'close';
    close.textContent = '×';
    close.setAttribute('aria-label', 'このページの分析ボタンを閉じる');
    close.addEventListener('click', () => {
      dismissed = true;
      host.remove();
    });
    tools.append(button, close);
    shadow.append(style, tools);
    document.documentElement.append(host);
  }

  async function update() {
    const current = ++revision;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'read-venue', path: location.pathname });
      if (current !== revision) return;
      if (result?.available) mount();
      else host?.remove();
    } catch {
      if (current === revision) host?.remove();
    }
  }

  window.navigation?.addEventListener('currententrychange', update);
  window.addEventListener('popstate', update);
  window.addEventListener('pageshow', update);
  update();
})();
