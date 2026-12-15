// One local, linear USD scenario for the isolated trading panel and dashboard.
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
    const result = el('div', '', 'position-result');
    result.setAttribute('role','status');
    result.setAttribute('aria-atomic','true');
    const alternate = el('div', '', 'position-result');
    alternate.dataset.positionComparison = '';
    alternate.setAttribute('role','status');
    alternate.setAttribute('aria-atomic','true');
    const note = text => el('small', text, 'note');
    const inputs = {}, edited = new Set();
    let latest = {}, holding = null, manual = null;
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
      control.addEventListener('input', () => { edited.add(key); draw(); });
      return label;
    }
    const row = (...fields) => {
      const pair = el('div', '', 'row two');
      pair.append(...fields);
      return pair;
    };
    const empty = ['', tr('選択', 'Select')];
    const reset = el('button', tr('入力を消して再連携', 'Reset and relink'));
    reset.type = 'button';
    reset.onclick = () => {
      edited.clear();
      for (const field of Object.values(inputs)) field.value = '';
      inputs.execution.value = 'net';
      sync(latest);
      inputs.heldSide.focus();
    };
    const full = el('button', tr('保有数量を全決済に使う', 'Use full size'));
    full.type = 'button';
    full.onclick = () => {
      inputs.order.value = holding?.quantity ?? inputs.held.value;
      edited.add('order');
      draw();
    };
    const source = note('');
    grid.append(
      note(tr('保有数量と平均建値を入れて、今決済した場合の損益を確認できます。全量が同じ価格で決済できると仮定します。',
        'Enter your existing net position. Assumes a full fill at one price. Orders and saved plans stay unchanged.')),
      row(field('heldSide', tr('保有方向', 'Position side'), [empty, ['long',tr('ロング','Long')], ['short',tr('ショート','Short')]]),
        field('held', tr('保有数量','Held size') + ' · ' + symbol)),
      row(field('basis', tr('平均建値 · USD','Avg. entry · USD')), field('reference', tr('決済想定価格 · USD','Exit quote · USD'))),
      row(field('orderSide', tr('注文方向','Order side'), [empty, ['long',tr('買い','Buy')], ['short',tr('売り','Sell')]]),
        field('order', tr('注文数量','Order size') + ' · ' + symbol)),
      row(field('fee', tr('片道手数料 · bp','Fee per side · bp')), field('slip', tr('滑り · bp','Slippage · bp'))),
      field('execution', tr('決済の扱い','Execution'), [['net',tr('相殺後の超過分は反転','Reverse excess size')],['reduceOnly',tr('決済専用','Reduce only')]]),
      field('compare', tr('比較する注文数量（任意）','Compare order size (optional)') + ' · ' + symbol),
      source, row(full,reset), result, alternate,
      note(tr('決済分の損益から今回の決済手数料だけを引きます。既払い費用、資金調達、借入、清算、反転後の値動きは含みません。',
        'Deducts only this closing fee. Excludes prior costs, funding, borrowing, liquidation and subsequent price moves.'))
    );
    root.append(el('summary', overlay
      ? tr('保有中の取引を決済したら？','Simulate closing or changing a position')
      : tr('縮小・決済・反転を試算', 'Estimate a reduction, close or reversal')), grid);
    const messages = {
      side: tr('保有方向と注文方向を選んでください。','Choose both position and order sides.'),
      add: tr('同方向は増玉です。決済を試すには反対方向を選んでください。','This order adds exposure. Choose the opposite side to test an exit.'),
      amount: tr('数量と価格を正の数で入力してください。上限は10億、小数点以下18桁です。','Enter positive sizes and prices up to 1 billion with at most 18 decimal places.'),
      cost: tr('手数料と滑りは0〜100 bpで入力してください。','Enter fees and slippage from 0 to 100 bp.'),
      oversize: tr('決済専用で保有数量を超えています。取引所の受付数量を確認してください。','Reduce only exceeds your position. Check the size accepted by the exchange.'),
    };
    function draw() {
      const input = Object.fromEntries(Object.entries(inputs).map(([key,node]) => [key,node.value]));
      if (holding) Object.assign(input, { heldSide: holding.side, held: holding.quantity, basis: holding.basis });
      const following = !edited.has('reference') && !!input.reference;
      if (following && latest.limitEntry && input.orderSide === latest.orderSide) input.slip = '0';
      const report = calculate(input);
      source.textContent = (following ? tr('価格は試算欄に連動。','Price follows the draft. ') : tr('価格は手入力。','Price is manual. ')) +
        (!edited.has('order') && input.order
          ? latest.roundedSize
            ? tr('数量は取引所の丸め表示です。全決済や反転の境界では正確な数量を入力してください。',
              'Size is rounded on the exchange. Enter the exact size to distinguish a close from a reversal.')
            : tr('注文数量は取引所の表示値。','Size follows the displayed exchange quantity.')
          : tr('注文数量は原資産単位で入力します。','Enter order size in base units.'));
      if (holding) source.textContent = tr('保有方向・数量・建値は照合済みの口座明細。', 'Position side, size and entry from the verified account. ') + source.textContent;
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
      const tags = {reduce:tr('一部決済','Partial close'), close:tr('全決済','Full close'), reverse:tr('反転','Reversal')};
      const title = el('strong', prefix + tags[report.type]);
      title.dataset.changeType = report.type;
      container.append(title);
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
      line('realized',tr('決済手数料控除後','After closing fee'),money(report.realized));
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
    function linkedReference(quote, verifiedHolding) {
      const referenceQuote = latest.referenceQuote ?? (verifiedHolding ? null : 'USD');
      return referenceQuote === quote ? latest.reference ?? '' : '';
    }
    function sync(values = {}) {
      latest = values;
      for (const key of ['orderSide','reference','order','fee','slip']) {
        if (!edited.has(key)) inputs[key].value = key === 'reference'
          ? linkedReference(holding?.basisQuote ?? 'USD', holding) : values[key] ?? '';
      }
      draw();
    }
    sync();
    function setHolding(position) {
      const keys = ['heldSide', 'held', 'basis'];
      const priorQuote = holding?.basisQuote ?? 'USD', quote = position?.basisQuote ?? 'USD';
      if (!holding && position) manual = { ...Object.fromEntries(keys.map(key => [key, inputs[key].value])),
        reference: inputs.reference.value, editedReference: edited.has('reference') };
      if (priorQuote !== quote) {
        inputs.basis.parentNode.firstChild.textContent = tr('平均建値 · ', 'Avg. entry · ') + quote;
        inputs.reference.parentNode.firstChild.textContent = tr('決済想定価格 · ', 'Exit quote · ') + quote;
        edited.delete('reference');
      }
      if (!position && manual?.editedReference) {
        inputs.reference.value = manual.reference;
        edited.add('reference');
      } else if (!edited.has('reference')) {
        inputs.reference.value = linkedReference(quote, position);
      }
      const shown = position ? { heldSide: position.side, held: position.quantity, basis: position.basis } : manual;
      for (const key of keys) {
        inputs[key].disabled = !!position;
        if (shown) inputs[key].value = shown[key];
      }
      holding = position;
      if (!position) manual = null;
      draw();
    }
    return { root, sync, setHolding };
  }
  globalThis.PerpAtlasPositionChange = Object.freeze({ create, calculate, closingFill });
})();
