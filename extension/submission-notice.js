// Read only new, visible result notices for one explicitly selected plan.
// Never wrap network, exchange or wallet methods. Page text is untrusted.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? (ja=>ja);
  const notices = '[role="alert"],[role="status"],[data-sonner-toast],.Toastify__toast';
  const explorer = /^https:\/\/(?:solscan\.io|explorer\.solana\.com)\/tx\/([1-9A-HJ-NP-Za-km-z]{64,88})$/;
  const modal = 'dialog[open],[role="dialog"],[role="alertdialog"],[aria-modal="true"]';
  const visible = el=>el.isConnected && !el.closest('[hidden],[inert],[aria-hidden=true]') &&
    el.checkVisibility({checkOpacity:true,checkVisibilityCSS:true}) && el.getClientRects().length;
  function results(node,venue) {
    const text=node.innerText?.trim() ?? '';
    if (text.length>500 || !/(?:\border\b|\btransaction\b|注文|トランザクション)/i.test(text) ||
        !/(?:\b(?:submitted|placed|accepted|filled|confirmed|rejected|successful)\b|発注|送信|成立|受付|受理|拒否|約定|確定)/i.test(text)) return [];
    if (venue==='pacifica') return [...text.matchAll(/(?:\border\s*ID|注文(?:ID|番号))\s*[:：#]?\s*([1-9]\d{0,19})(?![\w.,-])/gi)].map(m=>m[1]);
    const ids=[...node.querySelectorAll('a[href]')].filter(visible).map(a=>explorer.exec(a.href)?.[1]).filter(Boolean);
    if (venue==='phoenix') ids.push(...[...text.matchAll(/\border:\d{1,16}(?:\/\d{1,10}){3}(?![\w/])/g)].map(m=>m[0]));
    return ids;
  }
  function watch({venue,id,token,validUntil,active,send,isEntry,onStatus}) {
    const life=new AbortController();
    const listener={capture:true,signal:life.signal};
    const held=tr('照合を保留しました。保存した計画から手動で確認できます。','Match on hold. Check the saved plan manually.');
    let observer,timer,settle,activatedAt,seenAt,firstButton,seen,checking=false;
    function end(message=held,abort=true) {
      if (life.signal.aborted) return;
      life.abort();
      observer?.disconnect();
      clearTimeout(timer);
      clearTimeout(settle);
      if (abort) void send('live-result-abort',{id,token}).catch(()=>{});
      onStatus(message,false);
    }
    function current() {
      return !life.signal.aborted && active() && !document.hidden;
    }
    function inspect() {
      if (!current() || [...document.querySelectorAll(modal)].some(visible)) return end();
      for (const node of document.querySelectorAll(notices)) {
        if (existing.has(node) || !visible(node)) continue;
        for (const value of results(node,venue)) {
          if (seen && seen!==value) return end();
          if (!seen) {
            seen=value;
            seenAt=Date.now();
            // Coalesce multi-result renders; a second ID while reading also
            // invalidates this authorization in the worker.
            settle=setTimeout(verify,1000);
          }
        }
      }
    }
    async function verify() {
      inspect();
      if (!current() || checking) return;
      checking=true;
      onStatus(tr('送信結果を照合中…','Checking submission…'),true);
      const r=await send('live-result',{id,token,value:seen,activatedAt,seenAt}).catch(()=>null);
      if (current()) end(r?.ok ? tr('送信結果を登録しました。成立状況は保存した計画で確認できます。',
        'Result registered. Check the saved plan for fills.') : held,false);
    }
    const existing=new WeakSet();
    function capture(event) {
      if (!event.isTrusted) return;
      if (!current()) return end();
      const origin=event.composedPath()[0];
      if (activatedAt && event.type==='submit' && event.submitter===firstButton && event.target===firstButton?.form) {
        firstButton=null;
        return;
      }
      if (!globalThis.PerpAtlasAccountSnapshot.nativeAction(venue,event)) return;
      const button=origin?.closest?.('button');
      if (event.type!=='click' || activatedAt || !button || event.defaultPrevented || !isEntry(button)) return end();
      activatedAt=Date.now();
      if (activatedAt>=validUntil) return end();
      firstButton=button;
      setTimeout(()=>{firstButton=null;},0);
      document.querySelectorAll(notices).forEach(n=>existing.add(n));
      clearTimeout(timer);
      timer=setTimeout(()=>end(),90000);
      observer=new MutationObserver(inspect);
      observer.observe(document.body,{childList:true,subtree:true,characterData:true,attributes:true,attributeFilter:['href','role','hidden']});
      onStatus(tr('この注文の送信結果を待っています。','Waiting for this order’s submission result.'),true);
    }
    timer=setTimeout(()=>end(),Math.max(0,validUntil-Date.now()));
    for (const type of ['click','submit']) window.addEventListener(type,capture,listener);
    window.addEventListener('pagehide',()=>end(),listener);
    document.addEventListener('visibilitychange',()=>{if (document.hidden) end();},listener);
    onStatus(tr('次の注文ボタン操作だけを照合します。計画の有効期限まで待機中です。',
      'Waiting for one order button activation before this plan expires.'),true);
    return ()=>end();
  }
  globalThis.PerpAtlasSubmission=Object.freeze({watch});
})();
