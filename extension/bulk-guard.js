// Serialized into the venue's MAIN world. Inspect only public order/risk render
// fields and compare callbacks by identity; never invoke a venue callback.
export function installBulkGuardIdentity(expectedAccount, channel, path, until, position) {
  if (location.origin !== 'https://app.bulk.trade' || path !== '/trade/SOL-USD' || location.pathname !== path ||
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(expectedAccount) || !/^[a-zA-Z0-9-]{8,100}$/.test(channel) ||
      !Number.isSafeInteger(until) || until <= Date.now() || until - Date.now() > 60_000) return false;
  const labels = { long: ['Buy / Long', '買い / ロング'], short: ['Sell / Short', '売り / ショート'] };
  const seen = (el) => el?.isConnected && el.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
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
  function readTicket(buy, sell, scope) {
    // #orderForm -> tabs -> market/limit component -> buy/sell pair, as
    // rendered by BULK. A ghost-mode warning or stale render has a different handler.
    const buyClick = reactField(buy, '__reactProps$')?.onClick;
    const sellClick = reactField(sell, '__reactProps$')?.onClick;
    if (typeof buyClick !== 'function' || typeof sellClick !== 'function' || buyClick === sellClick) return null;
    let fiber = committed(reactField(buy, '__reactFiber$')), order, tab;
    for (let depth = 0; fiber && depth < 60 && fiber.stateNode !== scope; depth++, fiber = fiber.return) {
      const p = fiber.memoizedProps;
      if (p?.symbol === 'SOL-USD' && p.baseSymbol === 'SOL' && p.onBuy === buyClick && p.onSell === sellClick &&
          p.isMobileView === false && p.authenticated === true && p.reduceOnly === false &&
          p.tpslEnabled === false && p.isLoading === false) order = p;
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
      if (risk.crossAccountRisk.owner !== expectedAccount || risk.accountRisk.owner !== expectedAccount) return null;
      const stack = [fiber.child];
      let modal;
      for (let i = 0; stack.length && i < 2000; i++) {
        const node = stack.pop();
        if (!node) continue;
        const props = node.memoizedProps;
        if (props?.instrumentId === 'SOL-USD' && Object.hasOwn(props, 'subaccountAddress') &&
            Object.hasOwn(props, 'isOrderConfirmationOpen') && Object.hasOwn(props, 'pendingOrder')) {
          if (modal) return null;
          modal = props;
        }
        if (node.child) stack.push(node.child);
        if (node.sibling) stack.push(node.sibling);
      }
      if (stack.length || !modal || modal.subaccountAddress !== null || modal.pendingOrder != null ||
          modal.isOrderConfirmationOpen !== false) return null;
      return { order, risk: risk.crossAccountRisk, tab };
    }
    return null;
  }
  function matches(detail) {
    if (location.pathname !== path || location.search || location.hash || Date.now() >= until) return false;
    const scope = single([...document.querySelectorAll('#orderForm')].filter(seen));
    if (!scope || scope.closest('dialog,[role="dialog"]')) return false;
    const buttons = [...scope.querySelectorAll('button')].filter(seen);
    const buy = single(buttons.filter((b) => labels.long.includes(b.innerText.trim())));
    const sell = single(buttons.filter((b) => labels.short.includes(b.innerText.trim())));
    if (!buy || !sell || buy.form || sell.form) return false;
    const binding = readTicket(buy, sell, scope);
    if (!binding) return false;
    if (detail == null) return true;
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
    const net = Object.hasOwn(risk.positions, 'SOL-USD') ? risk.positions['SOL-USD']?.quantity : 0;
    if (!Number.isFinite(net) || net !== Number(position)) return false;
    // For opposite-side orders the venue rounds the requested size to its lot.
    // Let all those orders pass, including any which might only reduce the position.
    return net === 0 || (net > 0) === (request.side === 'long') ? binding.tab : false;
  }
  const name = 'perp-atlas-bulk-wallet-' + channel;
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
  setTimeout(() => window.removeEventListener(name, listener), Math.max(0, until - Date.now()));
  return true;
}
