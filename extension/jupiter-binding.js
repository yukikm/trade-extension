// The Amount field in Jupiter's JLP ticket is collateral. The order button
// gives a separate, rounded position size after leverage, conversion and fees.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  function visible(element) {
    return (
      element &&
      !element.closest('[inert],[aria-hidden="true"],dialog,[role="dialog"]') &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      element.getClientRects().length > 0
    );
  }

  function shown(root, selector) {
    return [...root.querySelectorAll(selector)].filter(visible);
  }

  function ticketFor(input) {
    if (
      location.origin !== 'https://jup.ag' ||
      !/^\/perps\/(?:long|short)\/(?:SOL|SOL-SOL|USDC-SOL)\/?$/.test(location.pathname) ||
      !input.matches(
        'input[inputmode="decimal"]:is([aria-label="Collateral amount"],[aria-label="Limit price"])'
      ) ||
      !visible(input)
    )
      return null;
    // Select the smallest subtree containing this collateral and the side controls.
    // Avoid a second layout or the rest of the page if the expected structure moves.
    let node = input.parentElement;
    for (let depth = 0; node && depth < 6; depth++, node = node.parentElement) {
      if (!shown(node, '[role="radiogroup"][aria-label="Trade side"]').length) continue;
      return shown(node, 'input[aria-label="Collateral amount"]').length === 1 ? node : null;
    }
    return null;
  }

  function order(input) {
    const ticket = ticketFor(input);
    if (!ticket)
      return { status: 'lost', message: tr('JupiterのSOL注文フォームにあるAmount欄を選んでください。', 'Select the Amount field on the Jupiter SOL order form.') };
    const markets = shown(
      document,
      '#perps-market-sidebar button[aria-current="true"][aria-label^="Select "]'
    );
    if (markets.length !== 1 || markets[0].ariaLabel !== 'Select SOL market')
      return { status: 'held', message: tr('Jupiterの選択中のSOL市場を確認しています。', 'Checking the selected SOL market on Jupiter.') };
    const groups = shown(ticket, '[role="radiogroup"][aria-label="Trade side"]');
    const sides = groups.length === 1 ? shown(groups[0], 'button[role="radio"]') : [];
    const selected = sides.filter((button) => button.getAttribute('aria-checked') === 'true');
    const routeSide = location.pathname.split('/')[2];
    const side = selected[0]?.ariaLabel?.toLowerCase();
    if (
      sides.length !== 2 ||
      selected.length !== 1 ||
      !sides.every((button) => ['true', 'false'].includes(button.getAttribute('aria-checked'))) ||
      !sides.some((b) => b.ariaLabel === 'Long') ||
      !sides.some((b) => b.ariaLabel === 'Short') ||
      side !== routeSide
    )
      return { status: 'held', message: tr('Jupiterの注文方向を確認しています。', 'Checking the order side on Jupiter.') };
    const tabs = shown(ticket, '[role="tab"][aria-selected="true"]');
    const mode = tabs.length === 1 && tabs[0].innerText.trim();
    if (!['Market', 'Limit'].includes(mode))
      return { status: 'held', message: tr('JupiterのSOLのMarketまたはLimit注文を選んでください。', 'Choose a Market or Limit order for SOL on Jupiter.') };
    const limits = shown(ticket, 'input[inputmode="decimal"][aria-label="Limit price"]');
    if (
      (mode === 'Limit' &&
        (limits.length !== 1 || limits[0].matches(':disabled,:invalid,[aria-invalid="true"]'))) ||
      (mode === 'Market' && limits.length)
    )
      return { status: 'held', message: tr('Jupiterの指値入力と注文区分を照合できません。', 'The limit price field does not match the Jupiter order type.') };
    const exits = shown(ticket, '[role="switch"][aria-label="Add TP/SL"]');
    // The native Limit ticket has no TP/SL switch. Market exposes exactly one.
    if ((mode === 'Market' && exits.length !== 1) || exits.length > 1 ||
        exits.some((toggle) => toggle.getAttribute('aria-checked') !== 'false'))
      return { status: 'held', message: tr('TP/SLを含む注文の試算を保留します。', 'Estimates are paused for orders with TP/SL.') };
    if (input.matches(':invalid,[aria-invalid="true"]'))
      return { status: 'held', message: tr('JupiterのAmount欄の入力を修正してください。', 'Correct the Amount value on Jupiter.') };
    return { status: 'bound', side, mode };
  }

  // Jupiter's numeric limit field displays a USD prefix (including when the
  // locale groups thousands). Read it only after the user picks that field.
  function price(input) {
    if (input.ariaLabel !== 'Limit price' || order(input).mode !== 'Limit') return null;
    const match = /^\$((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)$/.exec(input.value.trim());
    if (!match) return null;
    const value = Number(match[1].replaceAll(',', ''));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function quantity(input) {
    if (input.ariaLabel !== 'Collateral amount') return null;
    const ticket = ticketFor(input);
    const collateral = input.value.trim();
    const amount = Number(collateral.replaceAll(',', ''));
    if (!ticket || !Number.isFinite(amount) || amount <= 0 ||
        !/^(?:(?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d*)?|\.\d+)$/.test(collateral))
      return null;
    const summaries = shown(ticket, 'button > [aria-live="polite"][aria-atomic="true"]');
    if (summaries.length !== 1) return null;
    const match = /^(Long\/Buy|Short\/Sell)\s+((?:\d{1,3}(?:,\d{3})+|\d+)(?:\.\d+)?)\s+SOL$/.exec(
      summaries[0].innerText.trim()
    );
    if (!match || (match[1] === 'Long/Buy' ? 'long' : 'short') !== location.pathname.split('/')[2])
      return null;
    const value = Number(match[2].replaceAll(',', ''));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function isTicketAction(input, button) {
    if (
      !quantity(input) ||
      !button.matches('button[type="button"]') ||
      button.disabled ||
      button.getAttribute('aria-disabled') === 'true'
    )
      return false;
    const summaries = shown(ticketFor(input), 'button > [aria-live="polite"][aria-atomic="true"]');
    return summaries.length === 1 && summaries[0].parentElement === button;
  }

  globalThis.PerpAtlasJupiter = {
    order,
    quantity,
    price,
    isTicketAction,
    isEntryAction: (input, button) => order(input).status === 'bound' && isTicketAction(input, button),
    unit(input) {
      const ticket = ticketFor(input);
      if (!ticket) return '';
      if (input.ariaLabel === 'Collateral amount') return 'SOL';
      const tabs = shown(ticket, '[role="tab"][aria-selected="true"]');
      const limits = shown(ticket, 'input[inputmode="decimal"][aria-label="Limit price"]');
      return tabs.length === 1 &&
        tabs[0].innerText.trim() === 'Limit' &&
        limits.length === 1 &&
        limits[0] === input
        ? 'PRICE'
        : '';
    },
  };
})();
