// The consent and selected hedge leg belong to this isolated order document.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  function mount({ change, venue, symbol, active, send, onChange = () => {} }) {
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
    change.root.querySelector('summary').after(root);
    let generation = 0, consent = null, snapshot, channel, timer, watch, preferred = 'auto';
    const selected = () => consent && account.value.trim() === consent && active() && !document.hidden &&
      change.root.isConnected && change.root.open;
    function ticketMatches() {
      if (!selected() || !snapshot || Date.now() >= snapshot.validUntil || Date.now() < snapshot.fetchedAt) return false;
      if (venue === 'pacifica') return globalThis.PerpAtlasGuard?.pacificaAccount() === consent;
      return !window.dispatchEvent(new Event('perp-atlas-' + venue + '-wallet-' + channel, { cancelable: true }));
    }
    function clearData() {
      snapshot = channel = null;
      clearInterval(watch);
      rows.replaceChildren();
      leg.hidden = true;
      leg.replaceChildren();
      change.setHolding(null);
      onChange();
    }
    function halt(message, notify = true) {
      generation++;
      consent = null;
      preferred = 'auto';
      clearTimeout(timer);
      clearData();
      enable.disabled = false;
      stop.hidden = true;
      status.textContent = message;
      if (notify && active()) void send('live-account-stop').catch(() => {});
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
      const update = row => tr('更新順 ', 'Sequence ') + (row.sequence ?? '—') +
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
        const result = await send('live-account-snapshot', { account: consent, subaccount: 0, pdaIndex: 0 });
        if (own !== generation) return;
        clearData();
        if (!selected()) return halt(tr('口座または画面が変わりました。', 'The account or page changed.'));
        const s = result?.snapshot;
        if (!result?.ok || s?.account !== consent || s?.venue !== venue || s?.symbol !== symbol ||
            s.subaccount !== 0 || s.pdaIndex !== 0 || !s.complete || !Array.isArray(s.positions) || !Array.isArray(s.orders))
          return halt(tr('取得保留 · ', 'Unavailable · ') + (s?.reason ?? result?.error ?? 'incomplete'));
        snapshot = s;
        channel = result.identityChannel;
        if (!ticketMatches()) return halt(tr('注文口座を再確認してください。', 'Recheck the account on the order ticket.'));
        display();
        watch = setInterval(() => {
          if (!ticketMatches()) {
            const expired = snapshot && Date.now() >= snapshot.validUntil;
            clearData();
            if (expired) status.textContent = tr('鮮度期限に達しました。再照会中…', 'Snapshot expired. Refreshing…');
            else halt(tr('注文口座または市場が変わりました。', 'The order account or market changed.'));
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
    document.addEventListener('visibilitychange', pause, listener);
    const changed = () => {
      if (!consent) return;
      const address = consent;
      halt(tr('注文操作後のため再取得してください。', 'Refresh after the order action.'), false);
      void send('live-account-changed', { account: address, subaccount: 0, pdaIndex: 0 }).catch(() => {});
    };
    // The other tab can place or cancel an order while this read is in flight.
    const nativeAction = e => {
      if (!consent || !e.isTrusted) return;
      const native = e.target instanceof Element && e.target.closest('button,form');
      if (e.type === 'submit' || native) changed();
    };
    for (const type of ['click', 'submit']) window.addEventListener(type, nativeAction, { capture: true, signal: lifetime.signal });
    const invalidate = m => {
      if (consent && m.type === 'guard-invalidated' && m.venue === venue && m.account === consent)
        halt(tr('別タブで口座が更新されました。再取得してください。', 'The account changed in another tab. Refresh.'));
    };
    chrome.runtime.onMessage.addListener(invalidate);
    function observation() {
      if (!ticketMatches() || (preferred === '' && snapshot.positions.length)) return null;
      return {account:consent,fetchedAt:snapshot.fetchedAt,selectedId:leg.value || null};
    }
    return { observation, destroy() { halt('', false); lifetime.abort(); chrome.runtime.onMessage.removeListener(invalidate); } };
  }
  globalThis.PerpAtlasAccountSnapshot = Object.freeze({ mount });
})();
