(() => {
  if (globalThis.PerpAtlasPanelInstalled) return;
  globalThis.PerpAtlasPanelInstalled = true;
  const names = {
    bulk: 'BULK',
    pacifica: 'Pacifica',
    jupiter: 'Jupiter Perps',
    phoenix: 'Phoenix Perp',
    gmtrade: 'GMTrade',
  };
  const dollars = new Intl.NumberFormat('ja-JP', {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const priceFormat = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 9 });
  const utc = (time) => new Date(time).toISOString().slice(11, 19) + ' UTC';
  const amount = (n) => (Number.isFinite(n) ? dollars.format(n) : '—');
  const fixed = (node, value) => {
    if (node.textContent !== value) node.textContent = value;
  };
  const blank = { status: 'idle', unit: null, value: null };
  const sizeLabels = {
    idle: '未連携',
    picking: '数量欄をクリック',
    bound: '入力待ち',
    closing: '決済専用',
    held: '試算を保留中',
    lost: '再選択が必要',
  };
  let panel,
    currentUrl,
    hiddenPath,
    routeGeneration = 0;
  let dockRight = false;

  const panelCss = `
    :host { all:initial; position:fixed; z-index:2147483646; left:12px; bottom:12px; color-scheme:dark; }
    :host([data-right]) {left:auto;right:12px}
    * {box-sizing:border-box}
    .card {width:min(358px,calc(100vw - 24px));max-height:calc(100vh - 24px);overflow:auto;
      border:1px solid #50766c;border-radius:13px;background:#112723;color:#eef7f1;box-shadow:0 8px 34px #0006;
      font:13px/1.48 system-ui,-apple-system,sans-serif;scrollbar-width:thin}
    [hidden] {display:none!important}
    button,input,select {font:inherit;color:inherit}
    button,select {cursor:pointer}
    button,input,select {border:1px solid #47655d;border-radius:6px;background:#1c352e;padding:6px 8px;min-height:32px}
    button:disabled {opacity:.55;cursor:default}
    button:hover:not(:disabled), select:hover {border-color:#a0c5a2}
    :focus-visible {outline:2px solid #d3ed9b;outline-offset:2px}
    .bar {position:sticky;top:0;z-index:1;display:flex;align-items:center;justify-content:space-between;gap:8px;padding:9px 11px;background:#16342c}
    .brand {font-size:14px;font-weight:720;display:flex;gap:7px;align-items:center}
    .mark {width:12px;height:12px;display:inline-block;background:linear-gradient(135deg,#d7eda3 53%,#6fa88f 54%);border-radius:2px}
    .tools {display:flex;gap:3px}.tools button {padding:4px 7px;min-height:27px;font-size:11px;white-space:nowrap}
    .main {display:grid;gap:10px;padding:11px 13px}
    fieldset {margin:0;padding:0;border:0;min-width:0}
    label {display:grid;gap:3px;color:#c5d9cf;font-size:11px}
    input,select {width:100%;min-width:0;font-size:13px}
    .row {display:flex;align-items:end;gap:8px}.row>* {flex:1;min-width:0}
    .chosen {border:1px solid #5e7966;border-radius:8px;padding:9px;background:#172e27}
    .chosen strong {font-size:17px;font-weight:650;overflow-wrap:anywhere}
    .chosen button {display:block;width:100%;margin-top:7px}
    .quote,.note {font-size:11px;color:#c7dacd;margin:0;overflow-wrap:anywhere}
    .private-amount::after {content:attr(aria-label);font-variant-numeric:tabular-nums;user-select:none}
    .quote-line {display:flex;gap:6px;align-items:center}
    .quote-line:first-child {color:#d3e6db}
    .quote-line .quote {flex:1}.quote-line button {padding:2px 7px;min-height:25px;font-size:11px}
    summary {cursor:pointer;color:#d2e7d8;font-size:12px}
    details[open] summary {margin-bottom:6px}
    .fields {display:grid;gap:7px}
    .results {border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    th,td {padding:4px 2px;border-bottom:1px solid #304b40;text-align:right}
    th:first-child {text-align:left;color:#bdcfc2;font-weight:500}
    thead th {color:#d9e8de;font-weight:600}
    .up {color:#bde8ae}.down {color:#ffb6a8}
    .status {font-size:12px;line-height:1.45;margin:0;color:#e0edcf;overflow-wrap:anywhere}
    .cta button {font-size:12px}.primary {color:#1d362c;background:#d3e79f;border-color:#d3e79f;font-weight:650}
    .compact {width:auto;min-width:190px}.compact .bar {border-radius:13px}
    .unsupported {font-size:12px;margin:0}
    .unsupported a {color:inherit}
    @media(max-height:560px){.card{max-height:calc(100vh - 12px)}:host{bottom:6px}}
`;

  // Build elements directly. DEX pages can require Trusted Types and disallow inline style tags.
  function buildPanel(shadow) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(panelCss);
    shadow.adoptedStyleSheets = [sheet];
    function el(tag, attrs, ...children) {
      const node = document.createElement(tag);
      for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
      node.append(...children);
      return node;
    }
    const box = (cls, ...children) => el('div', { class: cls }, ...children);
    const button = (id, text, options = {}) => el('button', { id, type: 'button', ...options }, text);
    const p = (id, cls, text = '') => el('p', { id, class: cls }, text);
    const label = (title, control, attrs = {}) => el('label', attrs, title, control);
    const choice = (id, items) =>
      el('select', { id }, ...items.map(([value, text]) => el('option', { value }, text)));
    const numeric = (id, min, max, value) =>
      el('input', {
        id,
        type: 'number',
        step: 'any',
        min,
        max,
        value,
        inputmode: 'decimal',
      });
    const quantityPicker = box(
      'chosen',
      el('div', { class: 'note', id: 'bound-label' }, '取引所の注文数量'),
      el('strong', { id: 'size' }, '未連携'),
      button('pick-size', '注文数量欄を選択')
    );
    const form = box(
      'fields',
      box(
        'row',
        label(
          '注文数量欄の単位',
          choice('unit', [
            ['', '選択してください'],
            ['SOL', 'SOL 数量'],
            ['USD', '想定元本 USD'],
          ])
        ),
        label(
          el('span', { id: 'side-source' }, '試算方向（手動）'),
          choice('side', [
            ['', '方向を選択'],
            ['long', 'ロング'],
            ['short', 'ショート'],
          ])
        )
      ),
      quantityPicker,
      label(
        '試算の入口価格',
        choice('source', [
          ['market', '公開市場の価格'],
          ['field', '取引所の指値欄'],
          ['manual', '価格を手入力'],
        ])
      ),
      el(
        'div',
        { class: 'quote-line', id: 'market-ui' },
        p('market-info', 'quote'),
        button('refresh', '再取得')
      ),
      el(
        'div',
        { id: 'field-ui', hidden: '' },
        p('field-info', 'quote', '指値の入力欄を選んでください。'),
        button('pick-price', '指値欄を選択')
      ),
      label('入口価格 (USD / SOL)', numeric('manual', '0', '1000000000', ''), {
        id: 'manual-ui',
        hidden: '',
      }),
      el(
        'details',
        {},
        el('summary', {}, '出口・比較サイズ・費用'),
        box(
          'fields',
          box(
            'row',
            label('利確幅 (%)', numeric('target', '0.000001', '99.99', '2')),
            label('損切幅 (%)', numeric('stop', '0.000001', '99.99', '1')),
            label('比較元本 (%)', numeric('ratio', '0.1', '1000', '50'))
          ),
          box(
            'row',
            label('手数料 (片道 bp)', numeric('fee', '0', '100', '3.5')),
            label('スリッページ (片道 bp)', numeric('slip', '0', '100', '2'))
          ),
          box('row',
            label('保有時間（分）', choice('hold', [['5','5'],['15','15'],['30','30'],['60','60']])),
            label('保有費用（bp / 時間）', numeric('carry', '0', '100', '0'))
          ),
          label('入口条件 · 直近15分の現物変動幅（%）', numeric('threshold', '0', '100', '0.5')),
          label('過去の局面の出口', choice('exit-mode', [
            ['time', '保有時間で決済'], ['bracket', '利確・損切または保有期限']
          ])),
          el('p', { class: 'note' }, '費用は指定値を仮定します。1 bp = 0.01%。')
        )
      )
    );
    const remembered = el(
      'details',
      { id: 'remembered', hidden: '' },
      el('summary', {}, '次回の注文欄連携'),
      el('p', { class: 'note' }, '同じ市場で、識別子・用途・単位を再確認できる欄だけ記憶できます。')
    );
    for (const [kind, name] of [
      ['size', '数量欄'],
      ['price', '指値欄'],
    ]) {
      remembered.append(
        box(
          'row',
          button('remember-' + kind, name + 'を記憶', { disabled: '' }),
          button('restore-' + kind, name + 'を再照合', { hidden: '' }),
          button('forget-' + kind, name + 'の記憶を解除', { hidden: '' })
        ),
        el('p', { class: 'note', role: 'status', id: 'memory-' + kind })
      );
    }
    const rules = el('details',{id:'order-rules'},
      el('summary',{},'バックテスト条件の保存・呼び出し'),
      label('ルール名',el('input',{id:'rule-name',maxlength:'48'})),
      button('store-rule','現在の条件を保存'),
      label('保存した版',choice('rule-list',[])),
      button('apply-rule','この注文の検証に適用'),
      p('rule-status','note'));
    const zones = new Set([Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', 'Asia/Tokyo', 'UTC']);
    const daily = el('details', { id: 'daily' },
      el('summary', {}, '下振れ後の当日損益'),
      box('row',
        label('日付の基準', choice('daily-zone', [...zones].map(zone => [zone, zone]))),
        button('edit-daily', '確定損益を入力 ↗')
      ),
      el('p', { id: 'daily-note', class: 'note', role: 'status' }, '拡張の別ウィンドウで入力します（USD・任意）。'),
      button('clear-daily', '申告額を消去', { hidden: '' }),
      p('daily-help', 'note', '自己申告額に過去の下位10%の平均を加えます。他の建玉は固定し、休止判定には使いません。')
    );
    form.append(remembered, rules, daily);
    form.id = 'trade';
    const cells = [
      ['想定元本', 'n1', 'n2'],
      ['利確時', 't1', 't2'],
      ['損切時', 's1', 's2'],
      ['利益が出た局面の平均', 'w1', 'w2'],
      ['損失が出た局面の平均', 'loss1', 'loss2'],
      ['過去局面の平均', 'h1', 'h2'],
      ['下位10%の平均', 'l1', 'l2'],
      ['下振れ後の当日損益', 'd1', 'd2'],
    ];
    form.append(
      el(
        'table',
        { class: 'results' },
        el(
          'thead',
          {},
          el(
            'tr',
            {},
            el('th', {}, '条件付き損益'),
            el('th', {}, '注文数量'),
            el('th', { id: 'compare-label' }, '比較 50%')
          )
        ),
        el(
          'tbody',
          {},
          ...cells.map(([name, a, b]) =>
            el('tr', {}, el('th', { scope: 'row' }, name), el('td', { id: a }, '—'), el('td', { id: b }, '—'))
          )
        )
      ),
      el('p', { id: 'daily-status', class: 'note', role: 'status', hidden: '' }),
      p('basis', 'note'),
      box('row',button('order-history','この方向の類似取引 ↗',{disabled:''}),
        button('order-analysis','この数量でバックテスト ↗',{disabled:''})),
      el('p', { id: 'status', role: 'status', class: 'status' })
    );
    const bar = el(
      'header',
      { class: 'bar' },
      el('span', { class: 'brand' }, el('i', { class: 'mark', 'aria-hidden': 'true' }), 'Perp Atlas'),
      box(
        'tools',
        button('dock', '右へ移動'),
        button('toggle', '畳む'),
        button('dismiss', '×', { 'aria-label': '分析パネルを閉じる' })
      )
    );
    const body = el(
      'div',
      { class: 'main', id: 'body' },
      el('p', { id: 'unsupported', class: 'unsupported', hidden: '' }),
      box('row', button('market-view', 'SOL の市況 ↗'), button('pick-chart', 'チャートの足を選択')),
      p('chart-status', 'note'),
      form,
      box(
        'row cta',
        button('save', '計画を保存', { class: 'primary', disabled: '' }),
        button('dashboard', '取引レビューを開く ↗')
      ),
      button('saved-plans', '保存した計画を見る ↗', { hidden: '' })
    );
    shadow.append(el('section', { class: 'card', 'aria-label': '注文前分析' }, bar, body));
  }

  function createPanel(context, path, forceOpen) {
    const routeUrl = location.href;
    const host = document.createElement('aside');
    host.setAttribute('aria-label', 'Perp Atlas');
    host.toggleAttribute('data-right', dockRight);
    const shadow = host.attachShadow({ mode: 'closed' });
    buildPanel(shadow);
    // Keep panel edits and keyboard shortcuts out of the venue's bubbling handlers.
    for (const type of ['keydown', 'keyup', 'keypress', 'input', 'change', 'click']) {
      shadow.addEventListener(type, (event) => event.stopPropagation());
    }
    document.documentElement.append(host);
    const byId = (id) => shadow.getElementById(id);
    byId('hold').value = '15';
    const dailyEdit = byId('edit-daily');
    const dailyClear = byId('clear-daily');
    const dailyNote = byId('daily-note');
    const dailyZone = byId('daily-zone');
    const dailyRow = byId('d1').parentElement;
    const dailyStatus = byId('daily-status');
    const resultCells = shadow.querySelectorAll('.results tbody td');
    // Chromium's page find and selection can reach text nodes even in a
    // closed shadow tree. Keep both the baseline and its derived totals out
    // of searchable text while giving each visible value an accessible name.
    function privateAmount(value) {
      const span = document.createElement('span');
      span.className = 'private-amount';
      span.setAttribute('role', 'img');
      span.setAttribute('aria-label', amount(value));
      return span;
    }
    let declaration = null, editor = null;
    const localDate = time => new Intl.DateTimeFormat('ja-JP', { timeZone: dailyZone.value }).format(time);
    function resetDaily(reason) {
      editor = declaration = null;
      dailyClear.hidden = true;
      fixed(dailyEdit, '確定損益を入力 ↗');
      fixed(dailyNote, reason);
    }
    function resetPastDate() {
      if (declaration && localDate(declaration.enteredAt) !== localDate(Date.now()))
        resetDaily('日付が変わりました。確定損益を入力し直してください。');
    }
    const editing = context.symbol === 'SOL';
    const priceUnit = context.venue === 'phoenix' ? 'USDC / SOL' : 'USD / SOL';
    const hasPublic = Object.hasOwn(names, context.venue);
    let appliedRuleId = null;
    let open = true,
      dead = false,
      market = null,
      expiryTimer,
      estimateTimer,
      retryTimer,
      debounceTimer;
    let fetching = false,
      request = 0,
      savedId,
      estimate,
      generation = 0,
      saving = false;
    let size = blank,
      price = blank;
    const venueSideRequired = ['pacifica', 'phoenix', 'gmtrade', 'jupiter'].includes(context.venue);
    if (editing && ['phoenix', 'jupiter'].includes(context.venue)) {
      // The other native denomination is USDC. The estimate is denominated in USD.
      const unit = byId('unit');
      unit.value = 'SOL';
      unit.disabled = true;
      unit.selectedOptions[0].textContent = 'SOL 数量のみ';
    }

    if (editing && context.venue === 'jupiter') {
      fixed(byId('pick-size'), 'Amount（担保）欄を選択');
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = '担保額を入力すると、取引所の注文ボタンに表示された丸め済みのSOL建玉数量で試算します。';
      byId('pick-size').after(note);
    }

    function showSide(detected, resetManual = false) {
      const side = byId('side');
      const known = detected || (!venueSideRequired && context.side);
      if (known) side.value = known;
      else if (venueSideRequired || side.disabled || resetManual) side.value = '';
      side.disabled = Boolean(known) || venueSideRequired;
      let label = venueSideRequired ? '取引所の方向（確認待ち）' : '試算方向（手動）';
      if (!venueSideRequired && context.side) label = '方向（取引所URL）';
      if (detected) label = '取引所の方向';
      fixed(byId('side-source'), label);
    }

    const memory = { size: { saved: false, busy: false }, price: { saved: false, busy: false } };
    let sourceEdited = false;
    function memoryControls(kind) {
      const state = memory[kind],
        bound = (kind === 'size' ? size : price).status === 'bound';
      const binder = kind === 'size' ? sizeBinder : priceBinder;
      const eligible = bound && binder?.canRemember?.();
      const button = byId('remember-' + kind);
      button.disabled = !eligible || state.busy;
      const unavailable = 'この欄には次回も照合できる識別情報がないため、次回は選び直してください。';
      const note = byId('memory-' + kind);
      if (bound && !eligible && !state.saved) fixed(note, unavailable);
      else if (note.textContent === unavailable) fixed(note, '');
      byId('restore-' + kind).hidden = !state.saved || bound;
      byId('restore-' + kind).disabled = state.busy;
      byId('forget-' + kind).hidden = !state.saved;
      byId('forget-' + kind).disabled = state.busy;
    }
    function active() {
      return !dead && host.isConnected && location.href === routeUrl;
    }
    function send(type, more = {}) {
      return chrome.runtime.sendMessage({ type, path, ...more });
    }
    function clearOutputs(text) {
      clearTimeout(estimateTimer);
      estimate = null;
      for (const id of ['order-history','order-analysis','store-rule']) byId(id).disabled = true;
      byId('save').disabled = true;
      dailyRow.hidden = dailyStatus.hidden = true;
      fixed(dailyStatus, '');
      for (const node of resultCells) {
        fixed(node, '—');
        node.className = '';
      }
      fixed(byId('basis'), '');
      fixed(byId('status'), text);
    }
    const makeBinder = (callback) =>
      globalThis.PerpAtlasBinding?.create({
        onChange: callback,
        ignoreTarget: (target) => target === host || host.contains(target),
      });
    const whenBound = (state, type) => {
      if (dead) return;
      if (type === 'size') {
        const previous = size;
        size = state;
        if (state.status === 'bound') byId('unit').value = state.unit;
        const detected =
          state.status === 'bound' && (state.side === 'long' || state.side === 'short') ? state.side : null;
        showSide(detected, state.status === 'lost' || (previous.status === 'bound' && state.status === 'picking'));
        const value =
          state.status === 'bound' && state.value != null && Number.isFinite(state.value)
            ? priceFormat.format(state.value) + ' ' + state.unit
            : null;
        fixed(byId('size'), value || sizeLabels[state.status] || sizeLabels.idle);
        fixed(byId('bound-label'), '取引所の注文数量 · ' + (names[context.venue] || context.venue) + ' SOL');
        fixed(byId('pick-size'), context.venue === 'jupiter' ? 'Amount（担保）欄を選択' : state.status === 'bound' ? '注文数量欄を選び直す' : '注文数量欄を選択');
      } else {
        price = state;
        fixed(
          byId('field-info'),
          state.status === 'bound' && Number.isFinite(state.value)
            ? priceFormat.format(state.value) + ' ' + priceUnit + ' · 指値欄と連携中'
            : state.message || '取引所の指値欄を選択してください。'
        );
      }
      memoryControls(type);
      updateEstimate();
    };
    const sizeBinder = editing ? makeBinder((s) => whenBound(s, 'size')) : null;
    const priceBinder = editing ? makeBinder((s) => whenBound(s, 'price')) : null;
    const guardContainer = document.createElement('div');
    byId('trade').append(guardContainer);
    const guard = editing && globalThis.PerpAtlasGuard?.mount({
      container:guardContainer, venue:context.venue, active,
      getOrder:() => sizeBinder?.orderSnapshot?.() ?? blank,
      async onEntry(action) {
        const own = generation;
        sizeBinder?.refresh();
        if (byId('source').value === 'field') priceBinder?.refresh();
        if (!active()) return false;
        const matches = estimate && own === generation && size.status === 'bound' &&
          size.unit === action.unit && size.value === action.value && byId('side').value === action.side &&
          (byId('source').value !== 'market' || market?.validUntil > action.clickedAt);
        const payload = {action:{...action, estimateId:matches ? estimate.id : null,
          ...(appliedRuleId ? {ruleId:appliedRuleId, ruleInputs:ruleInputs()} : {})}};
        let result;
        try { result = await send('live-entry-save', payload); }
        catch {
          if (!active()) return false;
          result = await send('live-entry-save', payload);
        }
        if (result?.ok && active()) byId('saved-plans').hidden = false;
        return result?.ok ? result : false;
      },
    });
    const validNumber = (id, min, max) => {
      const n = byId(id).valueAsNumber;
      return Number.isFinite(n) && n >= min && n <= max ? n : null;
    };

    function ruleInputs() {
      return {
        targetPct: validNumber('target', 0.000001, 99.99),
        stopPct: validNumber('stop', 0.000001, 99.99),
        compareRatio: validNumber('ratio', 0.1, 1000) / 100,
        feeBps: validNumber('fee', 0, 100),
        slippageBps: validNumber('slip', 0, 100),
        holdMinutes: Number(byId('hold').value),
        carryBpsPerHour: validNumber('carry', 0, 100),
        thresholdPct: validNumber('threshold', 0, 100),
        exitMode: byId('exit-mode').value,
      };
    }

    function updateEstimate() {
      const own = ++generation;
      clearTimeout(debounceTimer);
      if (!active() || !editing) return;
      resetPastDate();
      clearOutputs('');
      fixed(byId('compare-label'), '比較 ' + (byId('ratio').value || '—') + '%');
      if (!open) return;
      const status = (text) => fixed(byId('status'), text);
      if (!byId('unit').value) return status('数量欄に表示されている単位を選んでください。');
      if (size.status !== 'bound' || !Number.isFinite(size.value) || size.value <= 0)
        return status(size.message || '取引所の数量欄を選び、注文数量を入力してください。');
      if (!byId('side').value)
        return status(venueSideRequired ? names[context.venue] + 'のSOL注文欄で売買方向を確認してください。' : '試算する方向を選んでください。');
      const source = byId('source').value;
      const draft = {unit:size.unit, value:size.value, side:byId('side').value, ...ruleInputs()};
      if (Object.values(draft).includes(null) || draft.compareRatio <= 0)
        return status('出口幅、比較サイズ、費用の値を確認してください。');
      if (declaration) {
        draft.dailyPnl = declaration.baseline;
        draft.dailyEnteredAt = declaration.enteredAt;
        draft.dailyTimeZone = dailyZone.value;
      }
      if (appliedRuleId) draft.ruleId = appliedRuleId;
      if (source === 'market') {
        if (!market || market.validUntil <= Date.now())
          return status('公開価格を取得するか、取引所の指値欄または手入力の価格を選んでください。');
      } else {
        draft.entryPrice =
          source === 'field' ? (price.status === 'bound' ? price.value : null) : byId('manual').valueAsNumber;
        draft.entrySource = source === 'field' ? 'limit-field' : 'manual';
        if (!Number.isFinite(draft.entryPrice) || draft.entryPrice <= 0)
          return status('正の入口価格（' + (source === 'field' ? priceUnit : 'USD / SOL') + '）が必要です。');
      }
      status('試算中…');
      debounceTimer = setTimeout(async () => {
        try {
          const result = await send('live-estimate', { draft });
          if (!active() || own !== generation || !open) return;
          if (!result?.ok) return clearOutputs(result?.error || '試算に必要なデータがありません。');
          estimate = result.estimate;
          if (estimate.validUntil <= Date.now()) return updateEstimate();
          if ((source !== 'market' || estimate.validUntil < market?.validUntil) && Number.isFinite(estimate.validUntil)) {
            estimateTimer = setTimeout(() => {
              if (!active() || own !== generation) return;
              if (document.hidden) clearOutputs('取引タブに戻ると、現在の入力で再試算します。');
              else updateEstimate();
            }, Math.max(1, estimate.validUntil - Date.now()));
          }
          if (appliedRuleId && !estimate.preset) {
            appliedRuleId = null;
            ruleStatus('保存版と条件が一致しないため、手動設定で試算しました。');
          }
          for (const id of ['order-history','order-analysis','store-rule']) byId(id).disabled = false;
          const { current, comparison, dailyProjection: daily } = estimate;
          if (daily) {
            dailyRow.hidden = dailyStatus.hidden = false;
            dailyStatus.replaceChildren('自己申告 ', privateAmount(daily.baseline), '（' + daily.timeZone + '）' +
              (daily.reason ? ' · ' + daily.reason : ' ＋ 下位10%の平均'));
            for (const [id, value] of [['d1', daily.current], ['d2', daily.comparison]]) {
              const cell = byId(id);
              cell.replaceChildren(privateAmount(value));
              cell.className = value > 0 ? 'up' : value < 0 ? 'down' : '';
            }
          }
          for (const [id, v] of [
            ['n1', estimate.notional],
            ['n2', estimate.compareNotional],
            ['t1', current.takeProfit],
            ['t2', comparison.takeProfit],
            ['s1', current.stopLoss],
            ['s2', comparison.stopLoss],
            ['h1', current.mean],
            ['h2', comparison.mean],
            ['w1', current.winMean], ['w2', comparison.winMean],
            ['loss1', current.lossMean], ['loss2', comparison.lossMean],
            ['l1', current.worstDecileMean], ['l2', comparison.worstDecileMean],
          ]) {
            const node = byId(id);
            fixed(node, amount(v));
            node.className = v > 0 && !id.startsWith('n') ? 'up' : v < 0 ? 'down' : '';
          }
          fixed(
            byId('basis'),
            '入口 ' +
              priceFormat.format(estimate.entryPrice) +
              ' · 利確 ' +
              priceFormat.format(estimate.takeProfitPrice) +
              ' · 損切 ' +
              priceFormat.format(estimate.stopLossPrice) +
              ' USD / SOL' +
              (estimate.usdAssumption ? '。' + estimate.usdAssumption : '')
          );
          status(
            estimate.evaluated > 0
              ? '過去平均 ' +
                  estimate.evaluated +
                  '件 · 現物15分変動幅 ' + draft.thresholdPct + '%、保有上限 ' + draft.holdMinutes + '分での市場再生。' +
                  (estimate.priceBasis === 'oracle' ? 'オラクル参照価格での仮想約定。出来高は未取得。' : '')
              : estimate.historyReason || '市場履歴の平均は未取得です。'
          );
          byId('save').disabled = saving || savedId === estimate.id;
        } catch {
          if (active() && own === generation)
            clearOutputs('拡張との接続が切れました。取引所ページを再読み込みしてください。');
        }
      }, 80);
    }

    function expireMarket(quote) {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(
        () => {
          if (!active() || market !== quote) return;
          market = null;
          fixed(byId('market-info'), '参照価格の期限が切れました。');
          if (byId('source').value === 'market') updateEstimate();
          if (open && !document.hidden && byId('source').value === 'market') refreshMarket();
        },
        Math.max(1, quote.validUntil - Date.now())
      );
    }
    function mayRefreshMarket() {
      return active() && editing && hasPublic && open && !document.hidden && byId('source').value === 'market';
    }
    async function refreshMarket() {
      if (!active() || fetching || !editing || !hasPublic) return;
      const own = ++request;
      clearTimeout(retryTimer);
      fetching = true;
      byId('refresh').disabled = true;
      fixed(byId('market-info'), '取引所の価格を取得中…');
      try {
        const result = await send('live-market');
        if (!active() || request !== own) return;
        if (
          !result?.ok ||
          !Number.isFinite(result.market?.price) ||
          !Number.isFinite(result.market.validUntil) ||
          result.market.validUntil <= Date.now()
        ) {
          market = null;
          fixed(byId('market-info'), result?.error || '期限内の公開価格を取得できませんでした。');
        } else {
          market = result.market;
          fixed(
            byId('market-info'),
            priceFormat.format(market.price) +
              ' ' + priceUnit + ' · ' +
              market.source +
              (Number.isFinite(market.observedAt) ? ' · 観測 ' + utc(market.observedAt) : '') +
              ' · 取得 ' +
              utc(market.fetchedAt)
          );
          expireMarket(market);
        }
      } catch {
        if (active() && request === own) {
          market = null;
          fixed(byId('market-info'), '公開価格を取得できませんでした。');
        }
      } finally {
        if (active() && request === own) {
          fetching = false;
          byId('refresh').disabled = false;
          updateEstimate();
          if (!market && mayRefreshMarket()) {
            retryTimer = setTimeout(() => {
              if (mayRefreshMarket()) refreshMarket();
            }, 15_000);
          }
        }
      }
    }
    function sourceChanged() {
      const source = byId('source').value;
      clearTimeout(retryTimer);
      byId('market-ui').hidden = source !== 'market';
      byId('field-ui').hidden = source !== 'field';
      byId('manual-ui').hidden = source !== 'manual';
      if (source !== 'field') priceBinder?.reset();
      if (!market && mayRefreshMarket()) refreshMarket();
      updateEstimate();
    }
    function setOpen(value) {
      open = value;
      if (!value) clearTimeout(retryTimer);
      byId('body').hidden = !value;
      shadow.querySelector('.card').classList.toggle('compact', !value);
      byId('toggle').textContent = value ? '畳む' : '注文前分析';
      byId('toggle').setAttribute('aria-expanded', String(value));
      byId('dock').hidden = !value;
      if (value && editing && hasPublic && byId('source').value === 'market' && !market && !document.hidden)
        refreshMarket();
      updateEstimate();
    }
    function place() {
      host.toggleAttribute('data-right', dockRight);
      byId('dock').textContent = dockRight ? '左へ移動' : '右へ移動';
    }
    byId('dock').onclick = () => {
      dockRight = !dockRight;
      place();
    };
    byId('toggle').onclick = () => setOpen(!open);
    byId('dismiss').onclick = () => {
      hiddenPath = path;
      controller.destroy();
    };
    for (const id of ['market-view', 'pick-chart']) byId(id).hidden = context.symbol !== 'SOL';
    byId('market-view').onclick = async (e) => {
      if (!e.isTrusted || !active()) return;
      try {
        const reply = await send('open-analysis', { section: 'market' });
        if (!reply?.opened) throw Error();
      } catch { if (active()) fixed(byId('chart-status'), '市況を開けませんでした。'); }
    };
    byId('pick-chart').onclick = async (e) => {
      const button = byId('pick-chart'), feedback = byId('chart-status');
      if (!e.isTrusted || !active() || button.disabled) return;
      fixed(feedback, '30秒以内にチャートの確定したローソク足をクリックしてください。Escで終了します。');
      button.disabled = true;
      try {
        const estimateId = estimate?.id;
        const picked = await send('live-chart');
        if (!active()) return;
        if (!picked?.bar) throw Error(picked?.error || '足を特定できませんでした。');
        sizeBinder?.refresh();
        if (byId('source').value === 'field') priceBinder?.refresh();
        if (estimateId && estimate?.id !== estimateId)
          throw Error('選択中に注文試算が変わりました。現在の数量と足を確認して選び直してください。');
        const result = estimateId
          ? await send('live-analysis', { id: estimateId, section: 'analysis', bar: picked.bar })
          : await send('open-analysis', { bar: picked.bar });
        if (!result?.opened) throw Error(result?.error || '選択足を開けませんでした。');
        if (active()) fixed(feedback, '選択した足の分析を開きました。');
      } catch (err) { if (active()) fixed(feedback, err.message || '足を選び直してください。'); }
      finally { if (active()) button.disabled = false; }
    };
    byId('dashboard').onclick = async (e) => {
      if (!e.isTrusted || !active()) return;
      try {
        const result = await send('open-analysis', { section: 'journal' });
        if (!result?.opened) throw Error();
      } catch {
        fixed(byId('dashboard'), '拡張を再読み込みしてください');
      }
    };
    byId('saved-plans').onclick = async (e) => {
      if (!e.isTrusted || !active()) return;
      try {
        await send('open-analysis', { section: 'plans' });
      } catch {
        fixed(byId('status'), '保存済み計画を開けませんでした。');
      }
    };
    byId('save').onclick = async (e) => {
      if (!e.isTrusted || !active() || !estimate || saving) return;
      const before = generation;
      sizeBinder?.refresh?.();
      if (byId('source').value === 'field') priceBinder?.refresh?.();
      if (before !== generation || !estimate) return;
      if (byId('source').value === 'market' && (!market || market.validUntil <= Date.now())) {
        updateEstimate();
        refreshMarket();
        return;
      }
      const id = estimate.id,
        own = generation;
      saving = true;
      byId('save').disabled = true;
      try {
        const result = await send('live-save', { id });
        if (!active() || own !== generation) return;
        if (!result?.ok) {
          updateEstimate();
          fixed(byId('status'), result?.error || '保存できませんでした。再試算します。');
          return;
        }
        savedId = id;
        byId('saved-plans').hidden = false;
        fixed(byId('status'), 'この端末に注文計画を保存しました。');
      } catch {
        if (active() && own === generation) fixed(byId('status'), '注文計画を保存できませんでした。');
      } finally {
        saving = false;
        if (active()) byId('save').disabled = !estimate || savedId === estimate.id;
      }
    };
    for (const [id,section] of [['order-history','similar'],['order-analysis','analysis']]) {
      byId(id).onclick = async (event) => {
        if (!event.isTrusted || !active()) return;
        sizeBinder?.refresh();
        if (byId('source').value === 'field') priceBinder?.refresh();
        if (!estimate) return;
        try {
          const result = await send('live-analysis',{id:estimate.id,section});
          if (!result?.opened) throw Error(result?.error || '分析画面を開けませんでした。');
        } catch (err) { if (active()) fixed(byId('status'),err.message); }
      };
    }
    let savedRules = [];
    const ruleStatus = text => fixed(byId('rule-status'),text);
    async function loadRules(id) {
      const result = await send('live-rules');
      if (!active() || !result?.ok) throw Error(result?.error || '保存したルールを取得できません。');
      savedRules = result.records;
      const select = byId('rule-list');
      select.replaceChildren(...savedRules.map(row => new Option(row.name+' · v'+row.version,row.id)));
      byId('apply-rule').disabled = !savedRules.length;
      if (id) select.value = id;
      if (!savedRules.length) select.append(new Option('保存したルールはありません',''));
    }
    byId('order-rules').ontoggle = () => {
      if (byId('order-rules').open) loadRules().catch(err=>ruleStatus(err.message));
    };
    byId('store-rule').onclick = async (event) => {
      if (!event.isTrusted || !active() || byId('store-rule').disabled) return;
      sizeBinder?.refresh();
      if (byId('source').value === 'field') priceBinder?.refresh();
      if (!estimate) return;
      byId('store-rule').disabled = true;
      try {
        const result = await send('live-rule-save',{id:estimate.id,name:byId('rule-name').value});
        if (!result?.ok) throw Error(result?.error || '条件を保存できません。');
        await loadRules(result.id);
        ruleStatus('分析画面でも呼び出せるよう、この取引所に条件を保存しました。');
      } catch (err) { ruleStatus(err.message); }
      finally { if (active()) byId('store-rule').disabled = !estimate; }
    };
    byId('apply-rule').onclick = event => {
      if (!event.isTrusted || !active()) return;
      const rule = savedRules.find(row=>row.id === byId('rule-list').value);
      if (!rule) return;
      for (const [id,field] of [['hold','holdMinutes'],['carry','carryBpsPerHour'],['threshold','thresholdPct'],
        ['fee','feeBps'],['slip','slippageBps'],['exit-mode','exitMode'],['target','targetPct'],['stop','stopPct']]) {
        if (rule.draft[field] != null) byId(id).value = rule.draft[field];
      }
      byId('ratio').value = 100 * rule.draft.compareNotional / rule.draft.notional;
      byId('exit-mode').value = rule.draft.exitMode ?? 'time';
      appliedRuleId = rule.id;
      byId('rule-name').value = rule.name;
      ruleStatus(rule.name + ' v' + rule.version + ' を取引所の入力数量・方向で再計算します。');
      updateEstimate();
    };
    byId('unit').onchange = () => {
      sizeBinder?.reset();
      updateEstimate();
    };
    byId('pick-size').onclick = (e) => {
      if (!e.isTrusted) return;
      if (!byId('unit').value) {
        byId('unit').focus();
        fixed(byId('status'), '数量欄に表示されている単位を先に選んでください。');
        return;
      }
      sizeBinder?.pick(byId('unit').value);
    };
    byId('pick-price').onclick = (e) => {
      if (e.isTrusted) priceBinder?.pick('PRICE');
    };
    byId('side').onchange = updateEstimate;
    byId('source').onchange = () => {
      sourceEdited = true;
      sourceChanged();
    };
    byId('manual').oninput = updateEstimate;
    // Even a closed shadow tree exposes keystrokes to page capture listeners.
    // Keep the editable field in a private extension page, never in this document.
    dailyEdit.onclick = async event => {
      if (!event.isTrusted || !active() || dailyEdit.disabled) return;
      resetPastDate();
      const token = crypto.randomUUID();
      editor = { token, date: localDate(Date.now()) };
      dailyEdit.disabled = true;
      try {
        const result = await send('live-daily-editor', { token });
        if (!result?.opened) throw Error();
      } catch {
        if (active() && editor?.token === token) {
          editor = null;
          fixed(dailyNote, '入力画面を開けません。取引タブを再読み込みしてください。');
        }
      } finally {
        dailyEdit.disabled = false;
      }
    };
    dailyClear.onclick = event => {
      if (!event.isTrusted || !active()) return;
      resetDaily('申告額を消去しました。');
      updateEstimate();
    };
    dailyZone.onchange = () => {
      resetDaily('日付の基準を変更しました。確定損益は別ウィンドウで入力できます。');
      updateEstimate();
    };
    for (const id of ['target','stop','ratio','fee','slip','hold','carry','threshold','exit-mode']) byId(id).oninput = () => {
      if (appliedRuleId) ruleStatus('条件を変更したため、手動設定で試算します。');
      appliedRuleId = null;
      updateEstimate();
    };
    byId('refresh').onclick = refreshMarket;
    const visible = () => {
      if (!document.hidden && open && (!estimate || estimate.validUntil <= Date.now())) updateEstimate();
      if (!mayRefreshMarket()) {
        clearTimeout(retryTimer);
        return;
      }
      if (!market || market.validUntil <= Date.now()) refreshMarket();
    };
    document.addEventListener('visibilitychange', visible);
    const controller = {
      dailyMessage(message) {
        const now = Date.now();
        if (!active() || !editor || message.token !== editor.token || editor.date !== localDate(now))
          return { ok: false };
        if (message.type === 'daily-read') {
          // Consume the URL token on first read. Only that document has the
          // replacement, so a canceled or reloaded window cannot replay it.
          if (editor.ready) return { ok: false };
          editor.token = crypto.randomUUID();
          editor.ready = true;
          return { ok: true, token: editor.token, venue: names[context.venue], date: editor.date, timeZone: dailyZone.value,
            baseline: declaration?.baseline ?? null };
        }
        if (!editor.ready) return { ok: false };
        const { baseline } = message;
        if (!Number.isFinite(baseline) || Math.abs(baseline) > 1e9) return { ok: false };
        editor = null;
        declaration = { baseline, enteredAt: now };
        dailyClear.hidden = false;
        fixed(dailyEdit, '確定損益を変更 ↗');
        fixed(dailyNote, 'このタブの試算に申告額を反映しました。');
        updateEstimate();
        return { ok: true };
      },
      reveal() {
        setOpen(true);
      },
      destroy() {
        dead = true;
        ++generation;
        ++request;
        clearTimeout(debounceTimer);
        clearTimeout(expiryTimer);
        clearTimeout(estimateTimer);
        clearTimeout(retryTimer);
        document.removeEventListener('visibilitychange', visible);
        guard?.destroy?.();
        sizeBinder?.destroy();
        priceBinder?.destroy();
        host.remove();
        if (panel === controller) panel = null;
      },
    };
    byId('trade').hidden = !editing;
    byId('save').hidden = !editing;
    byId('unsupported').hidden = editing;
    if (!editing) {
      fixed(
        byId('unsupported'),
        context.symbol
          ? 'この市場（' + context.symbol + '）の注文連携は未対応です。'
          : 'このURLでは銘柄を特定できません。'
      );
      if (context.venue === 'phoenix' && path === '/') {
        const link = document.createElement('a');
        link.href = 'https://www.phoenix.trade/SOL';
        link.textContent = 'SOLの注文画面で連携する';
        byId('unsupported').append(' ', link);
      }
    }
    showSide(null);
    if (!hasPublic) {
      byId('source').value = 'field';
      byId('source').options[0].disabled = true;
    }
    place();
    setOpen(editing || forceOpen);
    if (editing) sourceChanged();
    if (
      editing &&
      context.venue === 'bulk' &&
      !location.search &&
      !location.hash &&
      sizeBinder?.restore &&
      chrome.storage?.local
    ) {
      byId('remembered').hidden = false;
      for (const kind of ['size', 'price']) {
        const binder = kind === 'size' ? sizeBinder : priceBinder;
        const name = kind === 'size' ? '数量欄' : '指値欄';
        let operation = 0;
        async function apply(action) {
          const own = ++operation,
            state = memory[kind];
          state.busy = true;
          memoryControls(kind);
          let message;
          try {
            if (action === 'restore') {
              const result = await binder.restore(kind);
              if (!active() || own !== operation) return;
              state.saved = result.saved;
              if (result.saved && kind === 'price' && !sourceEdited) {
                byId('source').value = 'field';
                sourceChanged();
              }
              if (result.saved)
                message = result.restored
                  ? name + 'を再照合しました。'
                  : name + 'を特定できません。表示後に再照合するか、欄を選び直してください。';
            } else if (action === 'remember') {
              const ok = await binder.remember();
              if (!active() || own !== operation) return;
              if (ok) state.saved = true;
              message = ok
                ? name + 'の識別情報を記憶しました。'
                : '次回も識別できる注文欄か確認できませんでした。';
            } else {
              const ok = await binder.forget(kind);
              if (!active() || own !== operation) return;
              if (ok !== false) {
                state.saved = false;
                binder.reset();
                message = name + 'の記憶と連携を解除しました。';
              } else message = name + 'の記憶を解除できませんでした。';
            }
            if (message) fixed(byId('memory-' + kind), message);
          } catch {
            if (active() && own === operation)
              fixed(byId('memory-' + kind), name + 'の記憶設定を読み書きできませんでした。');
          } finally {
            if (active() && own === operation) {
              state.busy = false;
              memoryControls(kind);
            }
          }
        }
        for (const action of ['remember', 'restore', 'forget']) {
          byId(action + '-' + kind).onclick = (e) => {
            if (e.isTrusted && active()) apply(action);
          };
        }
        apply('restore');
      }
    }
    return controller;
  }

  async function update(forceOpen = false) {
    const path = location.pathname;
    const routeUrl = location.href;
    if (routeUrl !== currentUrl) {
      panel?.destroy();
      currentUrl = routeUrl;
      hiddenPath = null;
    } else if (panel) {
      if (forceOpen) panel.reveal();
      return;
    }
    if (hiddenPath === path && !forceOpen) return;
    hiddenPath = null;
    const own = ++routeGeneration;
    try {
      const result = await chrome.runtime.sendMessage({ type: 'read-venue', path });
      if (own !== routeGeneration || routeUrl !== location.href || !result?.available || !result.context)
        return;
      panel = createPanel(result.context, path, forceOpen);
    } catch {
      if (own === routeGeneration) panel?.destroy();
    }
  }
  chrome.runtime.onMessage?.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'daily-read' || message?.type === 'daily-apply') {
      if (sender.url?.split('#')[0] !== chrome.runtime.getURL('daily-editor.html')) return;
      reply(panel?.dailyMessage(message) ?? { ok: false });
      return;
    }
    if (message?.type !== 'show-analysis-panel') return;
    update(true).then(() => reply({ opened: !!panel }));
    return true;
  });
  window.navigation?.addEventListener('currententrychange', () => update());
  window.addEventListener('popstate', () => update());
  window.addEventListener('pageshow', () => update());
  window.addEventListener('pagehide', () => {
    ++routeGeneration;
    panel?.destroy();
  });
  update();
})();
