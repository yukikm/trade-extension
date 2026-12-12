// Read GMTrade's desktop ticket. The independent Size field already
// includes leverage. Margin and the percentage slider represent different units.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const asset = () => /^\/trade\/(SOL|BTC|ETH)-USD\/?$/.exec(location.pathname)?.[1];
  const formSelector = '.tradeBox-exchangeForm';
  // The exchange language is independent of the panel language. A ticket
  // midway through a locale change must not combine two sets of labels.
  const english = { size:'Size', price:'Price', long:'Long', short:'Short',
    market:'Market', limit:'Limit', exits:'Take Profit / Stop Loss' };
  const japanese = { size:'サイズ', price:'価格', long:'ロング', short:'空売り',
    market:'マーケット', limit:'指値', exits:'利益確定 / 損切り' };
  const languages = [english, japanese];
  const visible = (element) => element.isConnected &&
    !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
    element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    element.getClientRects().length > 0;
  function only(scope, selector) {
    const elements = Array.from(scope.querySelectorAll(selector)).filter(visible);
    return elements.length === 1 ? elements[0] : null;
  }

  function denomination(input, allowed = languages) {
    if (location.origin !== 'https://gmtrade.xyz' || !asset() ||
        !(input instanceof HTMLInputElement) || input.type !== 'text' || input.inputMode !== 'decimal' ||
        input.readOnly || input.disabled || !visible(input) || input.closest('dialog,[role="dialog"]')) return '';
    const form = input.closest(formSelector);
    if (!form || form !== only(document, formSelector)) return '';
    const frame = input.closest('.tradeBox-exchangeForm-sizeInputCom, .tradeBox-exchangeForm-priceInputCom');
    if (!frame || frame.parentElement !== form || only(frame, 'input') !== input) return '';
    const parent = input.parentElement;
    if (!parent.matches('.box > .item > .item-input')) return '';
    if (frame.matches('.tradeBox-exchangeForm-sizeInputCom')) {
      const size = only(frame, ':scope > .box > label')?.innerText.trim();
      if (!allowed.some(labels => size === labels.size)) return '';
      const unit = only(parent, ':scope > .item-select--sizeUnit > span')?.innerText.trim();
      return ['USD', asset()].includes(unit) ? unit : '';
    }
    const price = only(frame, ':scope > .box > .priceInputCom-header > label')?.innerText.trim();
    return allowed.some(labels => price === labels.price) &&
      only(parent, ':scope > span')?.innerText.trim() === 'USD' ? 'PRICE' : '';
  }

  function order(input, allowed = languages) {
    const held = { status: 'held', message: tr('GMTradeの注文フォーム、市場、売買方向を確認できません。', 'Could not verify the order form, market or side on GMTrade.') };
    if (!(input instanceof HTMLInputElement)) return held;
    const form = input.closest(formSelector);
    const tabs = form && only(form, ':scope > .tradeBox-exchangeForm-marketTypeCom');
    if (!tabs) return held;
    const direction = only(tabs, ':scope > .tabs > .tab.tabSelected')?.innerText.trim();
    const type = only(tabs, '.trade-type-tabs > .trade-type-tab-selected')?.innerText.trim();
    const labels = allowed.find(l => direction === l.long || direction === l.short);
    if (!labels || (type !== labels.market && type !== labels.limit))
      return { status: 'held', message: tr('GMTradeのロング・空売りでマーケットまたは指値を選んでください。', 'Choose a Market or Limit order under Long or Short on GMTrade.') };
    // A price label may switch languages before the selected size field
    // (or vice versa). Check both sides of the ticket on every read.
    const size = only(form, ':scope > .tradeBox-exchangeForm-sizeInputCom input');
    const prices = Array.from(form.querySelectorAll(':scope > .tradeBox-exchangeForm-priceInputCom')).filter(visible);
    if (prices.length !== (type === labels.limit ? 1 : 0)) return held;
    const price = prices.length ? only(prices[0], 'input') : null;
    if ((input !== size && input !== price) || !denomination(size, [labels]) ||
        (prices.length && denomination(price, [labels]) !== 'PRICE')) return held;
    const market = only(document, '.trade-header .market-selector .token-info .token-symbol');
    if (!market) return held;
    if (market.innerText.replace(/\s/g, '') !== asset() + '/USD[USDC-USDC]') {
      return { status: 'lost', message: tr('GMTradeの' + asset() + '/USD［USDC-USDC］市場で注文欄を選び直してください。', 'Reselect the order field on the GMTrade ' + asset() + '/USD [USDC-USDC] market.') };
    }
    const exits = only(form, ':scope > .tradeBox-exchangeForm-profitLossGtCom > .profitLoss');
    const label = exits && only(exits, ':scope > .profitLoss-label');
    const toggle = exits && only(exits, ':scope > .toggle-switch-wrapper > .toggle-switch');
    const handle = toggle && only(toggle, ':scope > .toggle-switch-handle');
    if (!handle || label?.firstChild?.textContent.trim() !== labels.exits ||
        toggle.classList.contains('checked') !== handle.classList.contains('checked')) return held;
    if (toggle.classList.contains('checked'))
      return { status: 'held', message: tr('GMTradeのTP/SLがオンです。取引所の出口条件を含む試算は保留します。', 'Estimates are paused while TP/SL is on in GMTrade.') };
    if (input.matches(':invalid,[aria-invalid="true"]'))
      return { status: 'held', message: tr('GMTradeの入力エラーを修正してください。', 'Correct the input error on GMTrade.') };
    return { status: 'bound', side: direction === labels.long ? 'long' : 'short',
      mode: type === labels.market ? 'Market' : 'Limit' };
  }

  // The normal tradeBox uses MarketIncrease/LimitIncrease for its Long and
  // Short tabs. Close dialogs, swaps and wallet connection reuse button styles.
  function isEntryAction(input, button) {
    if (!asset() || !(button instanceof HTMLButtonElement) || button.disabled || !visible(button) ||
        button.closest('dialog,[role="dialog"],[aria-disabled="true"]') || denomination(input) === 'PRICE') return false;
    // Only the English final buttons have a verified mapping. Japanese
    // estimates and manual saves must never arm automatic order handling.
    const ticket = order(input, [english]);
    if (ticket.status !== 'bound') return false;
    const form = input.closest(formSelector);
    if (only(form, ':scope > .tradeBox-exchangeForm-buttonDiv > button[type="submit"][data-qa="confirm-trade-button"]') !== button)
      return false;
    const expected = ticket.mode === 'Limit' ? 'Create Limit Order' : (ticket.side === 'long' ? 'Long ' : 'Short ') + asset();
    return button.innerText.trim() === expected;
  }

  globalThis.PerpAtlasGMTrade = Object.freeze({ denomination, order, isEntryAction });
})();
