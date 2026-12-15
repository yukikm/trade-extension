// The consent and selected hedge leg belong to this isolated order document.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  // These hints only invalidate stale observations. They cannot certify a
  // final submission, stop an order, or identify an account or a receipt.
  const tickets = {
    pacifica: '#placeorder-section',
    bulk: '#orderForm',
    phoenix: '[role="tabpanel"][id$="-content-orderEntry"][data-state="active"]',
    gmtrade: '.tradeBox-exchangeForm',
  };
  function nativeAction(venue, event) {
    if (!event.isTrusted) return;
    const form = event.type === 'submit' && event.target instanceof HTMLFormElement ? event.target : null;
    const origin = form ? event.submitter : event.composedPath()[0];
    const button = origin?.closest?.('button,[role="button"],input[type="submit"]');
    const dialog = (form || button)?.closest('dialog,[role="dialog"],[role="alertdialog"]');
    const dialogName = dialog && (dialog.getAttribute('aria-label') ||
      (dialog.getAttribute('aria-labelledby') || '').split(/\s+/).map(id =>
        document.getElementById(id)?.textContent).filter(Boolean).join(' ') ||
      dialog.querySelector('h1,h2,h3,[role="heading"]')?.textContent || '');
    const edit = dialogName && /(?:modify|replace|edit|amend|update).*order|注文.*(?:変更|訂正|置換)/i.test(dialogName);
    const trade = dialogName && (edit ||
      /(?:place|cancel|close|confirm).*(?:order|position|long|short)|注文|建玉|決済/i.test(dialogName));
    const selector = tickets[venue];
    // The form identifies a possible change even if the venue relabels
    // its submitter or Enter submits without one. Do not infer finality.
    if (form) {
      if ((origin?.hasAttribute('formmethod') ? origin.formMethod : form.method) === 'dialog') return;
      if (trade) return edit ? 'replace' : 'confirm';
      if (!dialog && (selector ? form.closest(selector) || form.querySelector(selector) :
          venue === 'jupiter' && form.querySelector('input[aria-label="Collateral amount"]') &&
          form.querySelector('[role="radiogroup"][aria-label="Trade side"]'))) return 'ticket';
    }
    if (!button || button.matches(':disabled,[aria-disabled="true"],[aria-pressed],[aria-haspopup]') ||
        button.closest('[role="radio"],[role="tab"],[role="tablist"],[role="switch"],[data-segmented-control]')) return;
    const label = (button.getAttribute('aria-label') || button.innerText || button.value || '').trim().replace(/\s+/g, ' ');
    // A bare Close, Cancel or Dismiss inside a portal can simply close it.
    if (/^(?:Close (?:Position|(?:Long|Short)(?: Position)?)|(?:建玉|ポジション|ロング|ショート)(?:を)?決済)$/i.test(label)) return 'close';
    if (/^(?:(?:Modify|Replace|Update) (?:Limit |Stop )?Order|注文(?:を|の)?(?:変更|訂正|置換))$/i.test(label) ||
        (edit && /^(?:Save(?: changes)?|Modify|Replace|Update|変更|保存)$/i.test(label))) return 'replace';
    if (/^(?:Cancel (?:all(?: orders)?|(?:this )?order)|Confirm cancellation|注文(?:を|の)?(?:取消|キャンセル)|全注文取消|すべての注文をキャンセル)$/i.test(label))
      return 'cancel';
    if (trade && /^(?:Confirm|Yes|確定|確認)$/i.test(label)) return edit ? 'replace' : 'confirm';
    if (/^(?:Confirm order|注文(?:を|の)?確定)$/i.test(label)) return 'confirm';
    if (/^(?:Cancel|Modify|Replace)$/i.test(label) && !dialog) {
      const row = button.closest('tr,[role="row"]');
      const table = row?.closest('table,[role="table"],[role="grid"]');
      if (table && [...table.querySelectorAll('th,[role="columnheader"]')].some(
        cell => /^(?:Order (?:ID|type|price)|Filled|Remaining|注文番号|未約定数量)$/i.test(cell.innerText.trim())))
        return /^Cancel$/i.test(label) ? 'cancel' : 'replace';
    }
    if (dialog) return;
    if (venue === 'jupiter') {
      const inputs = [...document.querySelectorAll('input[aria-label="Collateral amount"]')];
      if (inputs.some(input => globalThis.PerpAtlasJupiter?.isTicketAction(input, button))) return 'ticket';
    } else if (selector && button.closest(selector) && (
      venue === 'gmtrade' ? button.matches('button[data-qa="confirm-trade-button"]') :
      venue === 'phoenix' ? label === 'Place Order' :
      venue === 'pacifica' ? button.matches('div.flex > button.flex-1') && /^(?:Long \/ Buy|Short \/ Sell)$/.test(label) :
      /^(?:Buy \/ Long|Sell \/ Short|買い \/ ロング|売り \/ ショート)$/.test(label))) return 'ticket';
  }
  // Listen even after the panel is dismissed. An order can change another
  // tab's active observation without this tab ever looking up an address.
  function observeNativeActions(venue, changed) {
    function capture(event) {
      if (nativeAction(venue,event)) changed();
    }
    // The guard at window capture records the verified pre-action draft first.
    // Invalidate at document capture before the native button receives the event.
    for (const type of ['click', 'submit']) document.addEventListener(type, capture, true);
  }
  function ticketMarketMatches(venue, symbol) {
    if (venue === 'pacifica') return globalThis.PerpAtlasDirection?.pacificaMarket()?.symbol === symbol;
    if (venue === 'jupiter') return globalThis.PerpAtlasJupiter?.ticketMarketMatches(symbol) === true;
    return true;
  }
  function mount({ change, venue, symbol, active, panelOpen = () => true, send, onChange = () => {}, getOrder = () => null }) {
    const el = (tag, text) => {
      const node = document.createElement(tag);
      if (text) node.textContent = text;
      return node;
    };
    const root = el('fieldset'), account = el('input'), enable = el('button'), stop = el('button');
    const status = el('p'), rows = el('div'), leg = el('select');
    const label = el('label', tr('注文口座の公開アドレス', 'Public address on the order ticket'));
    account.autocomplete = 'off';
    account.spellcheck = false;
    account.maxLength = 44;
    label.append(account);
    enable.type = stop.type = 'button';
    enable.textContent = tr('このタブで自動取得', 'Track in this tab');
    stop.textContent = tr('取得を停止', 'Stop tracking');
    stop.hidden = true;
    status.setAttribute('role', 'status');
    leg.setAttribute('aria-label', tr('試算に使う建玉', 'Position for the estimate'));
    root.append(el('legend', tr('建玉と未約定注文', 'Positions and open orders')), label,
      el('small', venue === 'gmtrade'
        ? tr('有効にすると、このアドレスと選択市場をSolana RPCで照会します。', 'Enabling looks up this address and market through Solana RPC.')
        : tr('有効にすると、このアドレスで取引所の公開APIを定期照会します。', 'Enabling periodically looks up this address on the exchange’s public API.')),
      enable, stop, status, rows, leg);
    leg.hidden = true;
    const lookup = el('details');
    lookup.id = 'change-account';
    lookup.append(el('summary', tr('口座から保有分を読み込む', 'Fill from your account')), root);
    change.root.append(lookup);
    let generation = 0, consent = null, accountGeneration, snapshot, channel, timer, watch, preferred = 'auto';
    const selected = () => consent && account.value.trim() === consent && active() && panelOpen() && !document.hidden &&
      change.root.isConnected && change.root.open && lookup.open;
    function ticketMatches() {
      if (!selected() || !snapshot || !ticketMarketMatches(venue, symbol) || Date.now() >= snapshot.validUntil || Date.now() < snapshot.fetchedAt) return false;
      if (venue === 'pacifica') return globalThis.PerpAtlasGuard?.pacificaAccount() === consent;
      return !window.dispatchEvent(new Event('perp-atlas-' + venue + '-wallet-' + channel, { cancelable: true }));
    }
    const cap = venue === 'pacifica' && globalThis.PerpAtlasPositionCapUI?.mount({
      root, symbol, order:getOrder, read:() => ticketMatches() ? snapshot : null,
    });
    function clearData() {
      cap?.invalidate?.();
      snapshot = channel = null;
      clearInterval(watch);
      rows.replaceChildren();
      leg.hidden = true;
      leg.replaceChildren();
      change.setHolding(null);
      onChange();
    }
    function halt(message, notify = true) {
      const wasTracking = consent !== null;
      generation++;
      consent = null;
      cap?.reset?.();
      accountGeneration = undefined;
      preferred = 'auto';
      clearTimeout(timer);
      clearData();
      enable.disabled = false;
      stop.hidden = true;
      status.textContent = message;
      if (notify && wasTracking) void send('live-account-stop').catch(() => {});
    }
    function applyLeg() {
      if (!ticketMatches()) return change.setHolding(null);
      const position = snapshot.positions.find(row => row.id === leg.value);
      const usable = position?.unit === symbol && ['USD', 'USDC'].includes(position.basisQuote) &&
        globalThis.PerpAtlasOrderDecision.decimal(position.basis) > 0n;
      change.setHolding(usable ? position : null);
      onChange();
      if (position && !usable) status.textContent = tr(
        '取得済み。原資産数量・建値・建値通貨を確認できる建玉で試算できます。',
        'Retrieved. The estimate requires base quantity and a verified entry price and currency.');
    }
    function privateRow(label, value) {
      const row = el('div', label + ' · '), amount = el('span');
      amount.className = 'private-amount';
      amount.setAttribute('role', 'img');
      amount.setAttribute('aria-label', value);
      row.append(amount);
      rows.append(row);
    }
    function display() {
      rows.replaceChildren();
      leg.replaceChildren(new Option(tr('手入力の仮定', 'Manual assumption'), ''));
      const s = snapshot;
      status.textContent = (s.mode === 'net' ? tr('片建て', 'Net') : tr('両建て', 'Hedge')) + ' · ' +
        tr('建玉 ', 'Positions ') + s.positions.length + tr(' 件、未約定 ', ', open orders ') + s.orders.length +
        ' · ' + new Date(s.fetchedAt).toISOString() + ' · ' + s.source;
      privateRow(tr('口座・サブ口座・市場', 'Account, subaccount and market'),
        [s.account, s.subaccount, s.marketId].join(' / '));
      const update = row => (Number.isSafeInteger(row.placedAt)
        ? tr('発注時刻 ', 'Placed ') + new Date(row.placedAt).toISOString() + ' · ' : '') + tr('更新順 ', 'Sequence ') + (row.sequence ?? '—') +
        ' · ' + (Number.isSafeInteger(row.updatedAt) ? new Date(row.updatedAt).toISOString() : tr('更新時刻未収録', 'Update time unavailable'));
      for (const [i, row] of s.positions.entries()) {
        privateRow(tr('建玉 ', 'Position ') + (i + 1), [row.side, row.quantity, row.unit,
          row.basis ?? '—', row.basisQuote ?? '', row.id, update(row)].join(' '));
        leg.add(new Option(tr('建玉 ', 'Position ') + (i + 1) + ' · ' + row.side, row.id));
      }
      for (const [i, row] of s.orders.entries())
        privateRow(tr('未約定 ', 'Open order ') + (i + 1), [row.side, row.remaining, row.unit, row.id, update(row)].join(' '));
      leg.hidden = !s.positions.length;
      leg.value = preferred === 'auto' && s.mode === 'net' && s.positions.length === 1 ? s.positions[0].id :
        preferred === 'auto' ? '' : preferred;
      applyLeg();
    }
    async function refresh() {
      const own = ++generation;
      if (!selected()) return halt(tr('取得を停止しました。', 'Tracking stopped.'));
      try {
        const result = await send('live-account-snapshot', { account: consent, subaccount: 0, pdaIndex: 0,
          ...(accountGeneration !== undefined && {accountGeneration}) });
        if (own !== generation) return;
        clearData();
        if (!selected()) return halt(tr('口座または画面が変わりました。', 'The account or page changed.'));
        const s = result?.snapshot;
        if (!result?.ok || s?.account !== consent || s?.venue !== venue || s?.symbol !== symbol ||
            s.subaccount !== 0 || s.pdaIndex !== 0 || !s.complete || !Array.isArray(s.positions) || !Array.isArray(s.orders))
          return halt(tr('取得保留 · ', 'Unavailable · ') + (s?.reason ?? result?.error ?? 'incomplete'));
        accountGeneration = result.accountGeneration ?? null;
        snapshot = s;
        channel = result.identityChannel;
        if (!ticketMatches()) return halt(tr('注文口座を再確認してください。', 'Recheck the account on the order ticket.'));
        display();
        cap?.refresh?.();
        let wasMarket = bulkMarketOrder();
        watch = setInterval(() => {
          if (!ticketMatches()) {
            const expired = snapshot && Date.now() >= snapshot.validUntil;
            clearData();
            if (expired) status.textContent = tr('鮮度期限に達しました。再照会中…', 'Snapshot expired. Refreshing…');
            else halt(tr('注文口座または市場が変わりました。', 'The order account or market changed.'));
          } else if (cap) cap.refresh();
          else if (venue === 'bulk') {
            const market = bulkMarketOrder();
            if (market !== wasMarket) { wasMarket = market; onChange(); }
          }
        }, 200);
        timer = setTimeout(refresh, Math.max(0, s.validUntil - Date.now()));
      } catch {
        if (own === generation) halt(tr('口座照会に失敗しました。', 'Account lookup failed.'));
      }
    }
    enable.onclick = async event => {
      if (!event.isTrusted || !active() || enable.disabled) return;
      const address = account.value.trim() || (venue === 'pacifica' && globalThis.PerpAtlasGuard?.pacificaAccount());
      if (!globalThis.PerpAtlasOrderDecision.validPublicKey(address)) {
        status.textContent = tr('注文口座の完全な公開アドレスを入力してください。', 'Enter the full public address on the order ticket.');
        return;
      }
      account.value = consent = address;
      change.setScreen(null);
      enable.disabled = true;
      stop.hidden = false;
      status.textContent = tr('注文口座と市場を照合中…', 'Checking the order account and market…');
      const own = ++generation;
      if (venue === 'gmtrade') {
        const grant = await send('live-account-permission').catch(() => null);
        if (generation !== own) return;
        if (!grant?.ok) return halt(tr('Solana RPCの参照権限が必要です。', 'Solana RPC permission is required.'));
      }
      void refresh();
    };
    stop.onclick = () => halt(tr('取得を停止しました。', 'Tracking stopped.'));
    account.oninput = () => halt('');
    leg.onchange = () => { preferred = leg.value; applyLeg(); };
    const lifetime = new AbortController();
    const listener = { signal: lifetime.signal };
    const pause = () => { if (consent && !selected()) halt(tr('取得を停止しました。', 'Tracking stopped.')); };
    change.root.addEventListener('toggle', pause, listener);
    lookup.addEventListener('toggle', pause, listener);
    document.addEventListener('visibilitychange', pause, listener);
    function afterOrder() {
      if (consent) halt(tr('注文操作後のため再取得してください。', 'Refresh after the order action.'));
    }
    function eraseAccount(erased) {
      if (erased !== consent && erased !== account.value.trim()) return;
      halt('');
      account.value = '';
    }
    const invalidate = m => {
      if (consent && m.venue === venue && (m.type === 'snapshot-invalidated' ||
          (m.type === 'guard-invalidated' && m.account === consent))) afterOrder();
    };
    chrome.runtime.onMessage.addListener(invalidate);
    function observation() {
      if (!ticketMatches() || (preferred === '' && snapshot.positions.length)) return null;
      return {account:consent,generation:accountGeneration,fetchedAt:snapshot.fetchedAt,selectedId:leg.value || null};
    }
    function bulkMarketOrder() {
      return venue === 'bulk' && ticketMatches() && !window.dispatchEvent(new CustomEvent(
        'perp-atlas-bulk-wallet-' + channel, { detail:'assessment-market', cancelable:true }));
    }
    return { observation, tracking:() => !!consent, bulkMarketOrder, eraseAccount, pause, afterOrder, orderChanged:cap?.refresh, destroy() { halt(''); lifetime.abort(); chrome.runtime.onMessage.removeListener(invalidate); } };

  }
  globalThis.PerpAtlasAccountSnapshot = Object.freeze({ mount, nativeAction, observeNativeActions, ticketMarketMatches });
})();
