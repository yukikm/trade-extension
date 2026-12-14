// Only user-activated article headlines can open their verified destinations.
// Keep the URL preview for other external references in the trading panel.
(() => {
  function install(root) {
    const { tr } = globalThis.PerpAtlasI18n;
    let current;
    function follow(event) {
      const anchor = event.target.closest?.('a[href]');
      if (!anchor || anchor.hasAttribute('download')) return;
      if (event.isTrusted && (event.type === 'click' || event.button === 1) &&
          anchor.classList.contains('news-original') && anchor.protocol === 'https:' &&
          anchor.target === '_blank' && anchor.relList.contains('noopener') && anchor.relList.contains('noreferrer')) return;
      event.preventDefault();
      if (!event.isTrusted || (event.type === 'auxclick' && event.button !== 1)) return;
      const url = new URL(anchor.href);
      if (globalThis.PerpAtlasDetail && url.origin === location.origin && url.pathname === location.pathname) {
        if (url.search !== location.search) globalThis.PerpAtlasDetail.replace(url.href);
        else location.replace(url.href);
        return;
      }
      if (!['https:', 'http:'].includes(url.protocol)) return;
      current?.remove();
      const box = document.createElement('div');
      current = box;
      box.className = 'panel-source';
      const field = document.createElement('input');
      field.readOnly = true;
      field.setAttribute('aria-label', tr('出典URL','Source URL'));
      field.value = url.href;
      const copy = document.createElement('button');
      copy.type = 'button';
      copy.textContent = tr('URLをコピー','Copy URL');
      copy.onclick = async e => {
        if (!e.isTrusted) return;
        field.select();
        try {
          await navigator.clipboard.writeText(field.value);
          copy.textContent = tr('コピーしました','Copied');
        } catch {
          copy.textContent = tr('選択したURLをコピーしてください','Copy selected URL');
          field.focus();
          field.select();
        }
      };
      const close = document.createElement('button');
      close.type = 'button';
      close.textContent = tr('閉じる','Close');
      close.onclick = () => { box.remove(); anchor.focus({preventScroll:true}); };
      box.addEventListener('keydown', e => {
        if (e.key === 'Escape') { e.preventDefault(); close.click(); }
      });
      box.append(field,copy,close);
      anchor.after(box);
      field.focus();
      field.select();
    }
    root.addEventListener('click', follow);
    root.addEventListener('auxclick', follow);
  }
  globalThis.PerpAtlasLinks = Object.freeze({install});
})();
