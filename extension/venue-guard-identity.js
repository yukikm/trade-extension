// This function is serialized into one tab. Compare public data from
// the committed order button render. Never call a venue, wallet or store method.
export function installVenueGuardIdentity(account, channel, path, until, venue, pdaIndex, subaccount, symbol = 'SOL', accountProbe) {
  const phoenix = venue === 'phoenix';
  const read = accountProbe === 'read';
  const ticker = raw => read ? raw?.toUpperCase() : raw;
  if ((!read && (typeof symbol !== 'string' ||
      !/^(?=.{1,32}$)(?=.*[A-Z])[A-Z0-9]+(?:[._-][A-Z0-9]+)*$/.test(symbol) || /-(?:USD|USDC|USDT|PERP)$/.test(symbol))) ||
      !(phoenix ? location.origin === 'https://www.phoenix.trade' && ticker(/^\/([^/]+)\/?$/.exec(path)?.[1]) === symbol
      : venue === 'gmtrade' && location.origin === 'https://gmtrade.xyz' && ticker(/^\/trade\/([^/]+)\/?$/.exec(path)?.[1]) === symbol + '-USD') ||
      location.pathname !== path || pdaIndex !== 0 || subaccount !== 0 ||
      (!read && (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(account) || !/^[a-f0-9-]{36}$/.test(channel))) ||
      !Number.isSafeInteger(until) || until <= Date.now() || until > Date.now() + 6000) return false;

  const only = items => items.length === 1 ? items[0] : null;
  const visible = item => item.isConnected && !item.closest('[inert],[hidden],[aria-hidden="true"],dialog,[role="dialog"]') &&
    item.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && item.getClientRects().length;
  function currentButton(button) {
    const key = only(Object.getOwnPropertyNames(button).filter(k => k.startsWith('__reactFiber$')));
    const fiber = key && button[key];
    for (const node of [fiber, fiber?.alternate]) {
      if (node?.stateNode !== button || typeof node.memoizedProps?.onClick !== 'function') continue;
      let root = node;
      for (let i = 0; root.return && i < 320; i++) root = root.return;
      if (root.stateNode?.current === root) return node;
    }
    return null;
  }

  // A discovery read has no expected address. Both committed sources must
  // agree before we return the full address to the worker.
  function sameOwner(owner) {
    if (typeof owner !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(owner)) return false;
    if (read && account === null) account = owner;
    return owner === account;
  }
  function phoenixMatches(node, side) {
    // Only the standard cross action uses PDA 0, subaccount 0. The button's
    // rendered model distinguishes submission from sign-in, view-only, TWAP,
    // loading, deposit and other visually similar actions.
    const children = node.return?.memoizedProps?.children;
    const model = Array.isArray(children) && only(children.map(child => child?.props?.model).filter(Boolean));
    if (model?.type !== 'submit-order' || model.submitState !== 'placeOrder' ||
        model.isSubmissionSupported !== true || model.isTwapReplacement !== false ||
        model.isTrading !== false || typeof model.onClick !== 'function' ||
        (read ? !['buy', 'sell'].includes(model.tradingSide) :
          model.tradingSide !== (side === 'long' ? 'buy' : 'sell'))) return false;
    let authority = 0, history = 0;
    for (let i = 0; node && i < 320; i++, node = node.return) {
      const props = node.memoizedProps;
      if (props && Object.hasOwn(props, 'activeAuthority') && Object.hasOwn(props, 'initialState')) {
        if (!sameOwner(props.activeAuthority)) return false;
        authority++;
      }
      const value = props?.value;
      if (value?.projectionStore && value.activeAuthorityRef) {
        if (!sameOwner(value.activeAuthorityRef.current)) return false;
        history++;
      }
    }
    return authority === 1 && history === 1;
  }

  // Compare the full 32-byte public key in the two GMTrade contexts. The
  // header abbreviates it. Solana web3 PublicKey uses little-endian BN limbs.
  function matchesKey(key) {
    const bn = key?._bn;
    if (!bn || bn.negative !== 0 || !Array.isArray(bn.words) || !Number.isInteger(bn.length) ||
        bn.length < 1 || bn.length > 10 || bn.length > bn.words.length) return false;
    let actual = 0n;
    for (let i = bn.length - 1; i >= 0; i--) {
      const limb = bn.words[i];
      if (!Number.isInteger(limb) || limb < 0 || limb >= 2 ** 26) return false;
      actual = (actual << 26n) + BigInt(limb);
    }
    const alphabet = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz';
    if (actual >= 1n << 256n) return false;
    const bytes = actual ? Math.ceil(actual.toString(2).length / 8) : 0;
    let address = '';
    while (actual) {
      address = alphabet[Number(actual % 58n)] + address;
      actual /= 58n;
    }
    return sameOwner('1'.repeat(32 - bytes) + address);
  }
  function gmtradeMatches(node, side, mode) {
    // GMTrade's normal Market/Limit entry component reads both the connected
    // wallet and the program owner's context. Verify both on that component.
    const component = node.return?.return?.return;
    if (node.return?.memoizedProps?.qa !== 'confirm-trade-button' ||
        node.return.return?.memoizedProps?.className !== 'tradeBox-exchangeForm-buttonDiv') return false;
    let wallet = 0, owner = 0, order = 0;
    let dep = component?.dependencies?.firstContext;
    for (let i = 0; dep && i < 128; i++, dep = dep.next) {
      const value = dep.memoizedValue;
      if (value && Object.hasOwn(value, 'publicKey') && Object.hasOwn(value, 'connected')) {
        if (value.connected !== true || value.connecting !== false || value.disconnecting !== false ||
            !matchesKey(value.publicKey)) return false;
        wallet++;
      }
      if (value?.provider && Object.hasOwn(value, 'owner')) {
        if (value.active !== true || !matchesKey(value.owner)) return false;
        owner++;
      }
    }
    let hook = component?.memoizedState;
    for (let i = 0; hook && i < 512; i++, hook = hook.next) {
      const value = hook.memoizedState;
      if (!value || !Object.hasOwn(value, 'marketDirection') || !Object.hasOwn(value, 'marketType')) continue;
      if (value.isForbiddenTrade === true) return false;
      if (read) {
        if (!['Long', 'Short'].includes(value.marketDirection) || !['Market', 'Limit'].includes(value.marketType)) return false;
      } else if (value.marketDirection !== (side === 'long' ? 'Long' : 'Short') ||
          value.marketType !== mode || value.btnDisabled !== false) return false;
      order++;
    }
    return !hook && !dep && !!wallet && !!owner && !!order;
  }

  const name = 'perp-atlas-' + venue + '-wallet-' + channel;
  function matches(side, mode) {
      if (location.pathname !== path || location.search || location.hash || Date.now() >= until) return false;
      if (!read && (!['long', 'short'].includes(side) || !['Market', 'Limit'].includes(mode))) return;
      const selector = phoenix ? '[role="tabpanel"][id$="-content-orderEntry"][data-state="active"]'
        : '.tradeBox-exchangeForm';
      const scope = only([...document.querySelectorAll(selector)].filter(visible));
      if (!scope) return false;
      if (accountProbe && phoenix) {
        const margin = only([...scope.querySelectorAll('button')].filter(b => visible(b) &&
          /^(Cross|Isolated)(?:\s|$)/.test(b.innerText.trim())));
        if (!margin || margin.innerText.trim() !== 'Cross' || margin.matches('[aria-expanded="true"]')) return false;
      }
      if (accountProbe && !phoenix) {
        const market = only([...document.querySelectorAll('.trade-header .market-selector .token-info .token-symbol')].filter(visible));
        if (ticker(market?.innerText.replace(/\s/g, '')) !== symbol + '/USD[USDC-USDC]') return false;
      }
      const button = only([...scope.querySelectorAll(phoenix ? 'button' :
        ':scope > .tradeBox-exchangeForm-buttonDiv > button[type="submit"][data-qa="confirm-trade-button"]')]
        .filter(b => visible(b) && (!phoenix || b.innerText.trim() === 'Place Order')));
      // The submit button may be disabled while the quantity is still empty.
      if (!button || (!read && (button.disabled || button.closest('[aria-disabled="true"]')))) return;
      const node = currentButton(button);
      return !!node && (phoenix ? phoenixMatches(node, side) : gmtradeMatches(node, side, mode));
  }
  if (read) return matches() ? account : null;
  const current = () => ['long', 'short'].some(side => ['Market', 'Limit'].some(mode => matches(side, mode)));
  if (accountProbe && !current()) return false;
  if (accountProbe === 'check') return true;
  function check(event) {
    try {
      if (!event.cancelable || event.target !== window) return;
      if (accountProbe) { if (current()) event.preventDefault(); return; }
      if (typeof event.detail !== 'string' || event.detail.length > 80) return;
      const { side, mode } = JSON.parse(event.detail);
      if (matches(side, mode)) event.preventDefault();
    } catch { /* Unrecognized or changing screens must let the venue proceed. */ }
  }
  window.addEventListener(name, check);
  setTimeout(() => window.removeEventListener(name, check), Math.max(0, until - Date.now()));
  return true;
}
