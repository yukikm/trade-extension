// A market label never establishes the native order units, lot or price.
// Shared by the isolated panel, dashboard and extension service worker.
(() => {
  function normalize(raw) {
    if (typeof raw !== 'string' || !/^(?=.{1,32}$)(?=.*[a-zA-Z])[a-zA-Z0-9]+(?:[._-][a-zA-Z0-9]+)*$/.test(raw)) return null;
    return raw.toUpperCase();
  }

  function isMarketSymbol(symbol) {
    return typeof symbol === 'string' && normalize(symbol) === symbol && !/-(?:USD|USDC|USDT|PERP)$/.test(symbol);
  }

  // Empty string means a trading screen without a reliable ticker in its
  // URL. In particular Jupiter's first token can be collateral.
  function route(value) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const path = url.pathname.replace(/\/$/, '');
    switch (url.hostname) {
      case 'app.bulk.trade':
      case 'gmtrade.xyz':
      case 'trade.gmtrade.xyz':
        if (path === '/trade' || (!path && url.hostname.endsWith('gmtrade.xyz'))) return '';
        return normalize(/^\/trade\/([^/]+)-USD$/i.exec(path)?.[1]);
      case 'app.pacifica.fi':
        return path === '/trade' ? '' : normalize(/^\/trade\/([^/]+)$/.exec(path)?.[1]);
      case 'www.phoenix.trade':
      case 'app.phoenix.trade':
      case 'phoenix.trade': {
        if (!path) return '';
        const code = /^\/([^/]+)$/.exec(path)?.[1];
        // Phoenix also hosts lower-case, non-market routes at this depth.
        return code && /[A-Z]/.test(code) ? normalize(code) : null;
      }
      case 'jup.ag': {
        if (/^\/perps(?:\/(?:long|short))?$/.test(path)) return '';
        const pair = /^\/perps\/(?:long|short)\/([^/]+)$/.exec(path)?.[1];
        if (!pair) return null;
        const split = pair.indexOf('-');
        // The venue's legacy /SOL link is the SOL market. Other bare
        // collateral links need the selected market on the page.
        if (split < 0) {
          if (!normalize(pair)) return null;
          return pair === 'SOL' ? pair : '';
        }
        return normalize(pair.slice(0, split)) && normalize(pair.slice(split + 1));
      }
      default: return null;
    }
  }

  // An exact native route is required to bind a field. In particular a
  // canonical history label cannot disambiguate case-sensitive market IDs.
  function nativeSymbol(value = location.href) {
    const symbol = route(value);
    if (!isMarketSymbol(symbol) || ['USD', 'PRICE'].includes(symbol)) return null;
    const { pathname, hostname } = new URL(value);
    const pair = pathname.replace(/\/$/, '').split('/').at(-1);
    const raw = hostname === 'jup.ag' ? pair.replace(/^[^-]+-/, '') :
      hostname === 'app.bulk.trade' || hostname.endsWith('gmtrade.xyz') ? pair.replace(/-USD$/, '') : pair;
    return raw === symbol ? symbol : null;
  }

  function visible(node) {
    return !node.closest('[hidden],[inert],[aria-hidden=true],dialog,[role=dialog],[role=listbox],tr,[role=row]') &&
      node.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && node.getClientRects().length;
  }

  function marketLabel(text) {
    const pair = text.trim().replace(/\s*\[[a-z0-9 -]+\]$/i, '').replace(/\s+\d+(?:\.\d+)?x$/i, '');
    return normalize(pair.replace(/\s*[-/]\s*(?:USD[C]?|PERP)(?:-PERP)?$/i, ''));
  }

  // Read only the selected instrument. Do not scan wallets, the list of
  // available assets, position sizes or an editable order field for a ticker.
  function current(venue, url = location.href) {
    const path = route(url);
    if (path === null) return null;
    const selector = {
      phoenix: '[data-testid="market-selector-controls"] button[role="combobox"]',
      gmtrade: '.trade-header .market-selector .token-symbol',
      jupiter: '#perps-market-sidebar button[aria-current="true"][aria-label]',
      pacifica: '[aria-haspopup="menu"].cursor-pointer[aria-expanded]',
      bulk: '[data-market-selector], [data-testid="market-selector-controls"] [role="combobox"]',
    }[venue];
    if (!selector) return null;
    const markets = new Set();
    if (venue === 'pacifica') {
      const ticket = normalize(globalThis.PerpAtlasDirection?.pacificaMarket()?.symbol);
      if (ticket) return ticket;
    }
    for (const node of document.querySelectorAll(selector)) {
      if (!visible(node)) continue;
      const text = node.innerText.trim();
      if (venue === 'pacifica' && (!path || normalize(text) !== path)) continue;
      const code = venue === 'jupiter'
        ? normalize(/^Select (\S+) market$/i.exec(node.getAttribute('aria-label'))?.[1])
        : marketLabel(text);
      if (code) markets.add(code);
    }
    if (!markets.size) {
      for (const node of document.querySelectorAll('h1,[role=heading][aria-level="1"]')) {
        if (!visible(node) || !/[-/]\s*(USD[C]?|PERP)(?:-PERP)?$/i.test(node.innerText.trim())) continue;
        const code = marketLabel(node.innerText);
        if (code) markets.add(code);
      }
    }
    if (markets.size > 1) return null;
    return markets.size ? [...markets][0] : path || null;
  }

  globalThis.PerpAtlasHistoryMarket = Object.freeze({
    normalize, isMarketSymbol, nativeSymbol, current, fromUrl: value => route(value) || null,
    isTradingPage: value => route(value) !== null,
  });
})();
