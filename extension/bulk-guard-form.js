// The desktop BULK Market/Limit ticket has two independent buttons for buy and sell.
(() => {
  const labels = new Map([['Buy / Long', 'long'], ['買い / ロング', 'long'],
    ['Sell / Short', 'short'], ['売り / ショート', 'short']]);
  const visible = (e) => e?.isConnected && e.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true });
  function ticket(input) {
    if (location.origin !== 'https://app.bulk.trade' || !/^\/trade\/(SOL|BTC|ETH)-USD\/?$/.test(location.pathname) ||
        !(input instanceof HTMLInputElement) || !visible(input) || input.closest('dialog,[role="dialog"]')) return null;
    const forms = [...document.querySelectorAll('#orderForm')].filter(visible);
    return forms.length === 1 && forms[0].contains(input) ? forms[0] : null;
  }
  function actions(scope) {
    const buttons = [...scope.querySelectorAll('button')].filter((el) => visible(el) && labels.has(el.innerText.trim()));
    const sides = new Set(buttons.map((el) => labels.get(el.innerText.trim())));
    return buttons.length === 2 && sides.size === 2 ? buttons : [];
  }
  function side(input, button) {
    const scope = ticket(input);
    if (!scope || !(button instanceof HTMLButtonElement) || !scope.contains(button) ||
        button.form || button.disabled || button.closest('[aria-disabled="true"],dialog,[role="dialog"]')) return null;
    return actions(scope).includes(button) ? labels.get(button.innerText.trim()) : null;
  }
  globalThis.PerpAtlasBulkGuard = Object.freeze({ ticket, actions, side, isEntryAction: (input, button) => Boolean(side(input, button)) });
})();
