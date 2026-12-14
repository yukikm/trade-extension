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

  // Both individual position reviews and the recent sample use the same
  // public reference asset. This never determines order sizing or identity.
  function spotReferenceAsset(position) {
    if (typeof position?.symbol !== 'string') return null;
    if (position.venue && !['bulk','phoenix','pacifica','jupiter','gmtrade'].includes(position.venue)) return null;
    const symbol = position.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/i, '').toUpperCase();
    return isMarketSymbol(symbol) ? symbol : null;
  }

  const venues = Object.freeze({
    'app.bulk.trade': 'bulk',
    'app.pacifica.fi': 'pacifica',
    'jup.ag': 'jupiter',
    'gmtrade.xyz': 'gmtrade', 'trade.gmtrade.xyz': 'gmtrade',
    'phoenix.trade': 'phoenix', 'www.phoenix.trade': 'phoenix', 'app.phoenix.trade': 'phoenix',
  });

  // Empty string means a trading screen without a reliable ticker in its
  // URL. In particular Jupiter's first token can be collateral.
  function route(value, expectedVenue) {
    let url;
    try { url = new URL(value); } catch { return null; }
    if (url.protocol !== 'https:' || url.port || url.username || url.password) return null;
    const path = url.pathname.replace(/\/$/, '');
    const venue = venues[url.hostname];
    if (expectedVenue !== undefined && venue !== expectedVenue) return null;
    switch (venue) {
      case 'bulk':
      case 'gmtrade':
        if (path === '/trade' || (!path && venue === 'gmtrade')) return '';
        return normalize(/^\/trade\/([^/]+)-USD$/i.exec(path)?.[1]);
      case 'pacifica':
        return path === '/trade' ? '' : normalize(/^\/trade\/([^/]+)$/.exec(path)?.[1]);
      case 'phoenix': {
        if (!path) return '';
        const code = /^\/([^/]+)$/.exec(path)?.[1];
        // Phoenix also hosts lower-case, non-market routes at this depth.
        return code && /[A-Z]/.test(code) ? normalize(code) : null;
      }
      case 'jupiter': {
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

  const unrelated = 'dialog,[role=dialog],menu,[role=menu],[role=menuitem],' +
    '[role=listbox],[role=option],tr,[role=row],input,select,textarea,[contenteditable],' +
    '[aria-label*="wallet" i],[aria-label*="account" i],[data-wallet]';
  function visible(node) {
    return !node.closest('[hidden],[inert],[aria-hidden=true],' + unrelated) && !node.querySelector(unrelated) &&
      node.checkVisibility({ checkOpacity:true, checkVisibilityCSS:true }) && node.getClientRects().length;
  }

  const headings = 'h1,[role=heading][aria-level="1"]';
  const controls = {
    bulk: '[data-market-selector], [data-testid="market-selector-controls"] [role="combobox"]',
    phoenix: '[data-testid="market-selector-controls"] button[role="combobox"]',
    gmtrade: '.trade-header .market-selector .token-symbol',
    jupiter: '#perps-market-sidebar button[aria-current="true"]',
    pacifica: '#placeorder-section [role=group][data-segmented-control=direction], [data-market-selector], ' +
      '[aria-haspopup=menu][aria-label="Select market" i], [aria-haspopup=menu][aria-label="Market" i]',
  };

  function marketLabel(venue, node, heading) {
    if (venue === 'jupiter' && !heading)
      return normalize(/^Select (\S+) market$/i.exec(node.getAttribute('aria-label'))?.[1]);
    let text = node.innerText.trim();
    const pair = /\s*[-/]\s*(?:USDC?|PERP)(?:-PERP)?$/i;
    if (heading && !pair.test(text)) return undefined;
    if (venue === 'pacifica') {
      // Pacifica lists USDC spot markets alongside perps. Read the paired
      // Buy/Sell labels or a dedicated market selector, never an arbitrary menu.
      const ticket = node.matches('[data-segmented-control=direction]');
      if (ticket) {
        const market = globalThis.PerpAtlasDirection?.pacificaMarket();
        if (!market?.scope.contains(node)) return null;
        text = market.symbol;
      }
      if (/(?:^|[-/_.\s])(?:USDC|spot)(?:$|[-/_.\s])/i.test(text) ||
          node.closest('[aria-label="Spot" i],[data-market-type="spot" i]')) return null;
      if (ticket) return normalize(text);
    }
    text = text.replace(/\s+\d+(?:\.\d+)?x$/i, '');
    if (venue === 'gmtrade') text = text.replace(/\s*\[\s*[a-z0-9._-]+\s*-\s*[a-z0-9._-]+\s*\]$/i, '');
    return normalize(text.replace(pair, ''));
  }

  // Only an absent control (undefined) allows a route fallback. An ambiguous
  // or malformed selection (null) must not resurrect the previous market.
  function selected(venue, url = location.href) {
    if (!Object.hasOwn(controls, venue) || route(url, venue) === null) return null;
    for (const selector of [controls[venue], headings]) {
      let result;
      for (const node of document.querySelectorAll(selector)) {
        if (!visible(node)) continue;
        const code = marketLabel(venue, node, selector === headings);
        if (code === undefined) continue;
        if (!isMarketSymbol(code) || (result && result !== code)) return null;
        result = code;
      }
      if (result) return result;
    }
  }

  const fromUrl = value => route(value) || null;
  function current(venue, url = location.href, fallback = fromUrl(url)) {
    const code = selected(venue, url);
    return code === undefined ? fallback : code;
  }

  // Only public analysis can use a screen-only selection. A linked draft
  // or an order operation must always use the native order route.
  function usesSelection(type, message) {
    if (type === 'open-analysis') return !!message.bar || message.section === 'connections';
    return ['live-click-market','live-click-commentary','live-chart','live-chart-close','live-candle',
      'live-candle-news','live-candle-replay'].includes(type);
  }

  globalThis.PerpAtlasHistoryMarket = Object.freeze({
    venues, normalize, isMarketSymbol, spotReferenceAsset, nativeSymbol, selected, current, fromUrl, usesSelection,
    isTradingPage: value => route(value) !== null,
  });
})();
