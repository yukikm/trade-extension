// Read GMTrade's English desktop ticket. The independent Size field already
// includes leverage. Margin and the percentage slider represent different units.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const formSelector = '.tradeBox-exchangeForm';
  const visible = (element) => element.isConnected &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    element.getClientRects().length > 0;
  function only(scope, selector) {
    const elements = Array.from(scope.querySelectorAll(selector)).filter(visible);
    return elements.length === 1 ? elements[0] : null;
  }

  function denomination(input) {
    if (location.origin !== 'https://gmtrade.xyz' || !/^\/trade\/SOL-USD\/?$/.test(location.pathname) ||
        !(input instanceof HTMLInputElement) || input.type !== 'text' || input.inputMode !== 'decimal' ||
        input.readOnly || input.disabled || !visible(input) || input.closest('dialog,[role="dialog"]')) return '';
    const form = input.closest(formSelector);
    if (!form || form !== only(document, formSelector)) return '';
    const frame = input.closest('.tradeBox-exchangeForm-sizeInputCom, .tradeBox-exchangeForm-priceInputCom');
    if (!frame || frame.parentElement !== form || only(frame, 'input') !== input) return '';
    const parent = input.parentElement;
    if (!parent.matches('.box > .item > .item-input')) return '';
    if (frame.matches('.tradeBox-exchangeForm-sizeInputCom')) {
      if (only(frame, ':scope > .box > label')?.innerText.trim() !== 'Size') return '';
      const unit = only(parent, ':scope > .item-select--sizeUnit > span')?.innerText.trim();
      return ['USD', 'SOL'].includes(unit) ? unit : '';
    }
    return only(frame, ':scope > .box > .priceInputCom-header > label')?.innerText.trim() === 'Price' &&
      only(parent, ':scope > span')?.innerText.trim() === 'USD' ? 'PRICE' : '';
  }

  function order(input) {
    const held = { status: 'held', message: tr('GMTradeのSOL注文フォーム、市場、売買方向を確認できません。', 'Could not verify the SOL order form, market or side on GMTrade.') };
    if (!denomination(input)) return held;
    const market = only(document, '.trade-header .market-selector .token-info .token-symbol');
    if (!market) return held;
    if (market.innerText.replace(/\s/g, '') !== 'SOL/USD[USDC-USDC]') {
      return { status: 'lost', message: tr('GMTradeのSOL/USD［USDC-USDC］市場で注文欄を選び直してください。', 'Reselect the order field on the GMTrade SOL/USD [USDC-USDC] market.') };
    }
    const form = input.closest(formSelector);
    const tabs = only(form, ':scope > .tradeBox-exchangeForm-marketTypeCom');
    if (!tabs) return held;
    const side = only(tabs, ':scope > .tabs > .tab.tabSelected')?.innerText.trim();
    const mode = only(tabs, '.trade-type-tabs > .trade-type-tab-selected')?.innerText.trim();
    if (!['Long', 'Short'].includes(side) || !['Market', 'Limit'].includes(mode))
      return { status: 'held', message: tr('GMTradeのLong・ShortでMarketまたはLimit注文を選んでください。', 'Choose a Market or Limit order under Long or Short on GMTrade.') };
    const exits = only(form, ':scope > .tradeBox-exchangeForm-profitLossGtCom > .profitLoss');
    const label = exits && only(exits, ':scope > .profitLoss-label');
    const toggle = exits && only(exits, ':scope > .toggle-switch-wrapper > .toggle-switch');
    const handle = toggle && only(toggle, ':scope > .toggle-switch-handle');
    if (!handle || label?.firstChild?.textContent.trim() !== 'Take Profit / Stop Loss' ||
        toggle.classList.contains('checked') !== handle.classList.contains('checked')) return held;
    if (toggle.classList.contains('checked'))
      return { status: 'held', message: tr('GMTradeのTP/SLがオンです。取引所の出口条件を含む試算は保留します。', 'Estimates are paused while TP/SL is on in GMTrade.') };
    if (input.matches(':invalid,[aria-invalid="true"]'))
      return { status: 'held', message: tr('GMTradeの入力エラーを修正してください。', 'Correct the input error on GMTrade.') };
    return { status: 'bound', side: side.toLowerCase(), mode };
  }

  // The normal tradeBox uses MarketIncrease/LimitIncrease for its Long and
  // Short tabs. Close dialogs, swaps and wallet connection reuse button styles.
  function isEntryAction(input, button) {
    if (!(button instanceof HTMLButtonElement) || button.disabled || !visible(button) ||
        button.closest('dialog,[role="dialog"],[aria-disabled="true"]') || denomination(input) === 'PRICE') return false;
    const ticket = order(input);
    if (ticket.status !== 'bound') return false;
    const form = input.closest(formSelector);
    if (only(form, ':scope > .tradeBox-exchangeForm-buttonDiv > button[type="submit"][data-qa="confirm-trade-button"]') !== button)
      return false;
    const expected = ticket.mode === 'Limit' ? 'Create Limit Order' : (ticket.side === 'long' ? 'Long SOL' : 'Short SOL');
    return button.innerText.trim() === expected;
  }

  globalThis.PerpAtlasGMTrade = Object.freeze({ denomination, order, isEntryAction });
})();
