// Serialized by chrome.scripting into a single order document.
// Jupiter's desktop app header passes the active address to its connected
// wallet button. Read only the committed host button's displayed address
// component. An abbreviated label alone cannot establish which wallet it is.
export function installJupiterGuardIdentity(expected, channel, path, until, symbol = 'SOL', accountProbe) {
  const read = accountProbe === 'read';
  // Strip only the collateral prefix. A history ticker may itself contain a hyphen.
  const pair = /^\/perps\/(?:long|short)\/(SOL|[^/-]+-[^/]+)\/?$/.exec(path)?.[1];
  const raw = pair?.replace(/^[^-]+-/, '');
  const market = read ? raw?.toUpperCase() : raw;
  if (
    location.origin !== 'https://jup.ag' ||
    location.pathname !== path ||
    !market || market !== symbol ||
    (!read && (!/^(?=.{1,32}$)(?=.*[A-Z])[A-Z0-9]+(?:[._-][A-Z0-9]+)*$/.test(market) ||
      /-(?:USD|USDC|USDT|PERP)$/.test(market))) ||
    (read ? location.search || location.hash :
      !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(expected) || !/^[a-f0-9-]{36}$/.test(channel)) ||
    !Number.isSafeInteger(until) ||
    until <= Date.now()
  )
    return false;
  const eventName = 'perp-atlas-jupiter-wallet-' + channel;
  const expires = Math.min(until, Date.now() + 6000);
  function matches() {
    if (Date.now() >= expires || location.pathname !== path) return false;
    const candidates = [...document.querySelectorAll('#app-root > div > header button')].filter(
      (button) =>
        button.isConnected &&
        button.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        button.getClientRects().length &&
        !button.closest('[hidden],[inert],[aria-hidden="true"]') &&
        button.querySelector(':scope > div.ml-2.flex.items-center > span.ph--caret-down-bold')
    );
    if (candidates.length !== 1) return;
    const button = candidates[0];
    const keys = Object.getOwnPropertyNames(button).filter((key) => key.startsWith('__reactProps$'));
    if (keys.length !== 1) return;
    const host = button[keys[0]];
    // Committed host children: wallet icon, label container. Its two children
    // are the privacy-aware address wrapper and the caret. Privacy masking,
    // a replaced layout, and a second account selector all fail open.
    const label = host?.children?.[1];
    const pair = label?.props?.children;
    if (
      !Array.isArray(host?.children) ||
      host.children.length !== 2 ||
      label?.type !== 'div' ||
      !Array.isArray(pair) ||
      pair.length !== 2 ||
      pair[1]?.type !== 'span' ||
      !pair[1]?.props?.className?.split(' ').includes('ph--caret-down-bold')
    )
      return;
    const props = pair[0]?.props?.children?.props;
    const address = props?.address;
    if (typeof address !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(address) ||
        (!read && address !== expected) || props.charsStart !== 2 || props.charsEnd !== 2) return;
    const visible = button.querySelectorAll(
      ':scope > div.ml-2.flex.items-center > span > span[translate="no"]'
    );
    if (
      visible.length === 1 &&
      (!read || (visible[0].checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
        visible[0].getClientRects().length && !visible[0].closest('[hidden],[inert],[aria-hidden="true"]'))) &&
      visible[0].innerText.trim() === address.slice(0, 2) + '…' + address.slice(-2)
    )
      return read ? address : true;
    return false;
  }
  if (read) return matches();
  if (accountProbe && !matches()) return false;
  if (accountProbe === 'check') return true;
  const check = event => { if (event.target === window && matches()) event.preventDefault(); };
  window.addEventListener(eventName, check);
  setTimeout(() => window.removeEventListener(eventName, check), Math.max(0, expires - Date.now()));
  return true;
}
