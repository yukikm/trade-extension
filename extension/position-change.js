// Local, linear close scenarios for the isolated trading panel and dashboard.
// No wallet lookup, persistence, exchange DOM edits or order-routing hooks.
(() => {
  if (globalThis.PerpAtlasPositionChange) return;
  const { decimal } = globalThis.PerpAtlasOrderDecision;
  const ONE = 10n ** 18n;
  const text = (value, places) => {
    const digits = (value < 0n ? -value : value).toString().padStart(places + 1, '0');
    const tail = digits.slice(-places).replace(/0+$/, '');
    return (value < 0n ? '-' : '') + digits.slice(0, -places) + (tail ? '.' + tail : '');
  };
  const read = value => decimal(typeof value === 'string' ? value.trim().replace(/^\./, '0.') : value);
  const sides = ['long', 'short'];
  function calculate(input) {
    const { heldSide, orderSide, execution } = input;
    if (!sides.includes(heldSide) || !sides.includes(orderSide) || !['net', 'reduceOnly'].includes(execution))
      return { reason:'side' };
    if (heldSide === orderSide) return { reason:'add' };
    const [held, basis, order, reference] = [input.held, input.basis, input.order, input.reference].map(read);
    if ([held, basis, order, reference].some(v => v == null || v <= 0n || v > 1_000_000_000n * ONE))
      return { reason:'amount' };
    const fee = read(input.fee), slip = read(input.slip);
    if ([fee, slip].some(v => v == null || v < 0n || v > 100n * ONE)) return { reason:'cost' };
    if (execution === 'reduceOnly' && order > held) return { reason:'oversize' };
    const closed = order < held ? order : held;
    const added = order - closed;
    const sign = heldSide === 'long' ? 1n : -1n;
    // Price has 18+22 places, notional 18+18+22, and fees an additional
    // 22. Retain every digit through leg allocation and subtraction.
    return {
      type: added ? 'reverse' : held === closed ? 'close' : 'reduce',
      closed: text(closed, 18), remaining: text(held - closed, 18), added: text(added, 18),
      ...closingFill({ reference, basis, sign, slip, closed, added, fee, places: 18 }),
    };
  }

  // The position itself supplies both the closing side and the exact size.
  // An unrelated draft order must never turn this estimate into a reversal.
  function fullClose({ heldSide, held, basis, reference, fee, slip }, limitSide) {
    const orderSide = heldSide === 'long' ? 'short' : 'long';
    return calculate({ heldSide, held, basis, reference, fee, slip: limitSide === orderSide ? '0' : slip,
      orderSide, order: held, execution: 'reduceOnly' });
  }

  function closingFill({ reference, basis, sign, slip, closed, added, fee, places }) {
    const bp = 10n ** BigInt(places + 4);
    const price = reference * (bp - sign * slip);
    const gross = sign * (price - basis * bp) * closed;
    const closingFee = price * closed * fee;
    return {
      price: text(price, 2 * places + 4), gross: text(gross, 3 * places + 4),
      closingFee: text(closingFee, 4 * places + 8), realized: text(gross * bp - closingFee, 4 * places + 8),
      openingNotional: text(price * added, 3 * places + 4), openingFee: text(price * added * fee, 4 * places + 8),
    };
  }

  function create({ symbol, overlay = false }) {
    if (!globalThis.PerpAtlasHistoryMarket.isMarketSymbol(symbol)) throw new RangeError('Unknown position market');
    const { tr } = globalThis.PerpAtlasI18n;
    const format = new Intl.NumberFormat(tr('ja-JP','en-US'), { maximumFractionDigits:18 });
    const usd = new Intl.NumberFormat('en-US', { style:'currency', currency:'USD' });
    const money = amount => {
      // Round the exact decimal string only once, including near half a cent.
      if (holding?.basisQuote === 'USDC') {
        const rounded = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(amount);
        return (Number(rounded.replaceAll(',', '')) === 0 && amount !== '0' ? (amount.startsWith('-') ? '−' : '') + '<0.01' : rounded) + ' USDC';
      }
      const formatted = usd.format(amount);
      const negative = amount.startsWith('-');
      return amount !== '0' && formatted === usd.format(negative ? -0 : 0)
        ? (negative ? '−' : '') + '<$0.01' : formatted;
    };
    const el = (tag, label, cls) => {
      const node = document.createElement(tag);
      if (label) node.textContent = label;
      if (cls) node.className = cls;
      return node;
    };
    const root = el('details', '', 'position-change');
    root.id = 'position-change';
    const grid = el('div', '', 'fields');
    const output = () => {
      const node = el('div', '', 'position-result');
      node.setAttribute('role','status');
      node.setAttribute('aria-atomic','true');
      return node;
    };
    const result = output(), alternate = output(), primary = output();
    alternate.dataset.positionComparison = '';
    primary.id = 'change-full';
    const note = text => el('small', text, 'note');
    const inputs = {}, edited = new Set();
    let latest = {}, holding = null, manual = null;
    // A visible row is a local estimate only. It never becomes an account
    // snapshot or an input to an order, a saved plan or a safeguard.
    let screenPosition = null, useManual = false, openedScreen = false;
    const fromScreen = () => !!holding && holding === screenPosition;
    function field(key, title, options) {
      const label = el('label', title);
      const control = el(options ? 'select' : 'input');
      if (options) {
        for (const [value, name] of options) control.append(new Option(name,value));
      } else {
        control.inputMode = 'decimal';
        control.maxLength = 40;
      }
      control.autocomplete = 'off';
      control.id = 'change-' + key;
      label.append(control);
      inputs[key] = control;
      control.addEventListener('input', () => {
        if (['heldSide','held','basis'].includes(key)) useManual = true;
        edited.add(key);
        draw();
      });
      return label;
    }
    const row = (...fields) => {
      const pair = el('div', '', 'row two');
      pair.append(...fields);
      return pair;
    };
    const empty = ['', tr('選択', 'Select')];
    const reset = el('button', overlay ? tr('注文欄の値に戻す','Reset order') : tr('入力を消して再連携', 'Reset and relink'));
    reset.type = 'button';
    reset.onclick = () => {
      for (const key of overlay ? ['orderSide','order','execution','compare'] : Object.keys(inputs)) {
        edited.delete(key);
        inputs[key].value = '';
      }
      inputs.execution.value = 'net';
      sync(latest);
      (overlay ? inputs.orderSide : inputs.heldSide).focus();
    };
    const full = el('button', tr('保有数量を全決済に使う', 'Use full size'));
    full.type = 'button';
    full.onclick = () => {
      inputs.order.value = holding?.quantity ?? inputs.held.value;
      edited.add('order');
      draw();
    };
    const source = note(''), positionSource = note('');
    const toManual = el('button', tr('手入力に切り替え', 'Enter manually'));
    const toScreen = el('button', tr('画面の保有分を使う', 'Use on-screen position'));
    const screenSize = el('b', '', 'private-amount'), screenEntry = el('b', '', 'private-amount');
    const screenBasis = el('div', '', 'screen-basis');
    const position = row(field('heldSide', tr('保有方向', 'Position side'), [empty, ['long',tr('ロング','Long')], ['short',tr('ショート','Short')]]),
      field('held', tr('保有数量','Held size') + ' · ' + symbol));
    const reference = field('reference', tr('決済想定価格 · USD','Exit quote · USD'));
    const quote = el('label'), quoteValue = el('button', '', 'private-amount');
    const prices = row(field('basis', tr('平均建値 · USD','Avg. entry · USD')), reference);
    const restorePrice = el('button', tr('試算の価格に戻す', 'Use simulator price'));
    const order = row(field('orderSide', tr('注文方向','Order side'), [empty, ['long',tr('買い','Buy')], ['short',tr('売り','Sell')]]),
      field('order', tr('注文数量','Order size') + ' · ' + symbol));
    const costs = row(field('fee', overlay ? tr('決済手数料 · %','Closing fee · %') : tr('片道手数料 · bp','Fee per side · bp')),
      field('slip', overlay ? tr('価格のずれ · %','Slippage · %') : tr('滑り · bp','Slippage · bp')));
    const orderOptions = [
      field('execution', tr('決済の扱い','Execution'), [['net',tr('相殺後の超過分は反転','Reverse excess size')],['reduceOnly',tr('決済専用','Reduce only')]]),
      field('compare', tr('比較する注文数量（任意）','Compare order size (optional)') + ' · ' + symbol),
      source, row(full,reset), result, alternate];
    const exclusions = note(tr('決済分の損益から今回の決済手数料だけを引きます。既払い費用、資金調達、借入、清算、反転後の値動きは含みません。',
      'Deducts only this closing fee. Excludes prior costs, funding, borrowing, liquidation and subsequent price moves.'));
    const breakdown = el('div'), costTitle = el('summary'), restoreCosts = el('button', tr('試算の費用に戻す','Use simulator costs'));
    if (overlay) {
      const switcher = el('div', '', 'change-source');
      toManual.id = 'change-manual';
      toScreen.id = 'change-screen';
      toManual.type = toScreen.type = 'button';
      toManual.onclick = () => {
        useManual = true;
        applyHolding(null);
        inputs.heldSide.focus();
      };
      toScreen.onclick = () => {
        if (!screenPosition) return;
        useManual = false;
        applyHolding(screenPosition);
        toManual.focus();
      };
      switcher.append(positionSource, toManual, toScreen);
      for (const node of [screenSize, screenEntry]) node.setAttribute('role','img');
      screenBasis.append(el('span'),screenEntry);
      prices.prepend(screenBasis);
      quoteValue.type = restorePrice.type = restoreCosts.type = 'button';
      quote.append(el('span'), quoteValue);
      prices.append(quote);
      quoteValue.onclick = () => {
        quote.hidden = true;
        reference.hidden = false;
        inputs.reference.focus();
        inputs.reference.select();
      };
      inputs.reference.addEventListener('blur', () => { if (!edited.has('reference')) draw(); });
      restorePrice.onclick = () => {
        edited.delete('reference');
        sync(latest);
        quoteValue.focus();
      };
      restoreCosts.onclick = () => {
        edited.delete('fee');
        edited.delete('slip');
        sync(latest);
        inputs.fee.focus();
      };
      const extra = (id, heading, ...nodes) => {
        const details = el('details'), body = el('div','','fields');
        details.id = 'change-' + id;
        body.append(...nodes);
        details.append(heading, body);
        return details;
      };
      grid.append(switcher, screenSize, position, prices, restorePrice, primary,
        extra('costs', costTitle, breakdown, costs, restoreCosts, exclusions),
        extra('advanced', el('summary', tr('一部決済・反転を試す', 'Test a partial close or reversal')),
          note(tr('上の全決済とは別に、指定した数量で試算します。','This separate estimate uses the order size below.')),
          order, ...orderOptions));
    } else {
      grid.append(note(tr('保有数量と平均建値を入れて、今決済した場合の損益を確認できます。全量が同じ価格で決済できると仮定します。',
        'Enter your existing net position. Assumes a full fill at one price. Orders and saved plans stay unchanged.')),
        position, prices, order, costs, ...orderOptions, exclusions);
    }
    root.append(el('summary', overlay
      ? tr('全決済したときの損益','P&L if you close the full position')
      : tr('縮小・決済・反転を試算', 'Estimate a reduction, close or reversal')), grid);
    const messages = {
      side: tr('保有方向と注文方向を選んでください。','Choose both position and order sides.'),
      add: tr('同方向は増玉です。決済を試すには反対方向を選んでください。','This order adds exposure. Choose the opposite side to test an exit.'),
      amount: tr('数量と価格を正の数で入力してください。上限は10億、小数点以下18桁です。','Enter positive sizes and prices up to 1 billion with at most 18 decimal places.'),
      cost: overlay ? tr('「費用と内訳」で手数料と価格のずれを0〜1%で入力してください。','Enter fees and slippage from 0 to 1% under Costs and breakdown.')
        : tr('手数料と滑りは0〜100 bpで入力してください。','Enter fees and slippage from 0 to 100 bp.'),
      oversize: tr('決済専用で保有数量を超えています。取引所の受付数量を確認してください。','Reduce only exceeds your position. Check the size accepted by the exchange.'),
    };
    function drawPositionSource() {
      const automatic = fromScreen();
      root.toggleAttribute('data-holding', !!holding);
      toManual.hidden = screenSize.hidden = screenBasis.hidden = !automatic;
      toScreen.hidden = !screenPosition || !!holding;
      position.hidden = inputs.basis.parentElement.hidden = automatic;
      if (automatic) {
        const side = holding.side === 'long' ? tr('ロング','Long') : tr('ショート','Short');
        screenSize.setAttribute('aria-label', format.format(holding.quantity) + ' ' + symbol + ' · ' + side);
        screenBasis.firstChild.textContent = tr('平均建値 · ', 'Avg. entry · ') + holding.basisQuote;
        screenEntry.setAttribute('aria-label', format.format(holding.basis));
      } else {
        screenSize.removeAttribute('aria-label');
        screenEntry.removeAttribute('aria-label');
      }
      positionSource.textContent = automatic ? tr('取引所の表示から自動反映', 'From the exchange screen') : holding
        ? tr('照合済みの保有分で試算します。発注はしません。','Using the verified position. No order is placed.')
        : tr('手入力で試算します。発注はしません。','Manual estimate. No order is placed.');
    }
    function drawFull(input, following, limitSide) {
      const unit = holding?.basisQuote ?? 'USD';
      const automatic = fromScreen();
      const linked = following && read(input.reference) > 0n && !inputs.reference.matches(':focus');
      reference.hidden = linked;
      quote.hidden = !linked;
      restorePrice.hidden = !edited.has('reference') || !(read(linkedReference(unit, holding)) > 0n);
      if (linked) {
        const origin = automatic && holding.mark ? tr('マーク価格','Mark price')
          : latest.limitEntry ? tr('指値','Limit price')
          : latest.source !== 'market' ? tr('試算の価格','Simulator price')
          : latest.priceKind === 'candle-close' ? tr('5分足終値','5m close')
          : latest.priceKind === 'oracle-mid' ? tr('オラクル','Oracle') : tr('市場価格','Market price');
        quote.firstChild.textContent = origin + ' · ' + unit;
        quoteValue.setAttribute('aria-label', format.format(input.reference) + tr('　変更',' · Edit'));
      } else quoteValue.removeAttribute('aria-label');
      restorePrice.textContent = automatic && holding.mark ? tr('マーク価格に戻す','Use mark price') : tr('試算の価格に戻す','Use simulator price');
      restoreCosts.hidden = !edited.has('fee') && !edited.has('slip');
      costTitle.textContent = tr('費用と内訳','Costs and breakdown') +
        (restoreCosts.hidden ? '' : tr(' · 変更あり',' · Edited'));
      // The panel displays percentages, while calculation and stored rules
      // use basis points. Shift the decimal without a floating-point round trip.
      for (const key of ['fee','slip']) {
        const pct = read(input[key]);
        input[key] = pct === null ? '' : text(pct, 16);
      }
      const report = fullClose(input, limitSide);
      breakdown.replaceChildren();
      if (!report.reason) {
        render(primary, input, report);
        primary.append(note(tr('決済手数料を引いた概算です。既払いの費用や資金調達料は含みません。',
          'After the closing fee. Excludes prior costs and funding.')));
        return;
      }
      const missing = !input.heldSide ? tr('保有方向を選んでください。','Choose the position side.')
        : !input.held ? tr('保有数量を入力してください。','Enter the size you hold.')
        : !input.basis ? tr('平均建値を入力してください。','Enter the average entry price.')
        : !input.reference ? tr('決済想定価格を入力してください。','Enter the expected exit price.')
        : messages[report.reason];
      primary.replaceChildren(note(missing));
    }
    function draw() {
      if (latest.unavailable) {
        for (const node of [primary,breakdown,result,alternate]) node.replaceChildren();
        primary.append(note(latest.unavailable));
        quote.hidden = true;
        reference.hidden = false;
        restorePrice.hidden = true;
        return;
      }
      const input = Object.fromEntries(Object.entries(inputs).map(([key,node]) => [key,node.value]));
      if (holding) Object.assign(input, { heldSide: holding.side, held: holding.quantity, basis: holding.basis });
      const following = !edited.has('reference') && !!input.reference;
      const marked = fromScreen() && holding.mark;
      const limitSide = following && !marked && latest.limitEntry ? latest.orderSide : null;
      if (overlay) drawFull(input, following, limitSide);
      if (input.orderSide === limitSide) input.slip = '0';
      const report = calculate(input);
      source.textContent = (following && marked ? tr('画面のマーク価格に連動。','Price follows the displayed mark. ')
        : following ? tr('価格は試算欄に連動。','Price follows the draft. ') : tr('価格は手入力。','Price is manual. ')) +
        (!edited.has('order') && input.order
          ? latest.roundedSize
            ? tr('数量は取引所の丸め表示です。全決済や反転の境界では正確な数量を入力してください。',
              'Size is rounded on the exchange. Enter the exact size to distinguish a close from a reversal.')
            : tr('注文数量は取引所の表示値。','Size follows the displayed exchange quantity.')
          : tr('注文数量は原資産単位で入力します。','Enter order size in base units.'));
      if (holding && !fromScreen()) source.textContent = tr('保有方向・数量・建値は照合済みの口座明細。', 'Position side, size and entry from the verified account. ') + source.textContent;
      full.disabled = !(read(input.held) > 0n);
      render(result, input, report);
      alternate.hidden = !input.compare.trim() || !!report.reason;
      alternate.replaceChildren();
      if (!alternate.hidden) render(alternate, input, calculate({ ...input, order:input.compare }));
    }
    function render(container, input, report) {
      container.replaceChildren();
      const prefix = container === alternate ? tr('比較 · ', 'Comparison · ') : '';
      if (report.reason) return container.append(note(prefix + messages[report.reason]));
      if (container === primary) {
        line('realized',tr('全決済の損益','Full close P&L'),money(report.realized));
        primary.firstChild.classList.add('position-primary');
        primary.firstChild.dataset.changeType = report.type;
        container = breakdown;
      } else {
        const tags = {reduce:tr('一部決済','Partial close'), close:tr('全決済','Full close'), reverse:tr('反転','Reversal')};
        const title = el('strong', prefix + tags[report.type]);
        title.dataset.changeType = report.type;
        container.append(title);
      }
      function line(name,label,formatted) {
        const item = el('div', '', 'position-line'), value = el('b');
        value.dataset.changeValue = name;
        if (overlay) {
          value.className = 'private-amount';
          value.setAttribute('role','img');
          value.setAttribute('aria-label',formatted);
        } else value.textContent = formatted;
        item.append(el('span',label), value);
        container.append(item);
      }
      const qty = key => format.format(report[key]) + ' ' + symbol;
      line('price',tr('滑り反映後の価格','Price after slippage'), holding?.basisQuote === 'USDC'
        ? format.format(report.price) + ' USDC' : '$' + format.format(report.price));
      line('closed',tr('決済数量','Closing size'),qty('closed'));
      line('gross',tr('価格差損益','Gross P&L'),money(report.gross));
      line('closingFee',tr('決済手数料','Closing fee'),money(report.closingFee));
      if (container !== breakdown) line('realized',tr('決済手数料控除後','After closing fee'),money(report.realized));
      if (report.type === 'reduce') line('remaining',tr('残る数量','Remaining size'),qty('remaining'));
      if (report.type === 'reverse') {
        line('added', input.orderSide === 'long' ? tr('新規ロング','New long') : tr('新規ショート','New short'), qty('added'));
        line('openingNotional',tr('新規元本','New notional'),money(report.openingNotional));
        line('openingFee',tr('新規手数料','Opening fee'),money(report.openingFee));
        container.append(note(tr('新規分の決済価格が未定のため、合計損益は表示しません。',
          'Total P&L is unavailable until the new position has an exit price.')));
      }
    }
    // Updates affect only fields the user has not edited. Expired or
    // invalidated quotes clear calculated amounts immediately.
    function linkedReference(quote, position) {
      if (position && position === screenPosition && position.mark) return position.mark;
      const referenceQuote = latest.referenceQuote ?? (position ? null : 'USD');
      return referenceQuote === quote ? latest.reference ?? '' : '';
    }
    function sync(values = {}) {
      latest = values;
      for (const key of ['orderSide','reference','order','fee','slip']) {
        if (edited.has(key)) continue;
        if (key === 'reference') inputs[key].value = linkedReference(holding?.basisQuote ?? 'USD', holding);
        else if (overlay && (key === 'fee' || key === 'slip')) {
          const bp = read(values[key]);
          inputs[key].value = bp === null ? '' : text(bp, 20);
        } else inputs[key].value = values[key] ?? '';
      }
      draw();
    }
    if (overlay) drawPositionSource();
    sync();
    function applyHolding(position) {
      const keys = ['heldSide', 'held', 'basis'];
      const priorQuote = holding?.basisQuote ?? 'USD', quote = position?.basisQuote ?? 'USD';
      if (!holding && position) manual = { ...Object.fromEntries(keys.map(key => [key, inputs[key].value])),
        reference: inputs.reference.value, editedReference: edited.has('reference') };
      if (priorQuote !== quote) {
        inputs.basis.parentNode.firstChild.textContent = tr('平均建値 · ', 'Avg. entry · ') + quote;
        inputs.reference.parentNode.firstChild.textContent = tr('決済想定価格 · ', 'Exit quote · ') + quote;
        edited.delete('reference');
      }
      if (!position && manual) {
        if (manual.editedReference) {
          inputs.reference.value = manual.reference;
          edited.add('reference');
        } else edited.delete('reference');
      }
      if (!edited.has('reference')) {
        inputs.reference.value = linkedReference(quote, position);
      }
      const shown = position ? { heldSide: position.side, held: position.quantity, basis: position.basis } : manual;
      for (const key of keys) {
        inputs[key].disabled = !!position;
        if (shown) inputs[key].value = shown[key];
      }
      holding = position;
      if (!position) manual = null;
      if (overlay) drawPositionSource();
      draw();
    }
    function setHolding(position) {
      screenPosition = null;
      applyHolding(position);
    }
    function setScreen(position) {
      if (!overlay || (holding && !fromScreen())) return;
      // A delayed render must not take over a manual field while typing.
      if (!holding && ['heldSide','held','basis'].some(key => inputs[key].matches(':focus'))) useManual = true;
      if (useManual) {
        screenPosition = position;
        toScreen.hidden = !position;
        return;
      }
      if (JSON.stringify(screenPosition) === JSON.stringify(position)) return;
      screenPosition = position;
      applyHolding(position);
      if (position && !openedScreen) {
        root.open = true;
        openedScreen = true;
      }
    }
    return { root, sync, setHolding, setScreen };
  }
  globalThis.PerpAtlasPositionChange = Object.freeze({ create, calculate, closingFill, fullClose });
})();
