// Read only an explicit direction selector that belongs to the picked order input's ticket.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const ticket = 'form,[role="form"]';
  const group = 'fieldset,[role="group"],[role="radiogroup"],[role="tablist"]';
  const native = 'input[type="radio"]';
  const semantic = '[role="radio"],[role="tab"],button[type="button"][aria-pressed]';

  function labelText(element) {
    const root = element.getRootNode();
    const ids = element.getAttribute('aria-labelledby')?.trim().split(/\s+/);
    if (ids?.length) return ids.map((id) => root.getElementById(id)?.textContent ?? '').join(' ');
    return element.getAttribute('aria-label')?.trim() || '';
  }

  function side(label) {
    const parts = label
      .trim()
      .toLowerCase()
      .split(/[\s/／・()（）]+/)
      .filter(Boolean);
    if (parts.length && parts.every((p) => ['buy', 'long', '買い', 'ロング'].includes(p))) return 'long';
    if (parts.length && parts.every((p) => ['sell', 'short', '売り', 'ショート'].includes(p))) return 'short';
    return null;
  }

  function shown(element) {
    return (
      !element.closest('[hidden],[inert],[aria-hidden="true"]') &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      element.getClientRects().length > 0
    );
  }

  function usable(element) {
    return shown(element) && !element.closest('[aria-disabled="true"]') && !element.matches(':disabled');
  }

  function groupLabel(element) {
    const legend = element.matches('fieldset') ? element.querySelector(':scope > legend')?.textContent : '';
    return (labelText(element) || legend || '').trim().toLowerCase().replace(/\s+/g, ' ');
  }

  function directionGroup(element) {
    const name = groupLabel(element);
    if (!name) return true;
    return (
      /^(?:(?:order|trade|trading) )?(?:side|direction)$/.test(name) ||
      /^(?:long\s*[/／]\s*short|buy\s*[/／]\s*sell|売買方向|注文方向|売買|方向|ロング\s*[/／]\s*ショート)$/.test(
        name
      )
    );
  }

  function separateLabelledSection(control, input, scope, acceptsGroup) {
    // Position lists and charts can expose their own controls inside a ticket.
    let node = control.parentElement;
    while (node && node !== scope && !node.contains(input)) {
      if (node.matches(group + ',section,[role="region"]') && !acceptsGroup(node)) return true;
      node = node.parentElement;
    }
    return false;
  }

  const purposeControl =
    'input[type="checkbox"],input[type="radio"],[role="switch"],[role="checkbox"],[role="radio"],[role="tab"],button[aria-pressed]';
  const closeLabel = /^(?:reduce[-\s]?only|close(?:\s+(?:position|long|short))?|決済(?:専用)?|削減のみ|クローズ|リデュースオンリー)$/i;
  const orderAction =
    /^(?:buy\s*\/\s*long|long\s*\/\s*buy|sell\s*\/\s*short|short\s*\/\s*sell|買い\s*\/\s*ロング|売り\s*\/\s*ショート|close\s+(?:long|short)|(?:ロング|ショート)(?:を)?決済)$/i;

  function reducingOrder(mode, side, exits) {
    const result = { status: 'closing', message: tr('決済専用の注文では、新規建玉の損益試算と計画の保存を休止します。', 'New position estimates and plan saving are paused for reduce-only orders.') };
    if (exits !== 'false') return result;
    return { ...result, mode, side, operation: 'reduceOnly' };
  }

  function pacificaMarket() {
    const tickets = [...document.querySelectorAll('#placeorder-section')].filter(usable);
    if (tickets.length !== 1) return null;
    const scope = tickets[0];
    const groups = [...scope.querySelectorAll('[role="group"][data-segmented-control="direction"]')].filter(usable);
    if (groups.length !== 1) return null;
    const buttons = [...groups[0].querySelectorAll('button')].filter(usable);
    const buy = buttons.find(b => /^Buy \S+$/.test(b.innerText.trim()));
    const sell = buttons.find(b => /^Sell \S+$/.test(b.innerText.trim()));
    if (buttons.length !== 2 || !buy || !sell) return null;
    const symbol = buy.innerText.trim().slice(4);
    const states = [buy, sell].map(b => b.getAttribute('aria-pressed')).join('/');
    if (symbol !== sell.innerText.trim().slice(5) || !['true/false','false/true'].includes(states)) return null;
    return { scope, symbol, side: states === 'true/false' ? 'long' : 'short' };
  }

  function pacificaOrder(input) {
    const scope = input.closest('#placeorder-section');
    const asset = /^\/trade\/(SOL|BTC|ETH)\/?$/.exec(location.pathname)?.[1];
    const unknown = { status: 'held', message: tr('Pacificaの注文欄で市場と売買方向を確認できません。', 'Could not verify the market and side on the Pacifica order form.') };
    if (!scope || location.origin !== 'https://app.pacifica.fi' || !asset)
      return unknown;
    // Size and price are picked independently. Both must belong to the single
    // visible ticket, including while desktop/mobile layouts are switching.
    const market = pacificaMarket();
    if (market?.scope !== scope)
      return { status: 'held', message: tr('Pacificaの注文フォームを一つに特定できません。', 'Could not identify a single Pacifica order form.') };
    const dialog = input.closest('dialog,[role="dialog"]');
    if (scope.closest('dialog,[role="dialog"]') !== dialog) return unknown;
    const controls = (selector) => Array.from(scope.querySelectorAll(selector)).filter(
      (node) => node.closest('dialog,[role="dialog"]') === dialog && usable(node)
    );
    // The server initially renders BTC even on /trade/SOL. Require both market buttons
    // in the same direction selector, with opposite explicit pressed states.
    if (market.symbol !== asset)
      return { status: 'lost', message: tr('Pacificaの注文欄は' + asset + '市場と一致しません。銘柄の表示を確認して欄を選び直してください。', 'The Pacifica order form does not match ' + asset + '. Check the market and reselect the field.') };
    const modes = controls('button[aria-haspopup="menu"][aria-label^="Order Type:"]');
    const mode = modes.length === 1 ? modes[0].innerText.trim() : '';
    if (!['Market', 'Limit'].includes(mode) || modes[0].getAttribute('aria-label') !== 'Order Type: ' + mode)
      return { status: 'held', message: tr('PacificaではMarketまたはLimitの注文を選んでください。', 'Choose a Market or Limit order on Pacifica.') };

    // Radix can render an aria-hidden proxy input between the switch and its
    // visible label. Ignore that input and read the state of the switch itself.
    const switches = controls('button[role="switch"]');
    function switchState(name) {
      const matches = switches.filter((control) => {
        const aria = control.getAttribute('aria-label');
        if (aria) return aria === name;
        let label = control.nextElementSibling;
        if (label?.matches('input[type="checkbox"][aria-hidden="true"]')) label = label.nextElementSibling;
        return label?.matches('span,label') && usable(label) && label.innerText.trim() === name;
      });
      return matches.length === 1 ? matches[0].getAttribute('aria-checked') : null;
    }
    const reduce = switchState('Reduce Only');
    const exits = switchState('TP/SL');
    if (reduce === 'true') return reducingOrder(mode, market.side, exits);
    if (reduce !== 'false' || !['true', 'false'].includes(exits))
      return { status: 'held', message: tr('PacificaのReduce Only・TP/SLの状態を確認できません。', 'Could not verify Reduce Only and TP/SL on Pacifica.') };
    if (exits === 'true')
      return { status: 'held', message: tr('PacificaのTP/SLがオンです。取引所の出口条件を含む試算は保留します。', 'Estimates are paused while TP/SL is on in Pacifica.') };
    return { status: 'bound', side: market.side, mode };
  }

  function phoenixOrder(input) {
    const asset = /^\/(SOL|BTC|ETH)\/?$/.exec(location.pathname)?.[1];
    const unknown = { status: 'held', message: tr('Phoenixの注文フォームと売買方向を一つに特定できません。', 'Could not identify a single order form and side on Phoenix.') };
    const panel = '[role="tabpanel"][id$="-content-orderEntry"]';
    const scope = input.closest(panel);
    if (location.origin !== 'https://www.phoenix.trade' || !asset ||
        !scope || input.closest('dialog,[role="dialog"]')) return unknown;
    const tickets = Array.from(document.querySelectorAll(panel)).filter(shown);
    if (tickets.length !== 1 || scope !== tickets[0] || scope.getAttribute('data-state') !== 'active') return unknown;

    // Phoenix's selector shows the displayed market symbol and its leverage cap.
    // Its default market can render before the route has finished switching.
    const markets = Array.from(document.querySelectorAll('[data-testid="market-selector-controls"] button[role="combobox"]')).filter(usable);
    const symbol = markets.length === 1 && markets[0].innerText.trim().match(/^(\S+)\s+\d+(?:\.\d+)?x$/)?.[1];
    if (!symbol) return unknown;
    if (symbol !== asset) return { status: 'lost', message: tr('Phoenixの表示銘柄が' + asset + 'と一致しません。該当市場で注文欄を選び直してください。', 'Phoenix is not showing ' + asset + '. Check the market and reselect the order field.') };

    const controls = (selector) => Array.from(scope.querySelectorAll(selector)).filter(
      (node) => node.closest(panel) === scope && !node.closest('dialog,[role="dialog"]') && shown(node)
    );
    const tabs = controls('[role="tablist"] button[role="tab"]');
    const activeTabs = tabs.filter((node) => node.getAttribute('aria-selected') === 'true');
    const mode = activeTabs.length === 1 && activeTabs[0].innerText.trim();
    if (!['Market', 'Limit'].includes(mode) || tabs.some((node) =>
        node.closest('[role="tablist"]') !== activeTabs[0].closest('[role="tablist"]') ||
        !['false', 'true'].includes(node.getAttribute('aria-selected'))))
      return { status: 'held', message: tr('PhoenixではMarket・Limitの通常注文を選んでください。', 'Choose a standard Market or Limit order on Phoenix.') };

    const radios = controls('[role="radiogroup"] button[role="radio"]');
    const buy = radios.find((node) => node.innerText.trim() === 'Long/Buy');
    const sell = radios.find((node) => node.innerText.trim() === 'Short/Sell');
    if (radios.length !== 2 || !buy || !sell || !usable(buy) || !usable(sell) ||
        buy.closest('[role="radiogroup"]') !== sell.closest('[role="radiogroup"]')) return unknown;
    const states = [buy, sell].map((node) => node.getAttribute('aria-checked')).join('/');
    if (!['true/false', 'false/true'].includes(states)) return unknown;

    // The disconnected form disables Reduce Only while still reporting its state.
    const options = controls('button[role="checkbox"]');
    function checked(name) {
      const matches = options.filter((node) => node.innerText.trim() === name);
      return matches.length === 1 ? matches[0].getAttribute('aria-checked') : null;
    }
    const reduce = checked('Reduce Only'), exits = checked('Take Profit / Stop Loss');
    if (reduce === 'true') return reducingOrder(mode, states === 'true/false' ? 'long' : 'short', exits);
    if (exits === 'true') return { status: 'held', message: tr('PhoenixのTP/SLがオンです。取引所の出口条件を含む試算は保留します。', 'Estimates are paused while TP/SL is on in Phoenix.') };
    if (reduce !== 'false' || exits !== 'false')
      return { status: 'held', message: tr('PhoenixのReduce Only・TP/SLの状態を確認できません。', 'Could not verify Reduce Only and TP/SL on Phoenix.') };
    return { status: 'bound', side: states === 'true/false' ? 'long' : 'short', mode };
  }

  function purposeScope(input) {
    const form = input.closest(ticket);
    if (form) return form;
    // BULK uses divs for tickets. Find the nearest container
    // containing both the picked field and the venue's order actions.
    if (location.hostname !== 'app.bulk.trade') return input.closest(group);
    let node = input.parentElement;
    const dialog = input.closest('dialog,[role="dialog"]');
    for (let depth = 0; node && depth < 8; depth++, node = node.parentElement) {
      if (node.matches('body,html,main,[role="main"]') || node.closest('dialog,[role="dialog"]') !== dialog)
        break;
      const hasOrderAction = Array.from(node.querySelectorAll('button')).some((button) => {
        if (button.closest(ticket) || button.closest('dialog,[role="dialog"]') !== dialog) return false;
        return orderAction.test(button.textContent.trim());
      });
      if (hasOrderAction) return node;
    }
    return input.closest(group);
  }

  function orderPurposeGroup(element) {
    const label = groupLabel(element);
    if (!label) return true;
    return (
      /^(?:order|trade)(?: (?:purpose|intent|action|mode|type|options|settings|entry|ticket|form|controls))?$/.test(label) ||
      /^(?:position (?:mode|action)|open\s*[/／]\s*close|注文(?:区分|目的|用途|設定|オプション|フォーム)?|新規\s*[/／]\s*決済)$/.test(label)
    );
  }

  // BULK's audited desktop form exposes a native Reduce Only checkbox and
  // separate buy/sell actions. Nested dialogs and unrelated position controls
  // cannot determine the semantics of the picked order.
  function bulkOperation(input) {
    const helper = globalThis.PerpAtlasBulkGuard;
    const form = helper?.ticket(input);
    if (!form || helper.actions(form).length !== 2) return 'unknown';
    const controls = Array.from(form.querySelectorAll('input[type="checkbox"],[role="checkbox"],[role="switch"]'))
      .filter(control => !control.closest('dialog,[role="dialog"],[hidden],[inert],[aria-hidden="true"]') &&
        !separateLabelledSection(control, input, form, orderPurposeGroup) && shown(control));
    let reduce;
    for (const control of controls) {
      const label = (labelText(control) || Array.from(control.labels ?? [], el => el.innerText).join(' ') ||
        control.innerText).trim();
      const checked = control instanceof HTMLInputElement
        ? (control.indeterminate ? null : control.checked)
        : ({ true: true, false: false })[control.getAttribute('aria-checked')];
      if (/^(?:reduce[- ]only|削減のみ)$/i.test(label)) {
        if (reduce !== undefined || typeof checked !== 'boolean') return 'unknown';
        reduce = checked;
      } else if (checked !== false) return 'unknown';
    }
    return reduce === true ? 'reduceOnly' : reduce === false ? 'net' : 'unknown';
  }

  function isClosing(input) {
    const scope = purposeScope(input);
    if (!scope) return false;
    for (const control of scope.querySelectorAll(purposeControl)) {
      if (
        control.closest(ticket) !== input.closest(ticket) ||
        (control instanceof HTMLInputElement && control.form !== input.form) ||
        control.closest('dialog,[role="dialog"]') !== input.closest('dialog,[role="dialog"]') ||
        control.closest('[inert],[hidden],[aria-hidden="true"]') ||
        !control.checkVisibility({ checkVisibilityCSS: true })
      )
        continue;
      const sibling = control.nextElementSibling;
      const label =
        labelText(control) ||
        (control.labels?.length && Array.from(control.labels, (el) => el.innerText).join(' ')) ||
        control.textContent.trim() ||
        (sibling?.matches('span,label') && sibling.childElementCount === 0 ? sibling.innerText : '');
      if (!closeLabel.test(label?.trim())) continue;
      const selected = control instanceof HTMLInputElement
        ? control.checked
        : ['aria-checked', 'aria-selected', 'aria-pressed'].some((key) => control.getAttribute(key) === 'true');
      if (!selected || separateLabelledSection(control, input, scope, orderPurposeGroup)) continue;
      if (control.matches('[role="tab"][aria-controls]')) {
        const root = control.getRootNode();
        const panels = control.getAttribute('aria-controls').trim().split(/\s+/);
        if (!panels.some((id) => root.getElementById(id)?.contains(input))) continue;
      }
      return true;
    }
    return false;
  }

  function read(input) {
    if (!(input instanceof HTMLInputElement) || !input.isConnected) return null;
    const scope = input.closest(ticket) ?? input.closest(group);
    if (!scope || !usable(scope)) return null;
    const owner = input.closest(ticket);
    const groups = new Map();

    for (const control of scope.querySelectorAll(native + ',' + semantic)) {
      // A dialog, nested form or externally associated control may be a different ticket.
      if (
        control.closest(ticket) !== owner ||
        control.closest('dialog,[role="dialog"]') !== input.closest('dialog,[role="dialog"]')
      )
        continue;
      if (!usable(control) || separateLabelledSection(control, input, scope, directionGroup)) continue;
      let key, state, label;
      if (control.matches(native)) {
        if (!control.name || control.form !== input.form) continue;
        const closestGroup = control.closest(group);
        if (closestGroup && scope.contains(closestGroup) && !directionGroup(closestGroup)) continue;
        key = 'radio:' + control.name;
        state = control.checked;
        label = labelText(control) || Array.from(control.labels, (el) => el.textContent).join(' ');
      } else {
        const role = control.getAttribute('role');
        const groupRole = role === 'tab' ? 'tablist' : role === 'radio' ? 'radiogroup' : 'group';
        key = control.closest('[role="' + groupRole + '"]');
        if (!key || !scope.contains(key) || !directionGroup(key)) continue;
        const flag = control.getAttribute(
          role === 'tab' ? 'aria-selected' : role === 'radio' ? 'aria-checked' : 'aria-pressed'
        );
        state = flag === 'true' ? true : flag === 'false' ? false : null;
        label = labelText(control) || control.textContent;
      }
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push({ side: side(label), state });
    }
    // Two plausible switches are ambiguous even when both currently agree.
    const plausible = [...groups.values()].filter((options) => options.some((o) => o.side));
    if (plausible.length !== 1) return null;
    const [options] = plausible;
    if (
      options.length !== 2 ||
      new Set(options.map((o) => o.side)).size !== 2 ||
      options.some((o) => !o.side || o.state === null)
    )
      return null;
    const selected = options.filter((o) => o.state);
    return selected.length === 1 ? selected[0].side : null;
  }
  globalThis.PerpAtlasDirection = Object.freeze({ read, isClosing, bulkOperation, pacificaOrder, pacificaMarket, phoenixOrder });
})();
