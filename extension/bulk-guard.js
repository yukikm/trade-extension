// Serialized into the venue's MAIN world. Inspect only public order/risk render
// fields and compare callbacks by identity; never invoke a venue callback.
export function installBulkGuardIdentity(expectedAccount, channel, path, until, position, symbol = 'SOL', accountProbe, oppositeUntil) {
  const read = accountProbe === 'read';
  const instrument = symbol + '-USD';
  // Only history discovery receives a canonical ticker from history-market.js.
  // Orders, snapshots and guard checks require exact native ticker casing.
  const ticker = raw => read && typeof raw === 'string' ? raw.toUpperCase() : raw;
  if (location.origin !== 'https://app.bulk.trade' || (!read && (typeof symbol !== 'string' ||
      !/^(?=.{1,32}$)(?=.*[A-Z])[A-Z0-9]+(?:[._-][A-Z0-9]+)*$/.test(symbol) || /-(?:USD|USDC|USDT|PERP)$/.test(symbol))) ||
      ticker(/^\/trade\/([^/]+)\/?$/.exec(path)?.[1]) !== instrument || location.pathname !== path ||
      (!read && (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(expectedAccount) || !/^[a-zA-Z0-9-]{8,100}$/.test(channel))) ||
      !Number.isSafeInteger(until) || until <= Date.now() || until - Date.now() > 60_000) return false;
  const labels = { long: ['Buy / Long', '買い / ロング'], short: ['Sell / Short', '売り / ショート'] };
  const seen = (el) => el?.isConnected && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    (!read || !el.closest('[hidden],[inert],[aria-hidden="true"]'));
  const single = (list) => list.length === 1 ? list[0] : null;
  function reactField(el, prefix) {
    const key = single(Object.getOwnPropertyNames(el).filter((k) => k.startsWith(prefix)));
    return key ? el[key] : null;
  }
  function committed(fiber) {
    for (const candidate of [fiber, fiber?.alternate]) {
      let root = candidate;
      for (let depth = 0; root?.return && depth < 200; depth++) root = root.return;
      if (root?.stateNode?.current === root) return candidate;
    }
    return null;
  }
  function readTicket(buy, sell, scope, loading = false) {
    // #orderForm -> tabs -> market/limit component -> buy/sell pair, as
    // rendered by BULK. A ghost-mode warning or stale render has a different handler.
    const buyClick = reactField(buy, '__reactProps$')?.onClick;
    const sellClick = reactField(sell, '__reactProps$')?.onClick;
    if (typeof buyClick !== 'function' || typeof sellClick !== 'function' || buyClick === sellClick) return null;
    let fiber = committed(reactField(buy, '__reactFiber$')), order, tab;
    for (let depth = 0; fiber && depth < 60 && fiber.stateNode !== scope; depth++, fiber = fiber.return) {
      const p = fiber.memoizedProps;
      if (ticker(p?.symbol) === instrument && ticker(p.baseSymbol) === symbol && p.onBuy === buyClick && p.onSell === sellClick &&
          p.isMobileView === false && p.authenticated === true && p.reduceOnly === false &&
          p.tpslEnabled === false && p.isLoading === loading) order = p;
      if (order && p?.activeTab && Array.isArray(p.tabs)) tab = p.activeTab;
      if (!order || !['market', 'limit'].includes(tab) || !fiber.memoizedState) continue;
      // The same render computes crossAccountRisk.owner from getPrimaryWalletAddress().
      // Read only the public risk summary, then check the subaccount used by the
      // sibling confirmation component in THIS ticket, even while the dialog is closed.
      let risk;
      for (let hook = fiber.memoizedState, i = 0; hook && i < 600; hook = hook.next, i++) {
        const value = Array.isArray(hook.memoizedState) && hook.memoizedState[0];
        if (value?.crossAccountRisk && value.accountRisk && value.isolatedPro === false) {
          if (risk) return null;
          risk = value;
        }
      }
      if (!risk) continue;
      const owner = risk.crossAccountRisk.owner;
      if (risk.accountRisk.owner !== owner || (read ? typeof owner !== 'string' ||
          !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner) : owner !== expectedAccount)) return null;
      const stack = [fiber.child];
      let modal;
      for (let i = 0; stack.length && i < 2000; i++) {
        const node = stack.pop();
        if (!node) continue;
        const props = node.memoizedProps;
        if (ticker(props?.instrumentId) === instrument && Object.hasOwn(props, 'subaccountAddress') &&
            Object.hasOwn(props, 'isOrderConfirmationOpen') && Object.hasOwn(props, 'pendingOrder')) {
          if (modal) return null;
          modal = props;
        }
        if (node.child) stack.push(node.child);
        if (node.sibling) stack.push(node.sibling);
      }
      if (stack.length || !modal || modal.subaccountAddress !== null || modal.pendingOrder != null ||
          modal.isOrderConfirmationOpen !== false) return null;
      return { order, risk: risk.crossAccountRisk, owner, tab };
    }
    return null;
  }
  // Read the existing trading connection from the ticket's committed provider.
  // Never wrap a callback, intercept outgoing traffic, or touch signing data.
  function connection(scope) {
    let node = committed(reactField(scope, '__reactFiber$')), manager;
    for (let i = 0; node && i < 150; i++, node = node.return) {
      const value = node.memoizedProps?.value;
      if (!value?.tradingManager) continue;
      if (manager && manager !== value.tradingManager) return null;
      manager = value.tradingManager;
    }
    if (manager?.connectionType !== 'trading' || manager.status !== 'open' ||
        manager.account !== expectedAccount || !(manager.ws instanceof WebSocket) ||
        manager.ws.readyState !== WebSocket.OPEN ||
        !/^wss:\/\/mainnet-ws1\.bulk\.trade\/(?:ws)?$/.test(manager.ws.url)) return null;
    return manager;
  }
  function observe({ scope, buy, sell, tab, quantity, price }) {
    // The regular limit component renders its price as a decimal string.
    // Never substitute a quote or the user's hypothetical entry price.
    const limitPrice = tab === 'limit' && typeof price === 'string'
      ? price.replaceAll(',', '').replace(/^\./, '0.').replace(/\.$/, '') : undefined;
    if (tab === 'limit' && !/^\d+(?:\.\d+)?$/.test(limitPrice)) return;
    const manager = connection(scope);
    if (!manager || !Number.isSafeInteger(manager.postId) || manager.postId < 0 || !Number.isSafeInteger(manager.postId + 1) ||
        Object.keys(manager.postResolvers).length) return;
    const socket = manager.ws, id = manager.postId, start = Date.now();
    const lifetime = new AbortController(), signal = lifetime.signal;
    const stop = () => lifetime.abort();
    // The direct ticket allocates a single post ID during activation. A later
    // modal, another click, a changed connection or an unrelated post cannot
    // extend this window or donate an ID to the original click.
    let pending;
    const current = () => {
      if (location.pathname !== path || location.search || location.hash ||
          Date.now() < start || Date.now() - start >= 15000 || manager.ws !== socket ||
          manager.postId !== id + 1 || connection(scope) !== manager || !seen(scope) ||
          !scope.contains(buy) || !scope.contains(sell) || !seen(buy) || !seen(sell)) return false;
      const resolver = manager.postResolvers[id];
      if (!Number.isSafeInteger(resolver?.sentAt) || resolver.sentAt < start || resolver.sentAt > Date.now() ||
          Object.keys(manager.postResolvers).length !== 1 || (pending && pending !== resolver)) return false;
      pending = resolver;
      const active = readTicket(buy, sell, scope, true);
      return active?.tab === tab && active.order.sizeUnit === 'BASE' && active.order.size === quantity &&
        (tab !== 'limit' || active.order.price === price);
    };
    setTimeout(() => {
      try { if (!current()) stop(); } catch { stop(); }
    }, 0);
    const timer = setTimeout(stop, 15000);
    signal.addEventListener('abort', () => clearTimeout(timer), { once: true });
    for (const type of ['click', 'submit', 'pagehide', 'popstate'])
      window.addEventListener(type, stop, { capture: true, signal });
    socket.addEventListener('close', stop, { signal });
    socket.addEventListener('message', event => {
      try {
        if (!event.isTrusted || typeof event.data !== 'string' || event.data.length > 8192) return;
        // Keep the exact decimal tokens. A rounded size must never turn a
        // partial execution into a complete one.
        const frame = JSON.parse(event.data, (key, value, context) => {
          if (typeof value !== 'number') return value;
          if (key === 'id' && context?.source !== String(value)) return null;
          return ['totalSz', 'filledSz', 'remainingSz', 'vwap', 'avgPx'].includes(key)
            ? context?.source ?? null : value;
        });
        if (frame?.type !== 'post') return;
        stop();
        if (frame.id !== id || !current()) return;
        const action = frame.data;
        const payload = action?.payload, rows = payload?.response?.data?.statuses;
        if (action?.type !== 'action' || payload?.status !== 'ok' || payload.response?.type !== 'order' ||
            !Array.isArray(rows) || rows.length !== 1 || Object.keys(rows[0]).length !== 1) return;
        const [status] = Object.keys(rows[0]), row = rows[0][status];
        if (!['resting', 'working', 'filled', 'partiallyFilled'].includes(status) ||
            typeof row?.oid !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(row.oid)) return;
        const detail = JSON.stringify({ orderId: row.oid, status, limitPrice, submittedAt: pending.sentAt,
          filled: status === 'working' ? row.filledSz : row.totalSz,
          remaining: row.remainingSz, price: status === 'working' ? row.vwap : row.avgPx });
        if (detail.length <= 400) window.dispatchEvent(new CustomEvent(name + '-receipt', { detail }));
      } catch { stop(); }
    }, { capture: true, signal });
  }
  let candidate;
  function matches(detail) {
    candidate = null;
    if (location.pathname !== path || location.search || location.hash || Date.now() >= until) return false;
    const scope = single([...document.querySelectorAll('#orderForm')].filter(seen));
    if (!scope || scope.closest('dialog,[role="dialog"]')) return false;
    const buttons = [...scope.querySelectorAll('button')].filter(seen);
    const buy = single(buttons.filter((b) => labels.long.includes(b.innerText.trim())));
    const sell = single(buttons.filter((b) => labels.short.includes(b.innerText.trim())));
    if (!buy || !sell || buy.form || sell.form) return false;
    const binding = readTicket(buy, sell, scope);
    if (!binding) return false;
    if (read) return binding.owner;
    if (detail == null) return true;
    // During an opted-in position observation, expose only whether the
    // verified ticket is a market order. A limit tab can use the same fields.
    if (accountProbe === 'watch' && detail === 'assessment-market') return binding.tab === 'market';
    if (typeof detail !== 'string' || detail.length > 120) return false;
    const request = JSON.parse(detail);
    const { order, risk } = binding;
    const nativeSize = typeof order.size === 'string'
      ? order.size.replaceAll(',', '').replace(/^\./, '0.').replace(/\.$/, '') : null;
    if (!['long', 'short'].includes(request?.side) || typeof request.quantity !== 'string' ||
        !/^\d+(?:\.\d+)?$/.test(request.quantity) || order.sizeUnit !== 'BASE' ||
        nativeSize !== request.quantity ||
        !(Number(request.quantity) > 0) || !(Number(order.availableMargin) > 0)) return false;
    if (request.side === 'long' ? buy.disabled || order.isBuyMarginInsufficient !== false :
        sell.disabled || order.isSellMarginInsufficient !== false) return false;
    if (typeof position !== 'string' || !/^-?\d+(?:\.\d+)?$/.test(position) ||
        !risk.positions || typeof risk.positions !== 'object' || Array.isArray(risk.positions)) return false;
    const net = Object.hasOwn(risk.positions, instrument) ? risk.positions[instrument]?.quantity : 0;
    if (!Number.isFinite(net) || net !== Number(position)) return false;
    if (net !== 0 && (net > 0) !== (request.side === 'long')) {
      // The public risk panel uses Numbers. Require its displayed value to
      // agree with the exact API quantity before classifying an opposite order.
      const normalized = position.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');
      if (!Number.isSafeInteger(oppositeUntil) || Date.now() >= oppositeUntil ||
          String(net) !== normalized || String(Number(nativeSize)) !== nativeSize.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')) return false;
    }
    // A status refresh only checks eligibility. It must never prepare a
    // receipt observer or report an order type as if a button was clicked.
    if (request.preview === true) return true;
    candidate = { scope, buy, sell, tab: binding.tab, quantity: order.size, price: order.price };
    return binding.tab;
  }
  // Discovery is a single read. It never installs order or receipt listeners.
  if (read) return matches(null);
  const name = 'perp-atlas-bulk-wallet-' + channel;
  if (accountProbe) {
    if (!matches(null)) return false;
    if (accountProbe === 'watch') {
      const verify = event => {
        if (event.target === window && (event.detail == null || event.detail === 'assessment-market') &&
            matches(event.detail)) event.preventDefault();
      };
      window.addEventListener(name, verify);
      setTimeout(() => window.removeEventListener(name, verify), Math.max(0, until - Date.now()));
    }
    return true;
  }
  const listener = (event) => {
    try {
      if (!event.cancelable) return;
      const result = matches(event.detail);
      if (!result) return;
      event.preventDefault();
      // Report only the public ticket type, never the wallet or order body.
      if (typeof result === 'string') window.dispatchEvent(new CustomEvent(name + '-type', { detail: result }));
    } catch { /* fail open */ }
  };
  window.addEventListener(name, listener);
  const watch = () => {
    const ticket = candidate;
    candidate = null;
    try { if (ticket && Date.now() < until) observe(ticket); } catch { /* manual matching remains available */ }
  };
  window.addEventListener(name + '-watch', watch, { once: true });
  setTimeout(() => {
    window.removeEventListener(name, listener);
    window.removeEventListener(name + '-watch', watch);
  }, Math.max(0, until - Date.now()));
  return true;
}
