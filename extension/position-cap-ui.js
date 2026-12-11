// Advisory only. Keep the rule inside the opted-in, isolated ticket session.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  const { searchPositionCap, positionCapBounds } = globalThis.PerpAtlasPositionCap;
  const el = (tag, text = '') => {
    const node = document.createElement(tag);
    node.textContent = text;
    return node;
  };
  const signed = value => value === '0' || value.startsWith('-') ? value : '+' + value;
  function explain(input, symbol) {
    const r = searchPositionCap(input);
    if (r.status === 'pending') return tr('判定保留 · 数量、刻み、件数を確認してください。', 'Pending · Check quantities, increment and order count.');
    const parts = [r.status === 'counterexample' ? tr('反例あり', 'Counterexample') :
      tr('探索範囲で反例なし（未証明）', 'No counterexample in range (unproven)'),
      tr('深さ ', 'Depth ') + input.depth + tr('・比較状態 ', ' · States checked ') + r.visited,
      tr('保有 ', 'Held ') + input.position + ' ' + symbol + tr('・上限 ±', ' · Cap ±') + input.cap,
      tr('残量込み ', 'Including open orders ') + r.lower + ' … ' + r.upper + ' ' + symbol,
      tr('単独判定 ', 'Each in isolation ') + (r.legacyAllowed ? tr('可', 'pass') : tr('超過', 'over cap')) +
        tr('・合算判定 ', ' · Combined ') + (r.allowed ? tr('可', 'pass') : tr('超過', 'over cap'))];
    if (r.status === 'counterexample') {
      for (const row of r.path) parts.push((row.id === 'draft' ? tr('今回', 'Draft') : '#' + row.id) +
        (row.side === 'buy' ? tr(' 買い ', ' buy ') : tr(' 売り ', ' sell ')) + row.quantity + ' → ' + row.position + ' ' + symbol);
      parts.push(tr('費用抜きの上限との差 ', 'Difference vs cap before costs ') +
        '(+5 / −5 USD) ' + signed(r.upUsd) + ' / ' + signed(r.downUsd) + ' USD');
    }
    return parts.join(' · ');
  }
  function mount({ root, symbol, read, order }) {
    const box = el('details'), fields = el('div'), controls = el('div'), result = el('p'), demo = el('details');
    box.id = 'position-cap';
    fields.className = 'fields';
    controls.className = 'row';
    result.className = 'status';
    result.setAttribute('role', 'status');
    const input = (name, value) => {
      const label = el('label', name), field = el('input');
      field.value = value;
      field.inputMode = 'decimal';
      field.maxLength = 38;
      field.autocomplete = 'off';
      label.append(field);
      controls.append(label);
      return field;
    };
    const cap = input(tr('建玉上限 ', 'Cap ') + symbol, '');
    const step = input(tr('数量刻み', 'Increment'), '');
    const depth = input(tr('深さ 1〜8', 'Depth 1–8'), '2');
    const save = el('button', tr('取得中だけ保存して探索', 'Save and check while tracking'));
    save.type = 'button';
    demo.append(el('summary', tr('架空例 · SOL の指値2件', 'Example · Two SOL limit orders')),
      el('p', explain({ position:'8', cap:'10', step:'1', depth:2,
        orders:['1','2'].map(id => ({id, side:'buy', remaining:'2'})) }, 'SOL')));
    fields.append(el('small', tr('Pacifica · 片建ての通常指値。原資産の数量欄を連携してください。注文は止めません。',
      'Pacifica · Net limit orders. Link the base size field. This check never blocks an order.')), controls, save, result, demo);
    const proof = globalThis.PerpAtlasPositionProof;
    if (proof) {
      const note = el('details');
      note.append(el('summary', tr('上限の証明と対象外', 'Proof and limitations')), el('p', proof.summary()));
      fields.append(note);
    }
    box.append(el('summary', tr('未約定を含む建玉上限', 'Position cap with open orders')), fields);
    root.append(box);
    let saved = null, last = '';
    function clear(message = '') {
      last = '';
      result.replaceChildren(message);
    }
    const unavailable = tr('判定保留 · 同じ口座・市場で時刻と未約定履歴を再確認してください。',
      'Pending · Recheck the account, market, timestamps and open order history.');
    // orderSnapshot() can synchronously publish a changed binding while reading it.
    let checking = false;
    function refresh() {
      if (!saved || checking) return;
      checking = true;
      try { evaluate(); } finally { checking = false; }
    }
    function evaluate() {
      const s = read(), now = Date.now();
      const valid = row => row.unit === symbol && Number.isSafeInteger(row.updatedAt) && row.updatedAt > 0 &&
        row.updatedAt <= s.startedAt;
      if (!s || s.account !== saved.account || s.venue !== 'pacifica' || s.symbol !== symbol || s.mode !== 'net' ||
          s.subaccount !== 0 || s.pdaIndex !== 0 || !s.complete || !Number.isSafeInteger(s.startedAt) ||
          !Number.isSafeInteger(s.fetchedAt) || !Number.isSafeInteger(s.validUntil) || s.startedAt > s.fetchedAt ||
          now < s.fetchedAt || now >= s.validUntil || s.positions.length > 1 ||
          !s.positions.every(p => valid(p) && ['long','short'].includes(p.side)) ||
          !s.orders.every(o => valid(o) && o.reduceOnly === false && o.orderType === 'limit')) return clear(unavailable);
      const draft = order();
      if (draft?.status !== 'bound' || draft.unit !== symbol || !['long','short'].includes(draft.side) ||
          draft.positionOrder?.ticket?.operation !== 'net' || draft.positionOrder?.size?.kind !== 'base' ||
          globalThis.PerpAtlasDirection?.pacificaOrder(draft.input)?.mode !== 'Limit')
        return clear(tr('判定保留 · 通常指値の数量欄を連携してください。', 'Pending · Link the base size of a regular limit order.'));
      const leg = s.positions[0];
      const data = { ...saved, position:leg ? (leg.side === 'short' ? '-' : '') + leg.quantity : '0',
        orders:[...s.orders, {id:'draft', side:draft.side === 'long' ? 'buy' : 'sell', remaining:draft.rawValue}] };
      const key = JSON.stringify(data);
      if (last === key) return;
      last = key;
      const body = el('span');
      body.className = 'private-amount';
      body.setAttribute('role', 'img');
      body.setAttribute('aria-label', explain(data, symbol));
      result.replaceChildren(body);
    }
    controls.oninput = () => { saved = null; clear(tr('変更は未保存です。', 'Unsaved changes.')); };
    save.onclick = event => {
      if (!event.isTrusted) return;
      saved = null;
      const s = read();
      if (!s) return clear(unavailable);
      const rule = { cap:cap.value.trim(), step:step.value.trim(), depth:Number(depth.value) };
      if (!/^[1-8]$/.test(depth.value) || !positionCapBounds({...rule, position:'0', orders:[]}))
        return clear(tr('刻みの正の整数倍の上限と深さ1〜8を指定してください。', 'Enter a positive multiple of the increment and depth 1–8.'));
      saved = { ...rule, account:s.account };
      refresh();
    };
    return { refresh, invalidate() { if (saved) clear(unavailable); }, reset() {
      saved = null;
      cap.value = step.value = '';
      depth.value = '2';
      clear();
    } };
  }
  globalThis.PerpAtlasPositionCapUI = Object.freeze({ mount, explain });
})();
