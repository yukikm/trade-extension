// Loaded in Chrome's isolated world. Only the field explicitly selected by the user
// is read. The venue's inputs, event handlers and order form are never written to.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const phoenix = location.origin === 'https://www.phoenix.trade';
  const pacifica = location.origin === 'https://app.pacifica.fi';
  const jupiter = location.origin === 'https://jup.ag';
  const gmtrade = location.origin === 'https://gmtrade.xyz';
  const strictOrder = phoenix || pacifica || jupiter || gmtrade;
  // The SPA may reuse these scripts across markets. Resolve the active unit
  // on each read, and compare it to the independently checked order ticket.
  const asset = () => globalThis.PerpAtlasHistoryMarket.nativeSymbol();
  const quantity = symbol => tr('注文数量（' + symbol + '）', 'order size (' + symbol + ')');
  const units = {
    get USD() { return tr('注文の想定元本（USD）', 'order notional (USD)'); },
    get PRICE() {
      return phoenix ? tr('Limit Price（USDC / ' + asset() + '）', 'Limit Price (USDC / ' + asset() + ')')
        : tr('指値価格（USD / ' + asset() + '）', 'limit price (USD / ' + asset() + ')');
    },
  };
  const unitName = unit => units[unit] ?? quantity(unit);
  const owners = new WeakMap();
  let cancelActivePicker = null;
  const pageKey = () => location.pathname + location.search + location.hash;

  function venueOrder(input) {
    const direction = globalThis.PerpAtlasDirection;
    if (jupiter) return globalThis.PerpAtlasJupiter?.order(input);
    if (gmtrade) return globalThis.PerpAtlasGMTrade?.order(input);
    if (phoenix) return direction?.phoenixOrder?.(input);
    if (pacifica) return direction?.pacificaOrder?.(input);
    return null;
  }

  function visible(element) {
    return (
      element.isConnected &&
      !element.closest('[inert], [aria-hidden="true"]') &&
      element.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
      element.getClientRects().length > 0
    );
  }

  // Labels and unit selectors can contain hidden copies for other layouts.
  function displayedText(element) {
    if (!element || !visible(element) || element.closest('[role="menu"],[role="listbox"]')) return '';
    const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT | NodeFilter.SHOW_ELEMENT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (
          node.matches('svg,img,input,textarea,select,script,style,[role="menu"],[role="listbox"]') ||
          !visible(node)
        )
          return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_SKIP;
      },
    });
    const parts = [];
    for (let node = walker.nextNode(); node; node = walker.nextNode()) parts.push(node.textContent);
    return parts.join(' ').trim();
  }

  // Read attributes and local labels, never the contents of other form controls.
  function fieldText(input, displayedOnly = false) {
    const labelledBy = (input.getAttribute('aria-labelledby') || '').split(/\s+/).slice(0, 4);
    const nearby = [];
    let node = input;
    for (let level = 0; level < 2 && node.parentElement; level++, node = node.parentElement) {
      if (node.parentElement === input.form || node.parentElement.querySelectorAll('input').length > 1) break;
      for (const sibling of node.parentElement.children) {
        if (sibling === node || !sibling.matches('span,label,div,b,strong,small')) continue;
        const text = badgeText(sibling, 48);
        if (text && visible(sibling)) nearby.push(displayedOnly ? displayedText(sibling) : text);
      }
    }
    const attributes = displayedOnly ? [] : [
      input.name,
      input.id,
      input.placeholder,
      input.title,
      input.getAttribute('aria-label'),
    ];
    const labelText = (el) => displayedOnly ? displayedText(el) : el?.textContent;
    return [
      ...attributes,
      ...nearby,
      ...Array.from(input.labels || [], labelText),
      ...labelledBy.map((id) => labelText(input.ownerDocument.getElementById(id))),
    ]
      .join(' ')
      .slice(0, 1200);
  }

  // Keep punctuation and case until units have been checked. In particular
  // a market like ABC-V2 must not authorize a field denominated in ABC.
  function labelUnits(text, symbol) {
    return text.split(/[^A-Za-z0-9._-]+/).filter(token =>
      token.toUpperCase() === symbol || /^(?:USD|USDC|USDT)$/i.test(token) ||
      (globalThis.PerpAtlasHistoryMarket.isMarketSymbol(token) &&
       !/^(?:SIZE|AMOUNT|QUANTITY|QTY|ORDER|PRICE|NOTIONAL|LIMIT|IN)$/.test(token))
    ).map(token => token.toUpperCase());
  }

  function fieldWords(input) {
    return fieldText(input)
      .replace(/([a-z])([A-Z])/g, '$1 $2')
      .replace(/[_-]/g, ' ')
      .toLowerCase();
  }

  function badgeText(element, maxLength = 33) {
    // Inspect only tiny, badge-shaped elements. A wrapper can also sit beside
    // an entire account panel; traversing that text would inspect unrelated data.
    if (element.children.length > 2) return '';
    const parts = [];
    for (const child of element.childNodes) {
      if (child.nodeType === Node.TEXT_NODE && child.length < maxLength) parts.push(child.textContent);
      else if (
        child.nodeType === Node.ELEMENT_NODE &&
        child.matches('span,b,strong') &&
        child.childNodes.length === 1 &&
        child.firstChild.nodeType === Node.TEXT_NODE &&
        child.firstChild.length < maxLength
      )
        parts.push(child.firstChild.textContent);
      else if (child.nodeType === Node.ELEMENT_NODE && child.matches('svg,img')) continue;
      else return '';
    }
    return parts.join('').trim().toUpperCase();
  }

  function denomination(input) {
    if (jupiter) return globalThis.PerpAtlasJupiter?.unit(input) || '';
    if (gmtrade) return globalThis.PerpAtlasGMTrade?.denomination(input) || '';
    if (phoenix) {
      const panel = input.closest('[role="tabpanel"][id$="-content-orderEntry"]');
      const control = input.closest('[data-input-frame-control="true"]');
      const frame = control?.closest('[data-disabled][data-state]');
      if (!panel || frame?.dataset.disabled !== 'false' || !panel.contains(frame) ||
          input.closest('dialog,[role="dialog"],[aria-disabled="true"]') ||
          input.inputMode !== 'decimal' || !input.id ||
          frame.querySelectorAll('[data-input-frame-control="true"] input').length !== 1) return '';
      const labels = Array.from(frame.querySelectorAll('label')).filter(
        (label) => label.htmlFor === input.id && visible(label)
      );
      if (labels.length !== 1) return '';
      const name = displayedText(labels[0]);
      if (input.id === 'order-size-input' && name === 'Order Size') {
        const buttons = Array.from(labels[0].parentElement.querySelectorAll(
          ':scope > [data-input-frame-action="true"] > button'
        )).filter(visible);
        return buttons.length === 1 && displayedText(buttons[0]) === asset() ? asset() : '';
      }
      // The dollar prefix is visual (aria-hidden). Its sibling mirrors the
      // number for input sizing; inspect only the dedicated prefix element.
      const prefix = control.querySelector(':scope > span > span[aria-hidden="true"]:first-child');
      if (name === 'Limit Price' && prefix?.textContent.trim() === '$' &&
          prefix.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) && prefix.getClientRects().length)
        return 'PRICE';
      return '';
    }
    if (pacifica) {
      // Amount has an adjacent unit. The limit price wraps USD one level
      // deeper beside the Mid shortcut. Never use a neighbouring field's unit.
      const badges = Array.from(input.parentElement.querySelectorAll(
        ':scope > div > span:only-child, :scope > div > div > span:last-child'
      )).filter(visible);
      if (badges.length !== 1 || badges[0].childElementCount) return '';
      return badgeText(badges[0]);
    }
    return localUnit(input).unit;
  }

  function localUnit(input) {
    // A nearby standalone unit badge often changes while React retains the input.
    // Check only immediate siblings of the input/wrapper to avoid a page-wide guess.
    const bulk = location.hostname === 'app.bulk.trade';
    const unitToken = token => token === '%' || globalThis.PerpAtlasHistoryMarket.isMarketSymbol(token);
    const seen = new Set();
    let menu = false;
    let node = input;
    for (let level = 0; level < 2 && node.parentElement; level++, node = node.parentElement) {
      if (bulk && node.parentElement.querySelectorAll('input').length > 1) break;
      for (const sibling of node.parentElement.children) {
        if (sibling === node || sibling.matches('input,textarea,select,script,style') || !visible(sibling)) continue;
        // BULK wraps the visible denomination and caret in a Headless UI menu button.
        // Read only that trigger, never the menu of alternative units or other controls.
        const triggers = sibling.matches('[aria-haspopup="menu"]')
          ? [sibling]
          : Array.from(sibling.querySelectorAll(':scope > div > [aria-haspopup="menu"]')).filter(visible);
        if (triggers.length) {
          menu = true;
          for (const trigger of triggers) {
            const token = displayedText(trigger).toUpperCase();
            if (unitToken(token)) seen.add(token);
            else if (bulk) return { unit: null, menu }; // A label cannot override an unreadable selector.
          }
        } else if (badgeText(sibling)) {
          const token = displayedText(sibling);
          if (token === '%' || (unitToken(token.toUpperCase()) && labelUnits(token, asset()).length)) seen.add(token.toUpperCase());
        }
      }
      if (!bulk && seen.size) break;
    }
    return { unit: [...seen].sort().join('/'), menu };
  }

  function checkField(input, unit, changedMarket = false) {
    if (
      !(input instanceof HTMLInputElement) ||
      !['text', 'number'].includes(input.type) ||
      input.matches(':disabled') ||
      input.readOnly ||
      !visible(input)
    )
      return tr('表示中の編集可能な数値入力欄を選んでください。', 'Select a visible, editable number field.');
    if (!['', 'off', 'on'].includes(input.autocomplete)) return tr('取引注文の数値欄を選んでください。', 'Select a number field on the order form.');
    const symbol = asset();
    if (!symbol || ![symbol, 'USD', 'PRICE'].includes(unit))
      return tr('選択した単位と市場が一致しません。', 'The selected unit does not match the market.');
    if (jupiter || gmtrade) {
      if (denomination(input) === unit) return '';
      if (jupiter) return unit === 'PRICE' ? tr('Jupiterの指値価格欄を選んでください。', 'Select the limit price field on Jupiter.') : tr('JupiterのAmount（担保）欄を選んでください。', 'Select the Amount (collateral) field on Jupiter.');
      return unit === 'PRICE' ? tr('GMTradeの指値（Limit）の価格（Price）欄を選んでください。', 'Select the Price field under Limit on GMTrade.') : tr('GMTradeのサイズ（Size）欄と表示単位を確認してください。', 'Check the Size field and its unit on GMTrade.');
    }
    if (phoenix) {
      const shownUnit = denomination(input);
      if (unit === 'PRICE') return shownUnit === 'PRICE' ? '' : tr('PhoenixのLimit Price（$）欄を選んでください。', 'Select the Limit Price ($) field on Phoenix.');
      if (shownUnit === symbol && unit === symbol) return '';
      return tr('PhoenixのOrder Sizeの単位を' + symbol + 'に切り替え、数量欄を選んでください。', 'Switch Order Size to ' + symbol + ' on Phoenix, then select the field.');
    }
    if (pacifica) {
      const ticket = input.closest('#placeorder-section');
      const expectedField = unit === 'PRICE' ? 'Price' : 'Amount';
      if (!ticket || ticket.closest('dialog,[role="dialog"]') !== input.closest('dialog,[role="dialog"]') ||
          input.placeholder !== expectedField)
        return tr('Pacificaの注文フォーム内の' + expectedField + '欄を選んでください。',
          'Select the ' + expectedField + ' field on the Pacifica order form.');
      if (!denomination(input)) return tr('Pacificaの入力欄に表示された単位を確認できません。', 'Could not verify the unit shown in the Pacifica field.');
    }
    const words = fieldWords(input);
    const forbidden =
      /password|passphrase|mnemonic|seed phrase|private key|secret|\b(pin|otp|code|cvv|cvc|card|phone|email|wallet|address|search|leverage|margin|collateral|contracts?|lots?|deposit|withdraw|balance|percent|percentage|take profit|stop loss|trigger)\b|パスワード|認証|アドレス|証拠金|担保|レバレッジ|契約枚数|枚数|ロット|入金|出金|残高|割合|利確|損切/;
    if (forbidden.test(words))
      return tr('この欄は対象外です。注文数量・想定元本または指値価格の欄を選んでください。', 'Unsupported field. Select the order size, notional or limit price field.');
    const isPrice = /\bprice\b|価格|指値/.test(words);
    const isAmount = /\b(size|amount|quantity|notional|qty)\b|数量|想定元本/.test(words);
    if ((unit !== 'PRICE' && isPrice) || (unit === 'PRICE' && isAmount))
      return tr(unitName(unit) + ' の欄を選んでください。', 'Select the ' + unitName(unit) + ' field.');
    const numericControl =
      input.type === 'number' ||
      ['numeric', 'decimal'].includes(input.inputMode) ||
      /^0(?:[.,]0+)?$/.test(input.placeholder.trim()) ||
      isPrice ||
      isAmount;
    if (!numericControl) return tr('数値欄を特定できません。注文画面の数量または価格欄を選び直してください。', 'Could not identify a number field. Reselect the size or price field on the order form.');
    const bulkSize = location.hostname === 'app.bulk.trade' && unit !== 'PRICE';
    // A USD field alone cannot identify its market during a BULK route change.
    // Verify the native Perp heading for new markets and reject mismatched
    // headings on SOL, retaining compatibility with older SOL layouts.
    if (location.hostname === 'app.bulk.trade') {
      const headings = Array.from(document.querySelectorAll('h1')).filter(node =>
        visible(node) && (/^[A-Za-z0-9._-]+-USD$/.test(node.innerText.trim()) ||
          node.parentElement.querySelector(':scope > div > h4')?.innerText.trim() === 'Perp'));
      if ((headings.length || changedMarket || symbol !== 'SOL') &&
          (headings.length !== 1 || headings[0].innerText.trim() !== symbol + '-USD'))
        return tr('BULKの表示銘柄を確認して注文欄を選び直してください。', 'Check the displayed BULK market and reselect the order field.');
    }
    const labels = labelUnits(fieldText(input, bulkSize), symbol);
    if (unit !== 'PRICE' && labels.some(word => word !== unit)) {
      return tr('入力欄に記載された単位を確認してください。', 'Check the unit shown in the field.');
    }
    if (unit === 'PRICE' && labels.length &&
        (!labels.includes('USD') || labels.some(word => word !== 'USD' && word !== symbol))) {
      return tr('USD / ' + symbol + ' 表示の指値価格を選んでください。', 'Select the limit price in USD / ' + symbol + '.');
    }
    const { unit: badge, menu } = location.hostname === 'app.bulk.trade'
      ? localUnit(input) : { unit: denomination(input) };
    // A USD size selector switches the base quantity to notional. It never
    // denotes a limit price, even on an otherwise unlabelled field.
    if (menu && unit === 'PRICE')
      return tr('数量の単位を切り替える欄は指値価格に使えません。', 'A size unit selector cannot be used as a limit price.');
    const expected = unit === 'PRICE' ? 'USD' : unit;
    if (badge && badge !== expected)
      return tr('表示単位 ' + badge + ' と選択した単位 ' + expected + ' が一致しません。',
        'The displayed unit (' + badge + ') does not match the selected unit (' + expected + ').');
    if (bulkSize && (badge === null || (!badge && !labels.length)))
      return tr('BULKの注文数量欄に表示されている単位を確認できません。', 'Could not verify the unit in the BULK order size field.');
    return '';
  }

  function amount(input) {
    const raw = input.value.trim();
    if (!/^(?:(?:\d+|\d{1,3}(?:,\d{3})+)(?:\.\d*)?|\.\d+)$/.test(raw) || raw.length > 40) return null;
    const value = Number(raw.replaceAll(',', ''));
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  function signature(input) {
    return JSON.stringify([
      input.type,
      input.name,
      input.id,
      input.inputMode,
      phoenix || gmtrade || jupiter ? '' : fieldWords(input),
      denomination(input),
    ]);
  }

  // A saved mapping contains only fixed enums and SHA-256 digests. Query and hash
  // parameters are never used as storage keys. Unrecognized routes have no saved scope.
  function mappingKey(kind) {
    if (
      location.origin !== 'https://app.bulk.trade' ||
      !['size', 'price'].includes(kind) ||
      !asset() ||
      location.search ||
      location.hash ||
      window !== window.top
    )
      return null;
    const route = asset().toLowerCase() + (location.pathname.endsWith('/') ? '-usd-slash' : '-usd');
    return 'perp-atlas:binding:v1:bulk:' + route + ':' + kind;
  }

  function identifier(input) {
    if (input.getRootNode() !== document) return null;
    const stable = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
    if (stable.test(input.id)) {
      return document.querySelectorAll('#' + CSS.escape(input.id)).length === 1 ? ['id', input.id] : null;
    }
    if (stable.test(input.name) && document.getElementsByName(input.name).length === 1) {
      return ['name', input.name];
    }
    return null;
  }

  function fieldEvidence(input, unit, check) {
    const identity = identifier(input);
    const form = input.closest('form,[role="form"]');
    if (!identity || !form || check(input, unit)) return null;
    const ids = (input.getAttribute('aria-labelledby') || '').trim().split(/\s+/).filter(Boolean);
    const labels = Array.from(input.labels || []).filter((el) => visible(el) && form.contains(el));
    const referenced = ids.map((id) => document.getElementById(id));
    if (referenced.some((el) => !el || !visible(el) || !form.contains(el))) return null;
    // innerText of the actual labels captures visible denominations, including a
    // label's suffix. aria-label alone isn't evidence for a visible unit.
    const shown = [...labels, ...referenced]
      .map((el) => el.innerText.trim())
      .join(' ')
      .trim();
    const label = (
      referenced.length
        ? referenced.map((el) => el.innerText.trim()).join(' ')
        : input.getAttribute('aria-label') || shown
    )
      .replace(/\s+/g, ' ')
      .trim();
    if (!label || label.length > 128) return null;
    const amountName = /\b(size|amount|quantity|qty|notional)\b|数量|想定元本/i;
    const priceName = /\bprice\b|指値|価格/i;
    if (!(unit === 'PRICE' ? priceName : amountName).test(label)) return null;
    const badge = denomination(input);
    const shownUnits = labelUnits(shown, asset());
    const expected = unit === 'PRICE' ? 'USD' : unit;
    if (badge !== expected && !shownUnits.includes(expected)) return null;
    if (shownUnits.some(token => token !== expected && !(unit === 'PRICE' && token === asset()))) return null;
    return {
      identity,
      meaning: [
        input.type,
        input.inputMode,
        unit,
        label,
        badge,
        shown,
        form.id,
        form.getAttribute('aria-label'),
      ],
    };
  }

  async function digest(value) {
    const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value)));
    return Array.from(new Uint8Array(bytes), (x) => x.toString(16).padStart(2, '0')).join('');
  }

  function create({ onChange = () => {}, ignoreTarget = () => false, changedMarket = false } = {}) {
    const check = (input, unit) => checkField(input, unit, changedMarket);
    const mappingEvidence = (input, unit) => fieldEvidence(input, unit, check);
    let target = null,
      unit = null,
      picking = false,
      previous = null,
      monitor,
      observer,
      originalScope;
    let mark,
      instruction,
      trap,
      consumed = false;
    let state = {
      status: 'idle',
      unit: null,
      value: null,
      side: null,
      message: tr('注文欄を選択してください。', 'Select an order field.'),
    };
    let epoch = 0;
    let pendingWrite = Promise.resolve();
    const snapshot = () => ({ ...state });
    function publish(status, selectedUnit, value, message, side = null, displayedSize = null, evidence = null) {
      // Preserve sub-ULP changes through both live calculations and the final save check.
      const rawValue = evidence?.rawValue ?? null;
      const positionOrder = evidence?.positionOrder ?? null;
      const fingerprint = evidence ? JSON.stringify([evidence, side, originalScope]) : null;
      const next = { status, unit: selectedUnit, value, message, side, rawValue, displayedSize, positionOrder, fingerprint,
        mode:evidence?.mode ?? null };
      if (
        state.status === status &&
        state.unit === selectedUnit &&
        state.value === value &&
        state.fingerprint === fingerprint &&
        state.displayedSize === displayedSize &&
        state.side === side &&
        state.message === message
      )
        return;
      state = next;
      onChange(snapshot());
    }
    function stopTracking() {
      clearInterval(monitor);
      observer?.disconnect();
      if (target) {
        owners.delete(target);
        target.removeEventListener('input', sync);
        target.removeEventListener('change', sync);
      }
      target = null;
      previous = null;
      unit = null;
    }
    function stopPicker() {
      if (!picking) return;
      picking = false;
      if (cancelActivePicker === cancelPick) cancelActivePicker = null;
      trap?.abort();
      mark?.remove();
      mark = null;
    }
    function lost(message) {
      epoch++;
      const last = unit;
      stopPicker();
      stopTracking();
      publish('lost', last, null, message);
    }
    function cancelPick() {
      if (!picking) return;
      stopPicker();
      if (target) sync();
      else publish('idle', null, null, tr('注文欄の選択を取り消しました。', 'Field selection canceled.'));
    }
    function bind(input, selectedUnit) {
      epoch++;
      stopPicker();
      stopTracking();
      target = input;
      unit = selectedUnit;
      originalScope = pageKey();
      previous = {
        parent: input.parentElement,
        form: input.form || input.closest('[role="form"]'),
        dialog: input.closest('dialog,[role="dialog"]'),
        id: input.id,
        name: input.name,
        signature: signature(input),
      };
      owners.set(input, api);
      target.addEventListener('input', sync);
      target.addEventListener('change', sync);
      // Order-size sliders and React controlled updates can write the value
      // property without an input event. Poll only the selected element.
      monitor = setInterval(sync, 300);
      observer = new MutationObserver(sync);
      if (previous.parent)
        observer.observe(previous.parent, {
          childList: true,
          subtree: true,
          characterData: true,
          attributes: true,
        });
      sync();
    }
    function sync() {
      if (!target) return;
      if (pageKey() !== originalScope)
        return lost(tr('取引画面が切り替わりました。注文欄を選び直してください。', 'The trading page changed. Reselect the order field.'));
      if (!target.isConnected) {
        // Rebind only a uniquely identifiable replacement under the same live parent.
        // A full ticket remount, unnamed control or semantic change needs a new pick.
        const { parent, id, name } = previous;
        const candidates =
          parent?.isConnected && (id || name)
            ? Array.from(parent.children).filter(
                (input) =>
                  input instanceof HTMLInputElement &&
                  input.id === id &&
                  input.name === name &&
                  !owners.has(input)
              )
            : [];
        if (
          candidates.length === 1 &&
          (candidates[0].form || candidates[0].closest('[role="form"]')) === previous.form &&
          candidates[0].closest('dialog,[role="dialog"]') === previous.dialog &&
          !check(candidates[0], unit) &&
          signature(candidates[0]) === previous.signature
        ) {
          bind(candidates[0], unit);
        } else lost(tr('選択した注文欄が置き換わりました。注文欄を選び直してください。', 'The selected order field was replaced. Reselect it.'));
        return;
      }
      if (
        target.parentElement !== previous.parent ||
        (target.form || target.closest('[role="form"]')) !== previous.form ||
        target.closest('dialog,[role="dialog"]') !== previous.dialog ||
        check(target, unit) ||
        signature(target) !== previous.signature
      )
        return lost(tr('欄の表示・用途・単位が変わりました。注文欄を選び直してください。', 'The field display, purpose or unit changed. Reselect the order field.'));
      if (picking) return;
      const order = venueOrder(target);
      if (order?.status === 'lost') return lost(order.message);
      const bulkOperation = !strictOrder ? globalThis.PerpAtlasDirection?.bulkOperation?.(target) : null;
      const reducing = bulkOperation === 'reduceOnly' || order?.status === 'closing' && order.operation === 'reduceOnly';
      if (strictOrder && order?.status !== 'bound' && !reducing) {
        publish(order?.status || 'held', unit, null, order?.message || tr('取引所の注文の状態を確認できません。', 'Could not verify the order status on the exchange.'));
        return;
      }
      if (order && unit === 'PRICE' && order.mode !== 'Limit') {
        publish('held', unit, null, tr('取引所のLimit注文で指値価格を選んでください。', 'Select the price field in a Limit order on the exchange.'));
        return;
      }
      if (phoenix && (target.matches(':invalid,[aria-invalid="true"]') ||
          target.closest('[data-disabled][data-state]')?.matches('[data-state="error"],[aria-invalid="true"]'))) {
        publish('held', unit, null, tr('Phoenixの選択した欄に入力エラーがあります。値を修正してください。', 'Correct the value in the selected Phoenix field.'));
        return;
      }
      if (target.matches(':invalid,[aria-invalid="true"]') && reducing) {
        publish('held', unit, null, tr('注文欄の入力エラーを修正してください。', 'Correct the input error in the order field.'));
        return;
      }
      if (!order && !reducing && unit !== 'PRICE' && globalThis.PerpAtlasDirection?.isClosing?.(target)) {
        publish('closing', unit, null, tr('決済専用の注文では、新規建玉の損益試算と計画の保存を休止します。', 'New position estimates and plan saving are paused for reduce-only orders.'));
        return;
      }
      // Jupiter shows a rounded base size in a separate summary. Preserve
      // those display digits without treating them as the native input.
      const displayedSize = jupiter && unit !== 'PRICE' ? globalThis.PerpAtlasJupiter?.quantityDigits(target) ?? null : null;
      const value = jupiter
        ? unit === 'PRICE' ? globalThis.PerpAtlasJupiter?.price(target) ?? null
          : displayedSize == null ? null : Number(displayedSize)
        : amount(target);
      const direction = unit === 'PRICE' ? null : order?.side ?? globalThis.PerpAtlasDirection?.read(target);
      const side = direction === 'long' || direction === 'short' ? direction : null;
      const digits = value === null ? null : target.value.trim().replace(/^\$/, '').replaceAll(',', '').replace(/^\./, '0.').replace(/\.$/, '');
      const rawValue = jupiter && unit !== 'PRICE' ? null : digits;
      let positionOrder = null;
      if (unit !== 'PRICE' && value !== null) {
        const size = { kind: jupiter ? 'displayed' : unit === 'USD' ? 'usd' : 'base', raw: displayedSize ?? rawValue };
        let ticket = { operation: 'unknown' };
        if (reducing) ticket = { operation: 'reduceOnly' };
        else if (jupiter || gmtrade) ticket = { operation: 'open', leg: side };
        else if (pacifica || phoenix) ticket = { operation: 'net' };
        else if (bulkOperation) ticket = { operation: bulkOperation };
        positionOrder = { size, ticket };
      }
      publish(
        reducing ? 'closing' : 'bound',
        unit,
        reducing ? null : value,
        reducing ? order?.message ?? tr('決済専用の注文です。', 'This is a reduce-only order.') : value === null ? tr('注文欄に正の数値を入力してください。', 'Enter a positive number in the order field.')
          : tr(unitName(unit) + ' の入力に連動しています。', 'Linked to the ' + unitName(unit) + ' field.'),
        side,
        displayedSize,
        { rawValue, positionOrder, mode: order?.mode ?? null, fieldDigits: digits }
      );
    }
    function pick(selectedUnit) {
      if (!Object.hasOwn(units, selectedUnit) && (!selectedUnit || selectedUnit !== asset())) throw new TypeError(tr('未知の単位です。', 'Unknown unit.'));
      startPicker(selectedUnit);
    }
    function pickSize() {
      startPicker(null);
    }
    function pickerPrompt(selectedUnit) {
      if (jupiter && selectedUnit !== 'PRICE')
        return tr('JupiterのAmount（担保）欄をクリックしてください。', 'Click the Amount (collateral) field on Jupiter.');
      if (selectedUnit !== null)
        return tr('取引所の ' + unitName(selectedUnit) + ' 欄をクリックしてください。',
          'Click the ' + unitName(selectedUnit) + ' field on the exchange.');
      if (phoenix) return tr('PhoenixのOrder Size（' + asset() + '）欄をクリックしてください。', 'Click the Order Size (' + asset() + ') field on Phoenix.');
      if (pacifica) return tr('PacificaのAmount欄をクリックしてください。', 'Click the Amount field on Pacifica.');
      if (gmtrade) return tr('GMTradeのサイズ（Size）欄をクリックしてください。', 'Click the Size field on GMTrade.');
      return tr('BULKの注文数量欄をクリックしてください。', 'Click the order size field on BULK.');
    }
    function startPicker(selectedUnit) {
      epoch++;
      if (consumed || window !== window.top) return;
      if (target && pageKey() !== originalScope) reset();
      cancelActivePicker?.();
      cancelActivePicker = cancelPick;
      originalScope = pageKey();
      picking = true;
      const prompt = pickerPrompt(selectedUnit);
      publish('picking', selectedUnit, null, prompt);
      mark = document.createElement('aside');
      mark.lang = globalThis.PerpAtlasI18n?.language || 'ja';
      const shadow = mark.attachShadow({ mode: 'closed' });
      const style = document.createElement('style');
      style.textContent =
        ':host{all:initial;position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483647;max-width:calc(100vw - 24px)}.tip{display:flex;align-items:center;gap:12px;background:#142638;color:#fff;border:1px solid #98b1c5;border-radius:8px;padding:9px 12px;box-shadow:0 2px 10px #0003;font:600 13px/1.5 system-ui,sans-serif}button{font:inherit;cursor:pointer;color:white;background:transparent;border:1px solid #98b1c5;border-radius:4px;padding:3px 8px;white-space:nowrap}';
      const tip = document.createElement('div');
      tip.className = 'tip';
      instruction = document.createElement('span');
      instruction.setAttribute('role', 'status');
      instruction.textContent = prompt;
      const cancel = document.createElement('button');
      cancel.type = 'button';
      cancel.textContent = tr('キャンセル', 'Cancel');
      cancel.setAttribute('aria-keyshortcuts', 'Escape');
      cancel.title = 'Esc';
      cancel.addEventListener('click', cancelPick);
      tip.append(instruction, cancel);
      shadow.append(style, tip);
      document.documentElement.append(mark);
      trap = new AbortController();
      const options = { capture: true, signal: trap.signal };
      function select(event) {
        if (!event.isTrusted || !picking) return;
        if (pageKey() !== originalScope) return reset();
        const input = event.composedPath()[0];
        if (!(input instanceof HTMLInputElement) || ignoreTarget(event.target) || event.target === mark)
          return;
        let chosen = selectedUnit, problem;
        if (selectedUnit === null) {
          // Resolve only this trusted selection. An unlabelled USD field that
          // also passes the limit-price check cannot establish a size.
          const matches = [asset(), 'USD', 'PRICE'].filter(candidate => !check(input, candidate));
          if (matches.length === 1 && matches[0] !== 'PRICE') chosen = matches[0];
          else problem = tr('数量の単位を確認できません。', 'Could not verify the size unit. ') + prompt;
        } else problem = check(input, selectedUnit);
        if (!problem && owners.has(input) && owners.get(input) !== api)
          problem = tr('この欄は別の値に連動しています。', 'This field is already linked to another value.');
        if (!problem && strictOrder) {
          const order = venueOrder(input);
          if (order?.status === 'lost') problem = order.message;
        }
        if (problem) {
          instruction.textContent = problem;
          if (selectedUnit === null) publish('picking', null, null, problem);
          return;
        }
        if (event.type === 'keydown') event.preventDefault();
        // A picker click on a field is only observed; normal focus and editing continue.
        bind(input, chosen);
      }
      window.addEventListener('click', select, options);
      window.addEventListener(
        'keydown',
        (event) => {
          if (event.key === 'Escape') cancelPick();
          else if (event.key === ' ' && !event.repeat) select(event);
        },
        options
      );
    }
    function reset() {
      epoch++;
      stopPicker();
      stopTracking();
      publish('idle', null, null, tr('注文欄を選択してください。', 'Select an order field.'));
    }
    function destroy() {
      consumed = true;
      reset();
      window.removeEventListener('pagehide', reset);
    }
    window.addEventListener('pagehide', reset);
    function refresh() {
      sync();
      return snapshot();
    }
    async function remember() {
      const local = globalThis.chrome?.storage?.local;
      const key = mappingKey(unit === 'PRICE' ? 'price' : 'size');
      const input = target;
      if (!local || !key || state.status !== 'bound' || !input) return false;
      const evidence = mappingEvidence(input, unit);
      if (!evidence) return false;
      const activeEpoch = epoch,
        selectedUnit = unit,
        scope = pageKey();
      const [field, meaning] = await Promise.all([digest(evidence.identity), digest(evidence.meaning)]);
      const write = pendingWrite.then(async () => {
        const current =
          target === input &&
          epoch === activeEpoch &&
          pageKey() === scope &&
          mappingEvidence(input, selectedUnit);
        if (!current || JSON.stringify(current) !== JSON.stringify(evidence)) return false;
        await local.set({ [key]: { version: 1, unit: selectedUnit, field, meaning } });
        return true;
      });
      pendingWrite = write.catch(() => {});
      return write;
    }

    async function restore(kind) {
      const local = globalThis.chrome?.storage?.local;
      const key = mappingKey(kind);
      const result = { saved: false, restored: false };
      if (!local || !key || consumed) return result;
      const activeEpoch = epoch,
        scope = pageKey();
      const current = () => activeEpoch === epoch && !target && !picking && !consumed && pageKey() === scope;
      await pendingWrite;
      const record = (await local.get(key))[key];
      if (!record) return result;
      result.saved = true;
      const hash = /^[a-f0-9]{64}$/;
      if (
        !current() ||
        record.version !== 1 ||
        !hash.test(record.field) ||
        !hash.test(record.meaning) ||
        !(kind === 'price' ? ['PRICE'] : [asset(), 'USD']).includes(record.unit)
      )
        return result;
      const fields = document.querySelectorAll('input:not([type]),input[type=text],input[type=number]');
      if (fields.length > 200) return result;
      // Labels and values from other fields are not used to match. First look for
      // an exact unique structural identifier, then recheck only its live semantics.
      const matches = (
        await Promise.all(
          Array.from(fields, async (input) => {
            const id = identifier(input);
            return id && (await digest(id)) === record.field ? input : null;
          })
        )
      ).filter(Boolean);
      if (!current() || matches.length !== 1 || owners.has(matches[0])) return result;
      const input = matches[0],
        evidence = mappingEvidence(input, record.unit);
      if (!evidence) return result;
      const [fieldHash, meaningHash] = await Promise.all([digest(evidence.identity), digest(evidence.meaning)]);
      if (fieldHash !== record.field || meaningHash !== record.meaning) return result;
      if (
        !current() ||
        owners.has(input) ||
        JSON.stringify(mappingEvidence(input, record.unit)) !== JSON.stringify(evidence)
      )
        return result;
      bind(input, record.unit);
      result.restored = true;
      return result;
    }

    async function forget(kind) {
      const key = mappingKey(kind),
        local = globalThis.chrome?.storage?.local;
      epoch++;
      if (!local || !key) return false;
      const write = pendingWrite.then(() => local.remove(key));
      pendingWrite = write.catch(() => {});
      await write;
      return true;
    }
    const canRemember = () => Boolean(target && state.status === 'bound' && mappingEvidence(target, unit));
    function orderSnapshot() {
      const state = refresh();
      return { ...state, input: target, rawValue: state.rawValue ?? null };
    }
    const api = { orderSnapshot, pick, pickSize, cancelPick, reset, destroy, snapshot, refresh, canRemember, remember, restore, forget,
      tracks: input => target === input };
    return api;
  }
  // Identify the control without reading its contents or implicitly binding it.
  function isOrderField(input) {
    if (!(input instanceof HTMLInputElement) || !['number', 'text'].includes(input.type)) return false;
    if (!strictOrder && !/\b(size|quantity|qty|notional|amount|price)\b|数量|元本|価格|指値/i.test(fieldWords(input))) {
      // BULK's native size control may have only a unit menu and no label.
      if (location.hostname !== 'app.bulk.trade' || !input.closest('#orderForm') || input.inputMode !== 'decimal') return false;
      const { menu, unit } = localUnit(input);
      return menu && !checkField(input, unit);
    }
    return [asset(), 'USD', 'PRICE'].some(unit => !checkField(input, unit));
  }
  globalThis.PerpAtlasBinding = Object.freeze({ create, isOrderField });
})();
