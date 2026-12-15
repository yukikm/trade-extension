(async () => {
  if (globalThis.PerpAtlasPanelInstalled) return;
  globalThis.PerpAtlasPanelInstalled = true;
  // The previous isolated world may have been torn down by a disable/update
  // without a pagehide. Replace only a host created by this extension.
  for (const old of document.querySelectorAll('html > aside[aria-label="Perp Atlas"][data-perp-atlas-panel]'))
    old.remove();
  if (globalThis.PerpAtlasI18n) await globalThis.PerpAtlasI18n.ready;
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const locale = tr('ja-JP', 'en-US');
  const names = {
    bulk: 'BULK',
    pacifica: 'Pacifica',
    jupiter: 'Jupiter Perps',
    phoenix: 'Phoenix Perp',
    gmtrade: 'GMTrade',
  };
  const dollars = new Intl.NumberFormat(locale, {
    style: 'currency',
    currency: 'USD',
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  const priceFormat = new Intl.NumberFormat(locale, { maximumFractionDigits: 9 });
  const smallAmount = new Intl.NumberFormat(locale, { maximumSignificantDigits: 10 });
  const displayNumber = value => (value < 1 ? smallAmount : priceFormat).format(value);
  const utc = (time) => new Date(time).toISOString().slice(11, 19) + ' UTC';
  const amount = (n) => {
    if (!Number.isFinite(n)) return '—';
    if (n !== 0 && Math.abs(n) < 0.005) return n < 0 ? '-<$0.01' : '<$0.01';
    return dollars.format(n || 0);
  };
  const fixed = (node, value) => {
    if (node.textContent !== value) node.textContent = value;
  };
  const blank = { status: 'idle', unit: null, value: null };
  const sizeLabels = {
    idle: tr('未連携', 'Not linked'),
    picking: tr('数量欄をクリック', 'Click the size field'),
    bound: tr('入力待ち', 'Waiting for input'),
    closing: tr('決済専用', 'Reduce only'),
    held: tr('試算を保留中', 'Estimate paused'),
    lost: tr('再選択が必要', 'Reselect field'),
  };
  let panel,
    currentUrl,
    hiddenPath,
    routeGeneration = 0,
    draftRevision = 0;

  const panelCss = `
    :host { all:initial; position:fixed; z-index:2147483646; left:0; top:0; color-scheme:dark; }
    * {box-sizing:border-box}
    .card {--panel-width:initial;--panel-height:initial;width:var(--panel-width,358px);height:var(--panel-height,auto);
      max-width:calc(100vw - 24px);max-height:calc(100vh - 24px);overflow:auto;overscroll-behavior:contain;scroll-padding-top:110px;
      border:1px solid #52687b;border-radius:10px;background:#142638;color:#f6f6ef;box-shadow:0 8px 34px #0006;
      font:13px/1.48 system-ui,-apple-system,"Noto Sans CJK JP",sans-serif;font-variant-numeric:tabular-nums;scrollbar-width:thin;scrollbar-color:#536a7d transparent}
    [hidden] {display:none!important}
    button,input,select {font:inherit;color:inherit}
    button,select {cursor:pointer}
    button,input,select {border:1px solid #506579;border-radius:6px;background:#20374c;padding:6px 8px;min-height:32px}
    button:disabled {opacity:.55;cursor:default}
    button:hover:not(:disabled), select:hover {border-color:#94bed8}
    :focus-visible {outline:2px solid #ffc580;outline-offset:2px}
    .panel-head {position:sticky;top:0;z-index:1;background:#142638}
    .bar {display:flex;align-items:center;gap:4px;padding:9px 8px;background:#1d354a}
    .brand {font-size:15px;letter-spacing:-.4px;font-weight:750;display:flex;gap:6px;align-items:center;white-space:nowrap;min-width:0}
    .mark {width:24px;height:18px;position:relative;flex:none}
    .mark::before,.mark::after {content:"";position:absolute}
    .mark::before {width:7px;height:7px;right:2px;border-radius:50%;background:#ff7949}
    .mark::after {inset:0;background:currentColor;clip-path: polygon(0 94%, 44% 6%, 69% 55%, 76% 42%, 100% 94%, 82% 94%, 76% 79%, 69% 94%, 44% 44%, 37% 59%, 55% 94%, 35% 94%, 28% 79%, 20% 94%);}
    .tools {display:flex;gap:3px;margin-left:auto}
    .tools button {padding:4px 6px;min-height:29px;font-size:11px;white-space:nowrap;background:transparent}
    .tools #dismiss {font-size:17px;line-height:1;min-width:29px;border-color:transparent}
    .tools button:hover {background:#36536c}
    .main {display:grid;grid-template-columns:minmax(0,1fr);gap:10px;padding:11px 13px}
    fieldset {margin:0;padding:0;border:0;min-width:0}
    label {display:grid;gap:4px;color:#c5d3dd;font-size:12px}
    input,select {width:100%;min-width:0;font-size:13px;color:#f6f6ef}
    input[type=checkbox] {width:18px;min-height:18px;margin:0;accent-color:#ffc580}
    .row {display:flex;align-items:end;gap:8px}.row>* {flex:1;min-width:0}
    #trade {gap:9px;grid-template-columns:minmax(0,1fr);--rule:#385168;--tint:#1d354a;--hint:#b8cbd9;--warm:#fadaac}
    #trade h3 {margin:0;font-size:14px;line-height:1.45}
    .order-heading {display:flex;align-items:center;justify-content:space-between;gap:6px;flex-wrap:wrap}
    #size-mode {display:flex;gap:2px;padding:2px;background:#0e1f2e;border-radius:7px}
    #size-mode button {padding:4px 9px;min-height:27px;font-size:12px;border:1px solid transparent;background:none;color:#c5d3dd}
    #size-mode button[aria-pressed=true] {background:#29435b;border-color:#52687b;color:#fff;font-weight:650}
    #size-mode button:hover {border-color:#94bed8}
    #order-intro {margin:-4px 0 0;color:#c5d3dd;font-size:12px;text-wrap:pretty}
    #manual-order {display:flex;gap:0;align-items:end;flex:1.65}
    #manual-order label:first-child {flex:1;min-width:0}
    #manual-size {border-radius:6px 0 0 6px}
    #manual-unit {border-radius:0 6px 6px 0;max-width:44%;margin-left:-1px}
    #manual-order :focus-visible {z-index:1}
    #trade input::placeholder {color:#a8bfd0;opacity:1}
    #manual-price {display:flex;align-items:end;gap:8px}
    #manual-price label {flex:1;min-width:0}
    #trade #entry::placeholder {color:#f6f6ef}
    #trade #manual-size:placeholder-shown {border-color:#ffc580}
    #use-market {font-size:12px;color:#fae6c4;background:transparent;padding-inline:10px}
    .step {display:flex;align-items:center;gap:7px}
    .step > span {display:inline-grid;place-items:center;width:20px;height:20px;border-radius:50%;
      background:#354b5d;color:var(--warm);font-size:12px;font-weight:700}
    #order-actions {gap:9px;grid-template-columns:minmax(0,1fr)}
    #order-actions > section {display:grid;gap:6px;min-width:0;overflow-wrap:anywhere}
    #order-pnl {padding:10px 12px;background:var(--tint);border-radius:8px}
    #order-pnl .outcomes {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));padding-top:2px}
    .exit-amount {display:grid;align-content:start;gap:1px;font-size:12px}
    .exit-amount:first-child {padding-right:8px}
    .exit-amount + .exit-amount {border-left:1px solid #476077;padding-left:12px}
    #order-pnl .outcomes b {font-size:20px;letter-spacing:-.02em}
    .plan-preview {display:grid;gap:9px;color:var(--hint);border-top:1px solid var(--rule);padding-top:9px}
    .plan-preview p {margin:0}
    .plan-preview .step {font-size:12px}
    #trade:not(:has(#manual-mode[aria-pressed=true])) .plan-preview,
    #trade:not(:has(#manual-size:placeholder-shown)) .plan-preview {display:none}
    #order-pnl .note {color:#c5d3dd}
    .notional-line {border-top:1px solid #476077;padding-top:5px;font-size:12px}
    #order-pnl #usd-assumption:empty {display:none}
    #order-actions .note,#order-breakdown p {font-size:12px}
    #trade .minor {background:none;color:var(--warm);border:0;font-size:12px;padding:3px 0;min-height:26px}
    #trade .minor:hover {text-decoration:underline;text-underline-offset:3px}
    #order-actions b,#order-history-preview b {font-size:16px;line-height:1.4;font-weight:650}
    #order-actions #order-ai {min-height:42px;font-weight:700;font-size:14px}
    #trade #save {justify-self:center;padding-inline:10px}
    #size-presets {display:flex;gap:6px}
    #size-presets button {flex:1;min-width:0;padding-inline:4px}
    #size-presets button[aria-pressed=true] {color:var(--warm);border-color:var(--warm)}
    #trade #order-ai-notice {text-align:center}
    #current-size:not(:empty) + span:before {content:" · "}
    #order-history-ai {width:100%;margin-top:7px}
    #order-history-notice {margin-top:4px}
    #order-actions #hourly-test {font-size:12px;min-height:34px}
    #order-actions #hourly-test[aria-pressed=true] {min-height:26px;background:transparent;color:#fadaac;border:0;padding:3px 0;justify-self:start}
    #order-actions #replay-count:empty,#size-ratio-example:empty {display:none}
    #guard-notice {font-size:12px;color:#fae6c4;display:block;margin-top:3px}
    #account-tools[open] #guard-notice,#guard-notice:empty {display:none}
    #order-history-preview {display:grid;gap:5px;overflow-wrap:anywhere}
    #replay-stats {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
    #ten-plan #ten-total {font-size:16px}
    #ten-targets {padding:0;accent-color:#fadaac;cursor:pointer;min-height:26px}
    #ten-plan .order-heading {font-size:12px}
    #trade .tools-group {border-top:1px solid var(--rule);min-width:0}
    #trade .tools-group > summary {padding:9px 0 0;font-size:13px;overflow-wrap:anywhere}
    #trade .drawer-hint {color:var(--hint);font-size:11px;font-weight:400;margin-left:9px}
    #trade .tools-group[open] > summary {color:var(--warm);margin-bottom:9px}
    #trade .options {border-radius:8px;background:#102131;padding:4px 10px;gap:3px;grid-template-columns:minmax(0,1fr)}
    #trade .options > details, #trade .options > div {min-width:0;overflow-wrap:anywhere}
    #trade .options details > summary {padding:8px 0;color:#e5eef4;font-weight:550;font-size:13px}
    #trade .options details[open] > summary {color:var(--warm);margin-bottom:2px}
    #trade .options details[open] {padding-bottom:8px}
    #trade .options .note {font-size:12px}
    #trade #order-settings .fields:not(.options) {gap:8px;grid-template-columns:minmax(0,1fr)}
    #order-breakdown .results {table-layout:fixed}
    #order-breakdown small {display:block;color:var(--hint);font-size:11px;font-weight:400}
    #order-breakdown th:first-child {width:36%}
    #trade #linked-order .row {padding:6px 10px;border-radius:6px;background:#1d354a}
    #linked-order[data-linked] .row strong {color:#fff}
    #linked-order[data-linked] {display:flex;align-items:center}
    #linked-order[data-linked] .row {flex:1;flex-wrap:wrap;min-width:0}
    #linked-order[data-linked] button {width:auto}
    #linked-order[data-linked] .row > * {flex:auto}
    #linked-order .note,#linked-price .quote {font-size:12px}
    #linked-price #market-info {font-size:11px}
    #trade #linked-price {gap:4px}
    #market-ui details {flex:1;min-width:0}
    #market-ui summary {padding:0}
    #field-ui button {width:100%;margin-top:5px}
    #trade input[aria-invalid=true] {border-color:#ff9283}
    @container (max-width:330px) {
      #order-pnl .outcomes b {font-size:17px}
      #trade .drawer-hint {display:block;margin-left:14px}
      #order-pnl {padding-inline:8px}
      #size-mode button {padding-inline:6px}
    }
    #trade select:disabled {appearance:none;cursor:default;opacity:1;background:#1a3045;border-color:#32485b;color:#dce6ef}
    #trade #action-status:empty,#trade #status:empty,#trade #position-estimate:empty,#trade #order-assessment:empty {display:none}
    .chosen {display:grid;gap:5px}
    .chosen .row {align-items:center}
    .chosen .row .note {flex:2}
    .chosen strong {font-size:16px;font-weight:650;text-align:right;overflow-wrap:anywhere}
    .chosen button {width:100%;background:#f7f1e7;color:#142638;font-weight:650}
    .chosen[data-linked] button {color:#dce6ef;background:transparent;min-height:28px;padding:4px;font-size:12px;font-weight:500}
    #order-breakdown {overflow-wrap:anywhere}
    #order-breakdown p {margin:0}
    #position-estimate {overflow-wrap:anywhere}
    #position-estimate small {display:block;color:#c5d3dd}
    #position-estimate > div {margin-top:5px}
    #trade summary {padding-block:5px}
    #trade #order-settings input:invalid {border-color:#ff9283}
    @media (pointer:coarse) {#trade :is(button,summary,select,input:not([type=checkbox])) {min-height:40px}}
    .chosen button:enabled:hover,.primary:enabled:hover {background:#ffdbad}
    .chosen[data-linked] button:enabled:hover {background:#20374c}
    .quote,.note {font-size:11px;color:#b8cbd9;margin:0;overflow-wrap:anywhere;text-wrap:pretty}
    .private-amount::after {content:attr(aria-label);font-variant-numeric:tabular-nums;user-select:none}
    .quote-line {display:flex;gap:6px;align-items:center}
    .quote-line:first-child {color:#d8e5ed}
    .quote-line .quote {flex:1}.quote-line button {padding:2px 7px;min-height:25px;font-size:11px}
    summary {cursor:pointer;color:#dce6ef;font-size:12px;font-weight:550;padding:3px 0}
    summary::marker {color:#a2b7ca}
    summary:hover {color:white}
    details[open] summary {margin-bottom:6px}
    .fields {display:grid;gap:7px}
    .results, .assessment-table {color:inherit;border-collapse:collapse;width:100%;font-size:12px;font-variant-numeric:tabular-nums;overflow-wrap:anywhere}
    th,td {padding:4px 2px;border-bottom:1px solid #32485b;text-align:right}
    th:first-child {text-align:left;color:#becfda;font-weight:500}
    thead th {color:#ebeff2;font-weight:600}
    .up {color:#64dfbe}.down {color:#ff9283}
    .status {font-size:12px;line-height:1.45;margin:0;color:#f6e4c5;overflow-wrap:anywhere}
    .bar .symbol {font-size:11px;font-weight:600;color:#c7d5df;letter-spacing:.04em;overflow:hidden;text-overflow:ellipsis}
    .card:not(.compact) {container-type:inline-size}
    .compact .symbol {display:none}
    .external {font-size:12px;color:#c5d3dd;background:transparent}
    @container (max-width:340px) {
      .brand {font-size:13px}
      .tools button {padding-inline:4px}
    }
    @media(max-width:345px){.bar {flex-wrap:wrap}.card{scroll-padding-top:145px}}
    .primary {color:#142638;background:#fae6c4;border-color:#fae6c4;font-weight:650}
    .compact {width:auto;height:auto;min-width:190px}.compact .bar {border-radius:10px}
    .position-change .position-line {display:flex;justify-content:space-between;gap:8px;font-size:12px;overflow-wrap:anywhere}
    .position-change .position-line b {text-align:right;min-width:0}
    .position-change button {font-size:11px}
    .unsupported {font-size:12px;margin:0}
    .unsupported a {color:inherit}
    @media(max-height:560px){.card{max-height:calc(100vh - 12px)}}
`;

  // Build elements directly. DEX pages can require Trusted Types and disallow inline style tags.
  function el(tag, attrs = {}, ...children) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.append(...children);
    return node;
  }
  function buildPanel(shadow, symbol, historyOnly, publicComparisons) {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(panelCss);
    shadow.adoptedStyleSheets = [sheet];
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
        ...(id === 'manual' ? {} : {required:''}),
        min,
        max,
        value,
        inputmode: 'decimal',
        autocomplete: 'off',
      });
    const quantityPicker = box(
      'chosen',
      el('div', { class: 'row', id: 'size-line', hidden: '' },
        el('div', { class: 'note', id: 'bound-label' }),
        el('strong', { id: 'size' }, tr('未連携', 'Not linked'))),
      button('pick-size', tr('注文数量欄を選択', 'Select order size field'), { 'aria-describedby': 'status' })
    );
    quantityPicker.id = 'linked-order';
    const decimalInput = id => el('input', {
      id, type:'text', inputmode:'decimal', autocomplete:'off', maxlength:'32', 'aria-describedby':'status',
    });
    const manualSize = decimalInput('manual-size');
    manualSize.placeholder = tr('例 2', 'e.g. 2');
    const manualUnit = choice('manual-unit', [[symbol, symbol], ['USD', 'USD']]);
    manualUnit.setAttribute('aria-label', tr('数量の単位', 'Size unit'));
    const step = (n, title) => el('h3', {class:'step'}, el('span',{'aria-hidden':'true'},n),title);
    const form = box(
      'fields',
      box('order-heading',
        step(1, tr('あなたの取引プラン','Your trading plan')),
        el('div', {id:'size-mode', role:'group', 'aria-label':tr('入力方法', 'Input method')},
          button('manual-mode', tr('手入力', 'Manual'), {'aria-pressed':'true'}),
          button('link-mode', tr('取引所の注文欄', 'Order form'), {'aria-pressed':'false'}))),
      p('order-intro', 'note'),
      quantityPicker,
      box('row',
        label(el('span', {id:'side-source'}, tr('売買方向', 'Side')),
          choice('side', [
            ['', tr('方向を選択', 'Select a side')],
            ['long', tr('ロング', 'Long')],
            ['short', tr('ショート', 'Short')],
          ])),
        el('div', {id:'manual-order'},
          label(el('span', {id:'size-label'}, tr('数量', 'Size')), manualSize), manualUnit),
        label(tr('数量の単位', 'Size unit'),
          choice('unit', [
            ['', tr('自動判定', 'Detect from field')],
            [symbol, tr(symbol + ' 数量', 'Quantity in ' + symbol)],
            ['USD', tr('想定元本 USD', 'Notional in USD')],
          ]), {id:'linked-unit',hidden:''})
      ),
      el('div', {id:'manual-price'},
        label(el('span', {id:'entry-label'}), decimalInput('entry')),
        button('use-market', tr('現在値を使う', 'Use market price'))),
      el('div', {id:'linked-price', class:'fields', hidden:''},
        label(
          tr('試算に使う価格', 'Entry price source'),
          choice('source', [
            ['market', tr('公開市場の価格', 'Public market price')],
            ['field', tr('取引所の指値欄', 'Exchange limit price field')],
            ['manual', tr('価格を手入力', 'Enter price manually')],
          ])
        ),
        el(
          'div',
          { class: 'quote-line', id: 'market-ui' },
          el('details', {}, el('summary',{id:'linked-quote'}),p('market-info', 'quote')),
          button('refresh', tr('再取得', 'Refresh'))
        ),
        el(
          'div',
          { id: 'field-ui', hidden: '' },
          p('field-info', 'quote', tr('指値の入力欄を選んでください。', 'Select the limit price field.')),
          button('pick-price', tr('指値欄を選択', 'Select limit price field'))
        ),
        label(tr('エントリー価格 (USD / ' + symbol + ')', 'Entry price (USD / ' + symbol + ')'), numeric('manual', '0', '1000000000', ''), {
          id: 'manual-ui',
          hidden: '',
        })
      ),
      box('row',
        label(tr('利確幅 (%)', 'Take profit (%)'), numeric('target', '0.000001', '99.99', '2')),
        label(tr('損切幅 (%)', 'Stop loss (%)'), numeric('stop', '0.000001', '99.99', '1'))
      ),
      el('p', { id: 'status', role: 'status', class: 'status' })
    );
    const timing = el('details', {id:'timing-test'},
      el('summary', {}, tr('入る時刻と保有時間を変える','Change entry and holding times')),
      box('fields',
        label(tr('過去のどの場面で試す？', 'When to enter'), choice('signal-mode', [
          ['similar', tr('今と値動き・出来高が似たとき', 'Similar spot move and volume')],
          ['hourly', tr('毎時00分に入る', 'On the hour')],
          ['threshold', tr('直近15分の現物変動幅', '15-minute spot move')]
        ])),
        label(tr('直近15分の現物変動幅（%）', '15-minute spot move (%)'), numeric('threshold', '0', '100', '0.5'), { id: 'threshold-label' }),
        el('p', { class: 'note', id: 'signal-help', hidden: '' },
          tr(
            '直近の確定足と騰落方向・出来高区分が同じ局面を5分ごとに探し、5分後に入ります。保有期間が重なる局面も別々に数えます。',
            'Every 5 minutes, match the latest closed candle’s direction and volume category. Enter 5 minutes later. Overlapping trades count separately.'
          )),
        label(tr('最長保有時間（分）', 'Max hold (min)'), choice('hold', [['5','5'],['15','15'],['30','30'],['60','60']])),
        button('refresh-history', tr('現物・先物の足を再取得', 'Refresh spot and perp candles'), { hidden: '' }),
        label(tr('過去の試算でいつ決済する？', 'When to exit in the replay'), choice('exit-mode', [
          ['time', tr('利確・損切を使わず時間で決済', 'Time only, ignore target and stop')], ['bracket', tr('利確・損切、または時間切れ', 'Target, stop or time limit')]
        ]))
      )
    );
    const costs = el('details', {id:'cost-test'},
      el('summary', {}, tr('手数料と保有費用を調整する','Adjust fees and holding costs')),
      box('fields',
        box('row',
          label(tr('片道手数料 (%)', 'Fee per side (%)'), numeric('fee', '0', '1', '0.035')),
          label(tr('約定時の価格のずれ (%)', 'Slippage per side (%)'), numeric('slip', '0', '1', '0.02'))
        ),
        label(tr('1時間あたりの保有費用 (%)', 'Holding cost per hour (%)'), numeric('carry', '0', '1', '0')),
        p('fee-summary','note')));
    const remembered = el(
      'details',
      { id: 'remembered', hidden: '' },
      el('summary', {}, tr('次回の注文欄連携', 'Remember order fields')),
      el('p', { class: 'note' }, tr('同じ市場で、識別子・用途・単位を再確認できる欄だけ記憶できます。', 'Only fields with a verifiable ID, purpose and unit can be remembered for this market.'))
    );
    for (const [kind, name] of [
      ['size', tr('数量欄', 'size field')],
      ['price', tr('指値欄', 'limit price field')],
    ]) {
      remembered.append(
        box(
          'row',
          button('remember-' + kind, tr(name + 'を記憶', 'Remember ' + name), { disabled: '' }),
          button('restore-' + kind, tr(name + 'を再照合', 'Relink ' + name), { hidden: '' }),
          button('forget-' + kind, tr(name + 'の記憶を解除', 'Forget ' + name), { hidden: '' })
        ),
        el('p', { class: 'note', role: 'status', id: 'memory-' + kind })
      );
    }
    const rules = el('details',{id:'order-rules'},
      el('summary',{},tr('設定を保存・呼び出す', 'Save or load settings')),
      label(tr('ルール名', 'Rule name'),el('input',{id:'rule-name',maxlength:'48'})),
      button('store-rule',tr('現在の条件を保存', 'Save current settings')),
      label(tr('保存した版', 'Saved version'),choice('rule-list',[])),
      button('apply-rule',tr('この注文の検証に適用', 'Apply to this order')),
      p('rule-status','note'));
    const zones = new Set([Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC', 'Asia/Tokyo', 'UTC']);
    const daily = el('details', { id: 'daily' },
      el('summary', {}, tr('今日の損益を加えて試す', 'Include today’s P&L')),
      box('row',
        label(tr('日付の基準', 'Time zone'), choice('daily-zone', [...zones].map(zone => [zone, zone]))),
        button('edit-daily', tr('確定損益を入力', 'Enter realized P&L'))
      ),
      el('p', { id: 'daily-note', class: 'note', role: 'status' }, tr('今日すでに確定した損益をUSDで入力します。損失はマイナスで入力してください。', 'Enter today’s realized P&L in USD. Use a negative amount for a loss.')),
      button('clear-daily', tr('申告額を消去', 'Clear entered P&L'), { hidden: '' }),
      p('daily-help', 'note', tr(
        '今日の損益に、過去の試算で成績が悪かった10%の平均を加えます。他の保有分は固定し、手入力した金額は休止の判定に使いません。',
        'Adds the worst 10% mean of matched same-day independent settlements and costs. Other positions stay fixed. Reported P&L is excluded from safeguards.'
      ))
    );
    form.id = 'trade';
    const cells = [
      [tr('勝った時の平均', 'Average win'), 'w1', 'w2'],
      [tr('負けた時の平均', 'Average loss'), 'loss1', 'loss2'],
      [tr('1回平均', 'Historical average'), 'h1', 'h2'],
      [tr('損益が低い10%の平均', 'Bottom 10% average'), 'l1', 'l2'],
    ];
    const comparisonRow = (title, left, right) => el('tr', {},
      el('th', {scope:'row'}, title), el('td', {id:left}, '—'), el('td', {id:right}, '—'));
    daily.append(el('div', {id:'daily-projection',hidden:''},
      el('table', {class:'results'},
        el('thead', {}, el('tr', {},
          el('th', {scope:'col'}, tr('当日損益','Daily P&L')),
          el('th', {scope:'col'}, tr('今回','Current')),
          el('th', {scope:'col',id:'daily-ratio'}))),
        el('tbody', {}, comparisonRow(tr('下振れした場合','Daily P&L after downside'), 'd1','d2'))),
      el('p', {id:'daily-status',class:'note',role:'status',hidden:''})));
    const breakdown = el('div', { id:'order-breakdown', class:'fields', hidden:'' },
      el('table', {class:'results'},
        el('thead', {}, el('tr', {},
          el('th', {scope:'col'}, tr('数量', 'Size')),
          el('th', {scope:'col'}, tr('今回', 'Current'), el('small', {id:'plan-size'})),
          el('th', {scope:'col'}, el('span', {id:'comparison-title'}), el('small', {id:'comparison-size'})))),
        el('tbody', {},
          comparisonRow(tr('取引金額','Notional'), 'plan-notional','n2'),
          comparisonRow(tr('利確時','At target'), 'plan-profit','t2'),
          comparisonRow(tr('損切時','At stop'), 'plan-loss','s2'))),
      p('basis','note'),
      el('table', {class:'results'},
        el('thead', {}, el('tr', {},
          el('th', {}, tr('過去の試算', 'Simulated')),
          el('th', {}, tr('今回', 'Current')),
          el('th', {id:'compare-label'}))),
        el('tbody', {}, ...cells.map(row => comparisonRow(...row)))),
      el('p', { id:'signal-status', class:'note', hidden:'' }),
      p('history-status', 'note'),
      el('section', { id:'order-assessment', 'aria-live':'polite' })
    );
    // Keep the ratio editable while the result is invalid or recalculating.
    const sizes = el('details', {id:'size-test'},
      el('summary', {}, tr('数量を変えて損益を比べる', 'Compare sizes')),
      box('fields',
        el('div',{id:'size-presets',role:'group','aria-label':tr('比較する数量','Alternative size')},
          button('ratio-25',tr('4分の1','Quarter')),
          button('ratio-50',tr('半分','Half')),
          button('ratio-200',tr('2倍','Double'))),
        label(tr('今回の数量に対する割合 (%)','Percentage of the current size'), numeric('ratio', '0.1', '1000', '50')),
        p('size-ratio-example','note'), breakdown));
    const ten = el('details', {id:'ten-plan',hidden:''},
        el('summary', {id:'ten-summary'}),
        el('div', {class:'order-heading'},
          el('label', {id:'ten-count',for:'ten-targets'}),el('b', {id:'ten-total','aria-live':'polite'})),
        el('input', {type:'range', min:0, max:10, step:1, value:5, id:'ten-targets',
          'aria-label':tr('10回のうち利確した回数', 'Target exits in 10 trades')}),
        p('ten-hint','note',tr('同じ数量で10回、利確か損切の価格で決済した仮定です。',
          'Assumes 10 equal-size trades, each closed at the target or stop.')));
    const drawerTitle = (title, hint, ...extra) => el('summary',{},
      el('span', {class:'drawer-label'}, title), el('span',{class:'drawer-hint'},hint),...extra);
    const settings = el('details', { id:'order-settings',class:'tools-group' },
      drawerTitle(tr('ほかの条件で試す','Try other settings'),tr('数量・保有時間・費用','Size, timing, fees')),
      box('fields options',sizes,ten,timing,costs,rules,remembered));
    const outcome = (key, id) => box('exit-amount',
      el('span',{id:id+'-label'}),el('div',{id:key+'1'},el('b',{id}, '—')),
      el('span',{class:'note',id:id+'-price'}));
    const pnl = el('section', {id:'order-pnl', 'aria-live':'polite', hidden:''},
      box('order-heading', step(2,tr('このプランの損益','Your estimated P&L')),
        el('span',{class:'note'}, tr('費用込み','After costs'))),
      box('outcomes',outcome('t','order-target'),outcome('s','order-stop')),
      el('div',{class:'notional-line'},el('span',{id:'current-size'}),el('span',{id:'n1'})),
      p('usd-assumption','note'));
    const metric = (id, title) => box('', el('span',{class:'note'},title),el('div',{},el('b',{id})));
    const replay = el('section', {id:'order-replay'},
      box('order-heading',step(3,tr('過去の相場で比較','Compare past outcomes')),
        button('order-analysis', tr('検証の詳細', 'View backtest'), {class:'minor',disabled:''})),
      p('replay-rule','note'),
      el('div',{id:'replay-stats'},
        metric('replay-rate',tr('勝率', 'Win rate')),
        metric('replay-mean',tr('1回平均', 'Avg. P&L')),
        metric('replay-loss',tr('負けた時の平均', 'Avg. loss'))),
      p('replay-count', 'note'),
      button('hourly-test','',{hidden:''}));
    const previewStep = (n,text) => el('p',{class:'step'},el('span',{'aria-hidden':'true'},n),text);
    form.append(
      box('plan-preview',
        previewStep(2,tr('利確・損切したときの金額を確認','See P&L at your target and stop')),
        previewStep(3,publicComparisons ? tr('過去の相場でAIの候補と比較','Compare your plan with an AI pick')
          : tr('過去の相場でほかの条件と比較','Compare alternatives on past markets'))),
      el('section', { id: 'position-estimate', 'aria-live': 'polite' }),
      el('div', { id: 'order-actions', class: 'fields', hidden: '' },
        pnl,
        replay,
        button('replay-refresh',tr('市場データを再取得','Retry market data'),{hidden:''}),
        button('order-ai', publicComparisons ? tr('AIで勝てた条件を探す', 'Find profitable setups with AI') :
          tr('勝てた条件を探す','Find profitable setups'), {class:'primary', disabled:''}),
        el('p', {id:'order-ai-notice',class:'note',hidden:''},
          tr('OpenAIには前半の試算結果の傾向だけを送ります。',
            'OpenAI sees only early performance trends.')),
        button('save', tr('計画を保存', 'Save plan'), {class:'minor',disabled:''}),
        p('action-status','status')),
      settings,
      el('details', {id:'account-tools',class:'tools-group'},
        drawerTitle(tr('自分の取引を管理する','Manage my trades'),tr('履歴・保有中の取引・今日の損益','History, positions, daily P&L'),
          el('span',{id:'guard-notice'})),
        el('div',{id:'account-options',class:'fields options'},
          el('details', {id:'order-actual',hidden:''},
            el('summary',{id:'actual-heading'},tr('自分の取引履歴と比べる', 'Compare with my past trades')),
            el('div', {id:'order-history-preview'}),
            button('order-history-ai', tr('AIで実績と試算を比較','Compare my results with AI'), {disabled:'',hidden:''}),
            el('p', {id:'order-history-notice',class:'note',hidden:''},
              tr('実績の件数帯と損益の傾向をOpenAIに送信。金額と口座は端末内に残ります。',
                'Shares trade count ranges and P&L trends with OpenAI. Amounts and accounts stay local.')),
            button('order-history', tr('内訳を見る','View matches'), {class:'minor', disabled:''})),
          daily))
    );
    const bar = el(
      'header',
      { class: 'bar' },
      el('span', { class: 'brand' }, el('i', { class: 'mark', 'aria-hidden': 'true' }), 'Perp Atlas',
        el('span', { class:'symbol' }, symbol)),
      box(
        'tools',
        button('dock', tr('右へ移動', 'Move right')),
        button('toggle', tr('畳む', 'Collapse')),
        button('dismiss', '×', { 'aria-label': tr('分析パネルを閉じる', 'Close analysis panel') })
      )
    );
    const body = el(
      'div',
      { class: 'main', id: 'body' },
      el('p', { id: 'unsupported', class: 'unsupported', hidden: '' }),
      form,
      ...(!symbol && !historyOnly ? [button('dashboard', tr('取引レビューの詳細', 'Full trade review'))] : []),
      button('saved-plans', tr('保存した計画', 'Saved plans'), { hidden: '', class:'detail-action' }),
      button('jupiter-result', tr('この計画の送信結果リンクを選ぶ', 'Select the submission result link for this plan'), { hidden: '' }),
      button('gm-result', tr('この計画の送信結果リンクを選ぶ','Select submission link for this plan'), {hidden:''})
    );
    shadow.append(el('section', { class: 'card', 'aria-label': tr('注文前分析', 'Pre-trade analysis') }, box('panel-head', bar), body));
  }

  function createPanel(context, path, forceOpen, marketSymbol, changedMarket, layout, accountSupported = true, publicComparisons = false) {
    const routeUrl = location.href;
    const host = document.createElement('aside');
    host.lang = globalThis.PerpAtlasI18n?.language || 'ja';
    host.setAttribute('aria-label', 'Perp Atlas');
    host.setAttribute('data-perp-atlas-panel', '');
    const shadow = host.attachShadow({ mode: 'closed' });
    const { symbol } = context;
    const editing = !!symbol && globalThis.PerpAtlasHistoryMarket.nativeSymbol(routeUrl) === symbol;
    // Public views follow the selected contract. Native order fields still
    // require their own exact route and ticket evidence.
    const historyPage = !!globalThis.PerpAtlasAutoHistory && globalThis.PerpAtlasHistoryMarket.isTradingPage(routeUrl);
    const historyOnly = historyPage && !editing;
    const displayedMarket = () => globalThis.PerpAtlasHistoryMarket.current(context.venue, routeUrl, marketSymbol ?? null);
    const orderActive = () => active() && editing && displayedMarket() === symbol;
    let viewSymbol = displayedMarket();
    buildPanel(shadow, editing ? symbol : '', historyOnly, publicComparisons);
    // Keep panel edits and keyboard shortcuts out of the venue's bubbling handlers.
    for (const type of ['keydown', 'keyup', 'keypress', 'input', 'change', 'click']) {
      shadow.addEventListener(type, (event) => event.stopPropagation());
    }
    document.documentElement.append(host);
    const byId = (id) => shadow.getElementById(id);
    byId('hold').value = '15';
    byId('exit-mode').value = 'bracket';
    byId('signal-mode').value = 'similar';
    // Programmatic shortcuts to nested tools must reveal their targets.
    const accountObserver = new MutationObserver(records => {
      if (records.some(record => record.target.open)) byId('account-tools').open = true;
    });
    accountObserver.observe(byId('account-options'), {subtree:true, attributeFilter:['open']});
    const dailyEdit = byId('edit-daily');
    const dailyClear = byId('clear-daily');
    const dailyNote = byId('daily-note');
    const dailyZone = byId('daily-zone');
    const dailyRow = byId('d1').parentElement;
    const dailyStatus = byId('daily-status');
    const resultCells = shadow.querySelectorAll('.results tbody td, #n1, #order-target, #order-stop');
    let manualMode = true;
    let manualSide = context.side || 'long';
    const sizeInput = byId('manual-size'), entryInput = byId('entry');
    const priceSource = () => manualMode
      ? (entryInput.value.trim() ? 'manual' : 'market') : byId('source').value;
    const enteredPrice = () => manualMode ? entryInput.value : byId('manual').value;
    const decimalValue = field => {
      const text = field.value.trim().normalize('NFKC');
      if (!/^(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)$/.test(text)) return null;
      const value = Number(text);
      return value > 0 && value <= 1e9 ? value : null;
    };
    // Without a market, setOpen and destroy still run. Optional controllers
    // must be nullish so their lifecycle calls can safely skip them.
    const change = editing ? globalThis.PerpAtlasPositionChange?.create({ symbol, overlay:true }) : null;
    if (change) byId('account-options').prepend(change.root);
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
    let declaration = null, editor = null, automatic = null, dailyTimer;
    const localDate = time => new Intl.DateTimeFormat(locale, { timeZone: dailyZone.value }).format(time);
    function resetDaily(reason) {
      editor = declaration = null;
      dailyClear.hidden = true;
      fixed(dailyEdit, tr('確定損益を入力', 'Enter realized P&L'));
      fixed(dailyNote, reason);
    }
    function resetPastDate() {
      if (declaration && localDate(declaration.enteredAt) !== localDate(Date.now()))
        resetDaily(tr('日付が変わりました。確定損益を入力し直してください。', 'A new day has started. Re-enter your realized P&L.'));
    }
    const priceUnit = (context.venue === 'phoenix' ? 'USDC / ' : 'USD / ') + symbol;
    const hasPublic = Object.hasOwn(names, context.venue);
    let appliedRuleId = null;
    let open = true,
      dead = false,
      market = null,
      expiryTimer,
      estimateTimer,
      lastPublicQuote,
      debounceTimer;
    let fetching = false,
      historyRefreshAt = 0,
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
      unit.value = symbol;
      unit.disabled = true;
      unit.selectedOptions[0].textContent = tr(symbol + ' 数量のみ', symbol + ' quantity only');
    }

    if (editing && context.venue === 'jupiter') {
      fixed(byId('pick-size'), tr('Amount（担保）欄を選択', 'Select Amount (collateral) field'));
      const note = document.createElement('p');
      note.className = 'note';
      note.textContent = tr(
        '担保額を入力すると、取引所の注文ボタンに表示された丸め済みの' + symbol + '建玉数量で試算します。',
        'Enter collateral to estimate P&L using the rounded ' + symbol + ' position size shown on the exchange’s order button.'
      );
      byId('linked-order').after(note);
      note.id = 'jupiter-link-note';
    }

    function showSide(detected, resetManual = false) {
      const side = byId('side');
      side.options[0].hidden = manualMode;
      if (manualMode) {
        side.value = manualSide;
        side.disabled = false;
        fixed(byId('side-source'), tr('売買方向', 'Side'));
        return;
      }
      const known = detected || (!venueSideRequired && context.side);
      if (known) side.value = known;
      else if (venueSideRequired || side.disabled || resetManual) side.value = '';
      side.disabled = Boolean(known) || venueSideRequired;
      if (venueSideRequired) side.options[0].textContent = tr('数量連携で取得', 'Link size first');
      let label = venueSideRequired ? tr('取引所の方向', 'Side on exchange') : tr('売買方向', 'Side');
      if (!venueSideRequired && context.side) label = tr('方向（取引所URL）', 'Side (exchange URL)');
      if (detected) label = tr('取引所の方向', 'Side on exchange');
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
      const unavailable = tr('この欄には次回も照合できる識別情報がないため、次回は選び直してください。', 'This field has no stable identifier. Select it again next time.');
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
    const publicTokens = new Map();
    let cancelPriceRetry;
    function stopPublicReads(lane) {
      if ((!lane || lane === 'order') && (cancelPriceRetry || publicTokens.has('order'))) {
        // Reopening must not wait for the canceled worker or let its
        // late response replace a newer quote.
        cancelPriceRetry?.();
        ++request;
        fetching = false;
        market = null;
        clearTimeout(expiryTimer);
        byId('refresh').disabled = byId('refresh-history').disabled = false;
        fixed(byId('market-info'), tr('価格の更新を中断しました。', 'Price refresh paused.') + previousPublicQuote());
        if (priceSource() === 'market') updateEstimate();
      }
      for (const [kind, token] of publicTokens) {
        if (lane && kind !== lane) continue;
        publicTokens.delete(kind);
        void chrome.runtime.sendMessage({type:'live-public-stop', path, token}).catch(() => {});
      }
    }
    let refreshMatches = false;
    const details = globalThis.PerpAtlasDetails?.mount({
      shadow, name:names[context.venue], active:() => active() && open && displayedMarket() === viewSymbol,
      onClose(view) {
        if (view === 'daily-editor') editor = null;
        if (view === 'dashboard' && byId('panel-review')?.disabled) insights?.auto?.reset();
        if (view === 'dashboard' && refreshMatches && active()) {
          refreshMatches = false;
          updateEstimate();
        }
      },
    });
    globalThis.PerpAtlasPanelLayout.mount({ shadow, tr, layout, setWide: details?.setWide });
    function send(type, more = {}) {
      const toDetail = ['open-analysis', 'live-analysis', 'live-daily-editor', 'live-click-review'].includes(type);
      if (toDetail) cancelCandle();
      if (globalThis.PerpAtlasHistoryMarket.usesSelection(type, more) && (viewSymbol || more.section !== 'connections')) {
        if (!active() || !viewSymbol || viewSymbol !== displayedMarket()) return Promise.resolve({ok:false});
        if (viewSymbol !== symbol || !editing) more = { ...more, screenSymbol:viewSymbol };
      } else if (type === 'open-analysis' && historyPage && ['journal','plans'].includes(more.section)) {
        more = { ...more, historySymbol:globalThis.PerpAtlasHistoryMarket.current(context.venue, routeUrl) };
      }
      if (toDetail && details) {
        if (orderActive() && ((type === 'live-analysis' && more.section === 'matches') ||
            (type === 'open-analysis' && more.section === 'journal'))) refreshMatches = true;
        return details.request({ type, path, ...more });
      }
      const lane = type === 'live-market' ? 'order' :
        ['live-click-market','live-candle','live-candle-replay','live-click-exits'].includes(type) ? 'inspection' : null;
      if (!lane) return chrome.runtime.sendMessage({ type, path, ...more });
      stopPublicReads(lane);
      const token = crypto.randomUUID();
      publicTokens.set(lane, token);
      return chrome.runtime.sendMessage({type, path, ...more, publicToken:token}).finally(() => {
        if (publicTokens.get(lane) === token) publicTokens.delete(lane);
      });
    }
    function clearOutputs(text) {
      clearTimeout(estimateTimer);
      estimate = null;
      for (const id of ['order-history','order-ai','order-history-ai','order-analysis','store-rule']) byId(id).disabled = true;
      byId('save').disabled = watchButton.disabled = true;
      byId('daily-projection').hidden = dailyRow.hidden = dailyStatus.hidden = true;
      fixed(dailyStatus, '');
      for (const node of resultCells) {
        fixed(node, '—');
        node.className = '';
      }
      byId('position-estimate')?.replaceChildren();
      byId('order-assessment')?.replaceChildren();
      byId('order-actions').hidden = byId('order-pnl').hidden = byId('order-breakdown').hidden = true;
      byId('order-actual').hidden = true;
      byId('order-history-preview').replaceChildren();
      byId('ten-plan').hidden = true;
      for (const id of ['ten-count','ten-total','ten-summary','replay-mean','replay-rate','replay-rule',
        'replay-count','replay-loss','action-status']) fixed(byId(id), '');
      for (const id of ['current-size', 'plan-size', 'comparison-size', 'order-target-price', 'order-stop-price', 'usd-assumption', 'history-status']) fixed(byId(id), '');
      fixed(byId('basis'), '');
      fixed(byId('size-ratio-example'), tr('50%なら半分、200%なら2倍です。','50% halves the size, 200% doubles it.'));
      byId('signal-status').hidden = true;
      fixed(byId('signal-status'), '');
      fixed(byId('status'), text);
    }
    const makeBinder = (callback) =>
      globalThis.PerpAtlasBinding?.create({
        onChange: callback,
        changedMarket,
        ignoreTarget: (target) => target === host || host.contains(target),
      });
    const closingSize = state => state.status === 'closing' && state.positionOrder?.ticket?.operation === 'reduceOnly' &&
      state.positionOrder.size?.raw != null;
    const linkedSize = state => state.status === 'bound' || closingSize(state);
    const sizeValue = state => closingSize(state) ? Number(state.positionOrder.size.raw) : state.value;
    const priceValue = state => state.status === 'closing' && state.rawValue != null ? Number(state.rawValue) : state.value;
    let accountTracking;
    const whenBound = (state, type) => {
      if (dead) return;
      if (type === 'size') {
        const previous = size;
        size = state;
        accountTracking?.orderChanged?.();
        if (linkedSize(state) && byId('unit').value) byId('unit').value = state.unit;
        const detected =
          linkedSize(state) && (state.side === 'long' || state.side === 'short') ? state.side : null;
        showSide(detected, state.status === 'lost' || (previous.status === 'bound' && state.status === 'picking'));
        const value =
          linkedSize(state) && Number.isFinite(sizeValue(state))
            ? displayNumber(sizeValue(state)) + ' ' + state.unit
            : null;
        fixed(byId('size'), value || sizeLabels[state.status] || sizeLabels.idle);
        byId('size-line').hidden = state.status === 'idle';
        byId('pick-size').parentElement.toggleAttribute('data-linked', linkedSize(state));
        fixed(byId('bound-label'), linkedSize(state) ? tr('読取中', 'Linked size') : names[context.venue]);
        fixed(byId('pick-size'), state.status === 'picking' ? tr('選択を取り消す', 'Cancel selection')
          : linkedSize(state) ? tr('選び直す', 'Reselect')
          : context.venue === 'jupiter' ? tr('Amount（担保）欄を選択', 'Select Amount (collateral) field')
          : tr('注文数量欄を選択', 'Select order size field'));
      } else {
        price = state;
        fixed(byId('pick-price'), state.status === 'picking' ? tr('選択を取り消す', 'Cancel selection')
          : state.status === 'bound' ? tr('指値欄を選び直す', 'Reselect limit price field') : tr('指値欄を選択', 'Select limit price field'));
        fixed(
          byId('field-info'),
          state.status === 'bound' && Number.isFinite(state.value)
            ? priceFormat.format(state.value) + ' ' + priceUnit + tr(' · 指値欄と連携中', ' · Limit price field linked')
            : state.message || tr('取引所の指値欄を選択してください。', 'Select the limit price field on the exchange.')
        );
      }
      memoryControls(type);
      updateEstimate();
    };
    const sizeBinder = editing ? makeBinder((s) => whenBound(s, 'size')) : null;
    const priceBinder = editing ? makeBinder((s) => whenBound(s, 'price')) : null;
    const guardContainer = document.createElement('div');
    byId('account-options').append(guardContainer);
    const bulkDaily = document.createElement('p');
    bulkDaily.id = context.venue + '-daily-status';
    bulkDaily.className = 'status';
    bulkDaily.setAttribute('role', 'status');
    bulkDaily.hidden = true;
    let dailySignature, dailyAccount;
    function displayBulkDaily(reading) {
      if (!active()) return;
      const signature = JSON.stringify(reading);
      if (signature === dailySignature) return;
      dailySignature = signature;
      clearTimeout(dailyTimer);
      const previous = automatic;
      const scopeKey = reading && JSON.stringify([reading.account, reading.pdaIndex ?? 0, reading.subaccount ?? 0, reading.timeZone]);
      const accountChanged = dailyAccount !== scopeKey;
      dailyAccount = scopeKey;
      automatic = reading?.status === 'verified' ? reading : null;
      bulkDaily.hidden = !reading;
      bulkDaily.replaceChildren();
      if (reading) {
        const { account, timeZone } = reading;
        const scope = account.slice(0, 5) + '…' + account.slice(-5) + (context.venue === 'phoenix' ? ' · PDA ' + reading.pdaIndex + ' / ' + reading.subaccount : '') + ' · ' + timeZone;
        if (automatic) {
          const format = new Intl.DateTimeFormat(locale, { timeZone, month:'numeric', day:'numeric',
            hour:'2-digit', minute:'2-digit', second:'2-digit' });
          bulkDaily.append(names[context.venue] + tr(' 当日確定損益 ', ' realized P&L today '), privateAmount(Number(reading.net)),
            ' · ' + scope + tr(' · 取得 ', ' · As of ') + format.format(reading.asOf) +
            tr(' · リセット ', ' · Reset ') + format.format(reading.end) + (reading.source ? ' · ' + reading.source : ''));
          dailyTimer = setTimeout(() => displayBulkDaily({ status:'unknown', account, timeZone, pdaIndex:reading.pdaIndex, subaccount:reading.subaccount,
            reason:tr('当日損益を再確認しています。', 'Rechecking today’s P&L.') }),
            Math.max(1, reading.validUntil - Date.now()));
        } else {
          fixed(bulkDaily, names[context.venue] + tr(' 当日確定損益 · 保留 ', ' daily P&L unavailable · ') + scope + ' · ' + reading.reason);
        }
      }
      if (!previous && !automatic && !(accountChanged && (declaration || editor))) return;
      // Never silently fall back to a declaration from before an account
      // lookup, or allow a late editor response to replace a verified amount.
      resetDaily(automatic
        ? tr(names[context.venue] + 'の当日確定損益を自動反映中です。', 'Using verified daily P&L from ' + names[context.venue] + '.')
        : accountChanged && (declaration || editor)
          ? tr('照会する口座が変わりました。確定損益を入力し直してください。', 'The account changed. Re-enter your realized P&L.')
          : tr('当日の確定損益を入力できます。', 'Enter today’s realized P&L.'));
      dailyEdit.parentElement.hidden = Boolean(automatic);
      byId('daily-help').hidden = Boolean(automatic);
      updateEstimate();
    }
    if (editing && !accountSupported) guardContainer.append(el('p', {class:'note'}, tr(
      'この市場はプールまたはトークンを照合できないため、口座連携・注文の休止・送信結果の照合を利用できません。',
      'Account linking, order pauses and submission checks require a verified pool or token for this market.')));
    accountTracking = accountSupported && change ? globalThis.PerpAtlasAccountSnapshot?.mount({
      change, venue: context.venue, symbol, active:orderActive, panelOpen: () => open, send, onChange:updateEstimate, getOrder: () => sizeBinder?.orderSnapshot(),
    }) : null;
    let stopWatch;
    const watchButton=el('button',{id:'save-watch',type:'button',disabled:''},
      tr('計画を保存して次の送信結果を照合','Save plan and check next submission'));
    const stopButton=el('button',{id:'stop-watch',type:'button',hidden:''},tr('照合を中止','Stop checking'));
    const watchStatus=el('p',{class:'note',role:'status',id:'watch-status'});
    const usdField=el('input',{type:'text',inputmode:'decimal',autocomplete:'off',maxlength:'20'});
    if (editing && accountSupported && context.venue!=='bulk' && globalThis.PerpAtlasSubmission) {
      const rpc=['jupiter','gmtrade'].includes(context.venue);
      const config=el('details',{id:'watch-options'},el('summary',{},tr('送信結果の自動照合','Automatic submission check')),
        el('p',{class:'note'},tr('注文口座をこのタブで取得し、数量と指値を連携してください。次の通常注文を操作した後、新しい通知に表示された公開IDだけを確認します。',
          'Track the account in this tab and link the size and any limit. Only the next standard order and its new public result notice are checked.')),
        el('p',{class:'note'},rpc ? tr('取引IDをSolana RPCへ送信します。発注や署名はしません。',
          'Sends the transaction ID to Solana RPC. Does not place or sign orders.') :
          tr('公開アドレスで取引所の履歴を照会します。発注や署名はしません。',
            'Checks exchange history using the public address. Does not place or sign orders.')));
      if (context.venue==='jupiter') {
        config.append(el('label',{},tr('発注元本（USD、担保額を除く）','Order notional in USD, excluding collateral'),usdField));
        usdField.oninput=updateEstimate;
      }
      config.append(watchButton);
      byId('account-options').append(config);
      byId('saved-plans').before(watchStatus,stopButton);
      stopButton.onclick=e=>{if(e.isTrusted) stopWatch?.();};
    }
    let submissionSelection, submissionOperation = 0;
    function offerSubmissionResult(id, operation) {
      const gm = context.venue === 'gmtrade';
      const pick = byId(gm ? 'gm-result' : 'jupiter-result');
      const venueName = gm ? 'GMTrade' : 'Jupiter';
      if (operation !== submissionOperation || !orderActive()) return;
      pick.hidden = false;
      pick.onclick = event => {
        if (!event.isTrusted || !orderActive() || operation !== submissionOperation) return;
        submissionSelection?.abort();
        const controller = new AbortController();
        submissionSelection = controller;
        fixed(byId('status'), tr('計画 '+id+' の送信後に '+venueName+' が表示した本番取引リンクを選んでください。',
          'Select the mainnet transaction link '+venueName+' showed after submitting plan '+id+'.'));
        document.addEventListener('click', async click => {
          if (!click.isTrusted || !orderActive() || operation !== submissionOperation) return;
          const link = click.target?.closest?.('a[href]');
          if (!link || !/^https:\/\/(?:solscan\.io|explorer\.solana\.com)\/tx\/[1-9A-HJ-NP-Za-km-z]{64,88}$/.test(link.href)) return;
          click.preventDefault();
          click.stopImmediatePropagation();
          controller.abort();
          pick.hidden = true;
          const reply = await send(gm ? 'live-gmtrade-submission' : 'live-jupiter-submission', {id, submit:link.href}).catch(() => null);
          if (orderActive() && operation === submissionOperation) fixed(byId('status'), reply?.ok
            ? tr('送信結果を記録しました。保存した計画で確定状況を確認できます。','Submission recorded. See Saved plans for its status.')
            : tr('保存した計画で対象の送信リンクとRPCの読み取り許可を確認してください。','Check the submission link and RPC read permission in Saved plans.'));
        },{capture:true,signal:controller.signal});
        setTimeout(()=>controller.abort(),60000);
      };
    }
    const guard = editing && accountSupported ? globalThis.PerpAtlasGuard?.mount({
      symbol,
      container:guardContainer, venue:context.venue, active:orderActive, nativeActionsObserved:observingNativeActions,
      onDaily:displayBulkDaily,
      onPause(details) {
        insights?.order();
        byId('account-tools').open = true;
        details.scrollIntoView({ block: 'nearest' });
      },
      getOrder:() => sizeBinder?.orderSnapshot?.() ?? blank,
      getEstimateSide:() => manualMode ? null : byId('side').value,
      async onEntry(action, receiptChannel, activation) {
        if (!orderActive()) return false;
        const own = generation, operation = ++submissionOperation;
        if (context.venue === 'jupiter' || context.venue === 'gmtrade') {
          submissionSelection?.abort();
          byId(context.venue === 'gmtrade' ? 'gm-result' : 'jupiter-result').hidden = true;
        }
        sizeBinder?.refresh();
        if (priceSource() === 'field') {
          // The linked limit is evidence about the order even when the
          // estimate is stale or was calculated for the other side.
          if (context.venue === 'bulk' && action.orderType === 'limit') {
            const field = priceBinder?.orderSnapshot();
            if (field?.rawValue && globalThis.PerpAtlasBulkGuard?.ticket(field.input))
              action.limitPrice = field.rawValue;
          } else priceBinder?.refresh();
        }
        if (!orderActive()) return false;
        const matches = !manualMode && estimate && orderIdentity() === estimate.orderIdentity &&
          own === generation && estimate.inputRevision === generation &&
          !['unknown','reduce','close'].includes(action.purpose) && size.status === 'bound' &&
          size.unit === action.unit && size.value === action.value && byId('side').value === action.side &&
          (priceSource() !== 'market' || market?.validUntil > action.clickedAt);
        const payload = {action:{...action, inputRevision:generation, estimateId:matches ? estimate.id : null, signalMode:byId('signal-mode').value,
          ...(appliedRuleId ? {ruleId:appliedRuleId, ruleInputs:ruleInputs()} : {})}};
        // Arm only for a verified, permitted BULK entry, before returning the
        // native click to the exchange. Neither save waits on the other side.
        let receipt;
        if (context.venue === 'bulk' && ['open','increase'].includes(action.purpose) && /^[a-f0-9-]{36}$/.test(receiptChannel)) {
          const name = 'perp-atlas-bulk-wallet-' + receiptChannel;
          receipt = new Promise(resolve => {
            const done = event => {
              clearTimeout(timer);
              window.removeEventListener(name + '-receipt', done);
              try {
                resolve(typeof event?.detail === 'string' && event.detail.length <= 400
                  ? JSON.parse(event.detail) : null);
              } catch { resolve(null); }
            };
            const timer = setTimeout(done, 15000);
            window.addEventListener(name + '-receipt', done, { once: true });
            window.dispatchEvent(new Event(name + '-watch'));
          });
        }
        if (matches) void send('live-entry-prepare', {action:{
          account:action.account, clickedAt:action.clickedAt, eventId:action.eventId, estimateId:estimate.id,
          purpose:action.purpose, orderType:action.orderType,
        }}).catch(() => {});
        if (!await activation) return {openedConfirmation:true};
        if (!orderActive() || operation !== submissionOperation) return false;
        let result;
        try { result = await send('live-entry-save', payload); }
        catch {
          if (!orderActive() || operation !== submissionOperation) return false;
          result = await send('live-entry-save', payload);
        }
        if (result?.ok && orderActive()) {
          if (['jupiter', 'gmtrade'].includes(context.venue) && result.id) offerSubmissionResult(result.id, operation);
          byId('saved-plans').hidden = false;
          if (receipt) void receipt.then(response => {
            if (response && active()) return send('live-bulk-receipt', { id: result.id, response });
          }).catch(() => { /* The saved click can still be linked manually. */ });
        }
        return result?.ok ? result : false;
      },
    }) : null;
    const guardTitle = guardContainer.querySelector('details > summary');
    const initialGuardTitle = guardTitle?.textContent;
    const guardObserver = new MutationObserver(() => {
      fixed(byId('guard-notice'), guardTitle.textContent === initialGuardTitle ? '' : guardTitle.textContent);
    });
    if (guardTitle) guardObserver.observe(guardTitle, {childList:true, characterData:true, subtree:true});
    if (guard?.show) {
      guardContainer.prepend(bulkDaily);
      const setup = document.createElement('button');
      setup.id = context.venue + '-daily-settings';
      setup.type = 'button';
      setup.textContent = names[context.venue] + tr(' 自動取得・日次損失上限の設定', ' tracking and daily limit settings');
      setup.onclick = event => { if (event.isTrusted && active()) guard.show(); };
      byId('daily').querySelector('summary').after(setup);
    }
    const validNumber = (id, min, max) => {
      const n = byId(id).valueAsNumber;
      return Number.isFinite(n) && n >= min && n <= max ? n : null;
    };

    // The panel uses percentages. Stored rules and the worker use basis points.
    // Shift the decimal point without introducing a rounding error in a saved rule.
    function shiftRate(value, places) {
      const [digits, exponent = 0] = String(value).split('e');
      return Number(digits + 'e' + (Number(exponent) + places));
    }
    const readBps = id => {
      const pct = validNumber(id, 0, 1);
      return pct == null ? null : shiftRate(pct, 2);
    };

    function showCostRate() {
      const fee = validNumber('fee', 0, 1), slip = validNumber('slip', 0, 1);
      fixed(byId('fee-summary'), fee == null || slip == null || validNumber('carry', 0, 1) == null
        ? tr('各費用は0〜1%で入力してください。', 'Enter each cost between 0% and 1%.')
        : tr('手数料と価格のずれを合わせて片道 ', 'Combined one-way fee and slippage ') +
          priceFormat.format(fee + slip) + '%');
    }
    showCostRate();

    function showSignalControls() {
      const similar = byId('signal-mode').value === 'similar';
      byId('threshold-label').hidden = byId('threshold').disabled = byId('signal-mode').value !== 'threshold';
      byId('signal-help').hidden = !similar;
      byId('refresh-history').hidden = priceSource() === 'market';
    }

    function ruleInputs() {
      const signalMode = byId('signal-mode').value;
      return {
        targetPct: validNumber('target', 0.000001, 99.99),
        stopPct: validNumber('stop', 0.000001, 99.99),
        compareRatio: validNumber('ratio', 0.1, 1000) / 100,
        feeBps: readBps('fee'),
        slippageBps: readBps('slip'),
        holdMinutes: Number(byId('hold').value),
        carryBpsPerHour: readBps('carry'),
        signalMode,
        thresholdPct: signalMode === 'threshold' ? validNumber('threshold', 0, 100) : 0.5,
        exitMode: byId('exit-mode').value,
      };
    }

    function syncPositionChange() {
      if (!change) return;
      const source = priceSource();
      const reference = source === 'market'
        ? (market?.validUntil > Date.now() ? market.price : null)
        : source === 'field' ? (price.rawValue ?? price.value ?? null) : enteredPrice();
      change.sync({
        reference, orderSide: byId('side').value, limitEntry:source === 'field',
        referenceQuote: source !== 'manual' && ['phoenix', 'pacifica'].includes(context.venue) ? 'USDC' : 'USD',
        order: linkedSize(size) && size.unit === symbol ? size.rawValue ?? size.displayedSize : null,
        roundedSize: context.venue === 'jupiter',
        fee: String(readBps('fee') ?? ''), slip: String(readBps('slip') ?? ''),
      });
    }
    function orderDraft() {
      const observation = accountTracking?.observation() ?? null;
      const input = size.positionOrder ?? {size:{kind:'unknown'},ticket:{operation:'unknown'}};
      const market = context.venue === 'bulk' ? observation && accountTracking.bulkMarketOrder() : size.mode === 'Market';
      const orderType = market ? 'market' : size.mode === 'Limit' ? 'limit' : null;
      return {observation,...input,ticket:{...input.ticket,orderType}, fieldSide:size.side,ratioPct:byId('ratio').value};
    }
    function orderIdentity() {
      const source = priceSource();
      const quantity = manualMode ? [byId('manual-unit').value, sizeInput.value] : [orderDraft(), size.fingerprint];
      return JSON.stringify([manualMode, quantity, source,
        source === 'field' ? price.fingerprint : source === 'manual' ? enteredPrice() : market?.fetchedAt,
        byId('side').value,ruleInputs()]);
    }
    function showAssessment({ assessment, assessmentNote, assessmentExclusions }) {
      const section = byId('order-assessment');
      section.replaceChildren();
      if (!assessmentNote && !assessment?.sizes?.length) return;
      if (assessment?.status !== 'eligible') {
        section.append(el('p', {class:'note'}, tr('期待損益は推定保留。', 'Expected P&L withheld. ') + (assessmentNote ?? '')));
      } else {
        const values = assessment.sizes.map(size => amount(Number(size.mean)));
        section.append(el('strong', {}, tr('独立評価の期待損益 ', 'Expected P&L from independent evaluation ') +
          values.join(' / ')));
      }
      if (!assessment?.sizes?.length) return;
      const {rule, sizes} = assessment;
      const details = el('details', {}, el('summary', {}, assessment.reasons?.includes('registration') ?
        tr('参考成績の期間と分母', 'Historical reference periods and counts') : tr('独立評価の期間と分母', 'Evaluation periods and counts')));
      const date = at => new Date(at).toISOString();
      const privateText = value => el('span',{class:'private-amount',role:'img','aria-label':value});
      details.append(el('p', {}, privateText(rule.id), ' · ', privateText(assessment.dataset), ' · ' +
        date(rule.evaluationFrom) + ' – ' + date(rule.evaluationTo)),
        el('p', {}, tr('共通件数 ', 'Matched setups ') + assessment.count + ' / ' + assessment.universe));
      const table = el('table', {class:'assessment-table'}, el('thead', {}, el('tr', {},
        el('th',{},tr('費用反映後', 'After costs')),el('th',{},tr('今回','Current')),el('th',{},tr('比較','Comparison')))));
      const body = el('tbody');
      for (const [label, key, denominator] of [
        [tr('勝ち平均','Average win'),'winMean','wins'],[tr('負け平均','Average loss'),'lossMean','losses'],
        [tr('全件平均','Overall mean'),'mean','count'],[tr('下位10%平均','Bottom 10% mean'),'bottomMean','bottomCount'],
        [tr('期間差','Period gap'),'gapUsd',null],
      ]) {
        body.append(el('tr',{},el('th',{scope:'row'},label),...sizes.map(size =>
          el('td',{},(size[key] == null ? '—' : amount(Number(size[key]))) +
            (denominator ? ' (' + size[denominator] + ')' : '')))));
      }
      table.append(body);
      details.append(table);
      if (assessmentNote && assessment.status === 'eligible') details.append(el('p', {}, assessmentNote));
      for (const period of assessment.periods) {
        details.append(el('p', {}, date(period.from) + ' – ' + date(period.to) + ' · ' + period.count + ' / ' + period.universe +
          ' · ' + period.sizes.map(s => s.mean == null ? '—' : amount(Number(s.mean))).join(' / ')));
      }
      if (assessmentExclusions) details.append(el('p',{},assessmentExclusions));
      section.append(details);
    }
    const changedAssessment = (changes, area) => {
      if (area === 'local' && Object.hasOwn(changes, 'holdoutAssessmentRevision')) updateEstimate();
    };
    chrome.storage?.onChanged?.addListener(changedAssessment);
    const signedAmount = value => (value > 0 ? '+' : '') + amount(value);
    function showNet(id, value) {
      fixed(byId(id), signedAmount(value));
      byId(id).className = value > 0 ? 'up' : value < 0 ? 'down' : '';
    }

    // A what-if exercise at fixed exits. Never use the historical win rate
    // here: historical exits can be timed, delayed, or filled at other prices.
    const targets = byId('ten-targets');
    function showTenTrades() {
      const totals = estimate?.tenTrades;
      const visible = totals?.length === 11 && totals.every(Number.isFinite);
      byId('ten-plan').hidden = !visible;
      if (!visible) return;
      const minimum = totals.findIndex(total => total > 0);
      fixed(byId('ten-summary'), minimum < 0
        ? tr('10回とも利確しても利益は出ません', 'Even 10 target exits yield no net profit')
        : tr('10回中' + minimum + '回以上の利確でプラス', 'Net profit with ' + minimum + ' or more target exits in 10'));
      const n = targets.valueAsNumber;
      const count = tr('利確 ' + n + '回 / 損切 ' + (10 - n) + '回', n + ' at target / ' + (10 - n) + ' at stop');
      fixed(byId('ten-count'), count);
      targets.setAttribute('aria-valuetext', count);
      showNet('ten-total', totals[n]);
    }
    targets.oninput = showTenTrades;

    function historyAI({similar:s, terms, evaluated}) {
      return terms?.signalMode === 'similar' && evaluated >= 10 && s?.count >= 10 &&
        s.eligible === s.available && s.matched === s.count;
    }
    function canSearchStrategies({results}) {
      // A different delay, hold or exit can make other signals evaluable.
      return results?.signals >= 10;
    }
    function showReplay(result, draft) {
      const {current, evaluated:n, results, similar:s} = result;
      const hasCases = n > 0 && Number.isInteger(current.wins) && Number.isInteger(current.losses);
      const side = draft.side === 'long' ? tr('ロング','Long') : tr('ショート','Short');
      const minutes = draft.holdMinutes;
      const exit = draft.exitMode === 'bracket'
        ? tr('最長' + minutes + '分', minutes + ' min max')
        : tr(minutes + '分後に決済（利確・損切なし）', minutes + ' min exit, no target or stop');
      const hourly = draft.signalMode === 'hourly';
      const noReference = draft.signalMode === 'similar' && !result.reference;
      const rule = hourly ? tr('直近72時間の毎時00分', 'Hourly for 72h')
        : draft.signalMode === 'similar' ? tr('今と似た相場', 'Similar markets')
        : tr('現物15分変動 ', '15m move ') + draft.thresholdPct + '%';
      const hourlyButton = byId('hourly-test');
      hourlyButton.hidden = !results || (!hourly && (n >= 10 || draft.signalMode !== 'similar'));
      hourlyButton.setAttribute('aria-pressed', String(hourly));
      fixed(hourlyButton, hourly ? tr('似た相場に戻す', 'Go back to similar markets')
        : tr('毎時00分に入った場合を試す', 'Try entering on the hour'));
      byId('replay-stats').hidden = !hasCases;
      if (hasCases) {
        fixed(byId('replay-rule'), [rule, side, exit,
          result.priceBasis === 'oracle' ? tr('オラクル価格で試算', 'Oracle prices') : ''].filter(Boolean).join(' · '));
        fixed(byId('replay-rate'), (100 * current.wins / n).toFixed(1) + '%');
        showNet('replay-mean', current.mean);
        showNet('replay-loss', current.lossMean);
        const flat = n - current.wins - current.losses;
        const cases = hourly ? n + '/' + results.slots : n;
        fixed(byId('replay-count'), tr((hourly ? cases + '件を検証 · ' : cases + '件中 ') + current.wins + '勝 ' + current.losses + '敗' +
          (flat ? ' ' + flat + '分' : '') + ' · 当時の価格で試算',
          cases + ' cases · ' + current.wins + ' wins, ' + current.losses + ' losses' +
          (flat ? ', ' + flat + ' flat' : '') + ' · Fixed notional'));
      } else {
        const reason = !results
          ? tr('市場データが足りず、過去の勝率は計算できません。', 'Market data is missing for the historical win rate.')
          : noReference ? tr('直近の値動きや出来高が不足し、似た相場を探せません。', 'Recent price or volume data is missing for matching setups.')
          : !results.signals ? tr('指定した条件に合う局面がありません。', 'No historical setups match the entry rule.')
          : tr('今回の条件で損益を確認できた局面がありません。', 'No setups with verifiable P&L under these conditions.');
        fixed(byId('replay-rule'), reason);
        if (noReference && results)
          fixed(byId('replay-count'), tr('直近72時間の相場なら、時間を決めて試せます。', 'Try fixed entries over the last 72 hours.'));
      }
      byId('replay-refresh').hidden = hasCases || !hasPublic || (results && !noReference && !hourly);
      byId('replay-refresh').disabled = fetching;
      fixed(byId('replay-refresh'), fetching ? tr('取得中…', 'Loading…') : tr('市場データを再取得','Retry market data'));
      byId('order-actual').hidden = !s && (!results ||
        (noReference && result.similarEvidenceState === 'empty'));
      const action = globalThis.PerpAtlasOrderHistory?.render(byId('order-history-preview'), result, symbol, side);
      fixed(byId('order-history'), action?.label || tr('内訳を見る','View matches'));
      byId('order-history').dataset.action = action?.kind || 'matches';
      const ai = byId('order-ai');
      ai.hidden = !canSearchStrategies(result);
      byId('order-ai-notice').hidden = !publicComparisons || ai.hidden;
      if (publicComparisons) ai.setAttribute('aria-describedby', 'order-ai-notice');
      const history = byId('order-history-ai');
      history.hidden = !historyAI(result);
      byId('order-history-notice').hidden = history.hidden || !publicComparisons;
      if (publicComparisons) history.setAttribute('aria-describedby','order-history-notice');
      if (hasCases && n < 10)
        byId('replay-count').append(tr('（10件未満のため参考値）',' (fewer than 10 cases)'));
    }

    function showOrderOutcomes(estimate, draft) {
      const position = estimate.positionComparison;
      const purpose = position?.current?.purpose;
      const reducing = closingSize(size) || ['reduce', 'close', 'reverse'].includes(purpose);
      // Opening scenarios cannot describe the result of closing a position.
      if (position && position.current?.reason !== 'snapshot')
        globalThis.PerpAtlasPositionEstimateUI?.render(byId('position-estimate'), position, { privateValues: true });
      byId('order-actions').hidden = false;
      byId('order-breakdown').hidden = byId('order-replay').hidden = reducing;
      if (reducing) {
        for (const id of ['order-actual','order-ai','order-ai-notice','replay-refresh']) byId(id).hidden = true;
        return;
      }
      byId('order-pnl').hidden = false;
      showTenTrades();
      showReplay(estimate, draft);
      const sizeText = value => displayNumber(value) + ' ' + draft.unit;
      fixed(byId('current-size'), draft.unit === 'USD' ? '' : sizeText(draft.value));
      fixed(byId('plan-size'), sizeText(draft.value));
      fixed(byId('order-target-price'), tr('決済価格 ', 'Exit ') + displayNumber(estimate.takeProfitPrice));
      fixed(byId('order-stop-price'), tr('決済価格 ', 'Exit ') + displayNumber(estimate.stopLossPrice));
      fixed(byId('usd-assumption'), estimate.usdAssumption || '');
      showNet('plan-profit',estimate.current.takeProfit);
      showNet('plan-loss',estimate.current.stopLoss);
      const compared = sizeText(draft.value * draft.compareRatio);
      fixed(byId('comparison-size'), compared);
      fixed(byId('size-ratio-example'), tr(
        '今回の' + sizeText(draft.value) + 'と、その' + byId('ratio').value + '%（' + compared + '）を比較',
        'Compare ' + sizeText(draft.value) + ' with ' + byId('ratio').value + '% of that size (' + compared + ')'));
      fixed(byId('comparison-title'), draft.compareRatio === 0.5
        ? tr('半分', 'Half') : tr('比較 ', 'Compare ') + byId('ratio').value + '%');
      for (const [id, label, pct, value] of [
        ['order-target', tr('利確時', 'At target'), draft.targetPct, estimate.current.takeProfit],
        ['order-stop', tr('損切時', 'At stop'), draft.stopPct, estimate.current.stopLoss],
      ]) {
        fixed(byId(id + '-label'), label + ' · ' + priceFormat.format(pct) + '%');
        showNet(id, value);
      }
    }
    function displayManualQuote() {
      const useMarket = priceSource() === 'market';
      const available = market && market.validUntil > Date.now();
      const refresh = byId('use-market');
      refresh.disabled = useMarket && fetching;
      fixed(refresh, !useMarket ? tr('市場価格に戻す', 'Use market price')
        : available ? tr('価格を更新', 'Refresh price') : tr('再取得', 'Retry'));
      const currency = useMarket && available && ['phoenix', 'pacifica'].includes(context.venue) ? 'USDC' : 'USD';
      const source = market?.priceKind === 'candle-close' ? tr('5分足終値', '5m close')
        : market?.priceKind === 'oracle-mid' ? tr('オラクル', 'Oracle') : tr('現在値', 'Market');
      fixed(byId('entry-label'), tr('エントリー価格', 'Entry price') + ' (' + currency + ')' +
        (useMarket && available ? ' · ' + source + tr('を使用', '') : ''));
      entryInput.title = useMarket && available ? byId('market-info').textContent : '';
      entryInput.placeholder = available ? displayNumber(market.price)
        : fetching ? tr('取得中…', 'Loading…') : tr('価格を入力', 'Enter price');
    }
    function updateEstimate() {
      const own = ++generation;
      clearTimeout(debounceTimer);
      if (!active() || !editing) return;
      resetPastDate();
      const matchesMarket = displayedMarket() === symbol;
      if (change) change.root.hidden = !matchesMarket;
      guardContainer.hidden = !matchesMarket;
      if (matchesMarket) syncPositionChange();
      else change?.sync();
      clearOutputs('');
      fixed(byId('save'), tr('計画を保存', 'Save plan'));
      if (manualMode) displayManualQuote();
      else {
        const hint = size.mode === 'Limit' ? tr('指値は未反映 · ', 'Limit not used · ') : '';
        fixed(byId('linked-quote'), market?.validUntil > Date.now()
          ? hint + displayNumber(market.price) + ' ' + priceUnit + (market.priceKind === 'candle-close'
            ? tr(' · 5分足終値', ' · 5m close') : market.priceKind === 'oracle-mid' ? tr(' · オラクル',' · Oracle') : '')
          : fetching ? tr('取得中…','Loading…') : tr('市場価格を取得できません', 'Market price unavailable'));
      }
      for (const pct of [25,50,200])
        byId('ratio-' + pct).setAttribute('aria-pressed',String(byId('ratio').valueAsNumber === pct));
      fixed(byId('compare-label'), tr('比較 ', 'Compare ') + (byId('ratio').value || '—') + '%');
      if (!open) return;
      const status = (text) => fixed(byId('status'), text);
      const statusNode = byId('status');
      const linking = !manualMode && (!linkedSize(size) || !sizeValue(size) || !byId('side').value);
      if (linking && statusNode.previousElementSibling !== byId('linked-order')) byId('linked-order').after(statusNode);
      else if (!linking && statusNode.nextElementSibling !== byId('position-estimate')) byId('position-estimate').before(statusNode);
      if (!matchesMarket) return status(tr(
        '画面の市場と注文URLの' + symbol + 'が一致するまで試算を保留します。',
        'Estimates paused until the displayed market matches ' + symbol + ' in the order URL.'));
      if (!manualMode && size.status === 'idle') return status(context.venue === 'jupiter'
        ? tr('上のボタンを押して、JupiterのAmount欄をクリック。', 'Press the button above, then click Amount on Jupiter.')
        : tr('上のボタンを押して、' + names[context.venue] + 'の数量欄をクリック。',
          'Press the button above, then click the size field on ' + names[context.venue] + '.'));
      if (closingSize(size) && !accountTracking?.observation())
        return status(tr('決済専用注文の対象建玉を確認するため、口座の自動取得を有効にしてください。','Track the order account to verify the target of this reduce-only order.'));
      if (!manualMode && (!linkedSize(size) || !Number.isFinite(sizeValue(size)) || sizeValue(size) <= 0))
        return status(size.message || tr('取引所の数量欄を選び、注文数量を入力してください。', 'Select the size field on the exchange and enter the order size.'));
      if (!byId('side').value)
        return status(venueSideRequired
          ? tr(names[context.venue] + 'の' + symbol + '注文欄で売買方向を確認してください。',
            'Check the side on the ' + names[context.venue] + ' ' + symbol + ' order form.')
          : tr('このパネルでロングかショートを選んでください。', 'Select Long or Short in this panel.'));
      const source = priceSource();
      const draft = {side:byId('side').value, inputRevision:own, ...ruleInputs()};
      const invalid = (field, message) => {
        field.setAttribute('aria-invalid', 'true');
        status(message);
      };
      for (const field of [sizeInput, entryInput, byId('target'), byId('stop')]) field.removeAttribute('aria-invalid');
      if (manualMode) {
        draft.manualSize = true;
        draft.unit = byId('manual-unit').value;
        draft.value = decimalValue(sizeInput);
        if (!sizeInput.value.trim()) return;
        if (draft.value == null) return invalid(sizeInput,
          tr('数量は0より大きい10億以下の数値で入力してください。', 'Enter a size above zero and up to 1 billion.'));
      } else {
        draft.unit = size.unit;
        draft.value = sizeValue(size);
        draft.orderDraft = orderDraft();
        if (context.venue === 'jupiter') draft.requestedUsd = usdField.value.trim();
      }
      if (draft.targetPct == null || draft.stopPct == null)
        return invalid(byId(draft.targetPct == null ? 'target' : 'stop'),
          tr('利確幅と損切幅は0.000001〜99.99%で入力してください。', 'Set target and stop distances between 0.000001% and 99.99%.'));
      if (Object.values(draft).includes(null) || draft.compareRatio <= 0) {
        const settings = byId('order-settings');
        settings.open = true;
        const field = settings.querySelector('input:invalid');
        if (field) field.closest('details').open = true;
        return status(tr('「ほかの条件で試す」の赤い欄を確認してください。','Check the highlighted fields under Try other settings.'));
      }
      draft.revision = ++draftRevision;
      const now = Date.now();
      if (automatic && now >= automatic.asOf && now < automatic.validUntil) {
        draft.dailyPnl = Number(automatic.net);
        draft.dailyNetExact = automatic.net;
        draft.dailyEnteredAt = automatic.asOf;
        draft.dailyTimeZone = automatic.timeZone;
        draft.dailySource = context.venue;
        draft.dailyEvidence = automatic;
        draft.dailyAccount = automatic.account;
        draft.dailyGeneration = automatic.accountGeneration ?? null;
        draft.dailyValidUntil = automatic.validUntil;
      } else if (declaration) {
        draft.dailyPnl = declaration.baseline;
        draft.dailyEnteredAt = declaration.enteredAt;
        draft.dailyTimeZone = dailyZone.value;
      }
      if (appliedRuleId) draft.ruleId = appliedRuleId;
      if (source === 'market') {
        // A ticker may outlive the spot window while the panel is closed,
        // hidden, or using a different entry rule. Refresh on first use too.
        if (market && mayRefreshMarket() && Date.now() >= historyRefreshAt) {
          refreshMarket();
          return status(tr('直近の現物・先物の足を取得中…', 'Loading recent spot and perp candles…'));
        }
        if (manualMode && (!market || market.validUntil <= Date.now()))
          return status(fetching ? tr('現在値を取得中…', 'Loading market price…') :
            tr('現在値を取得できません。エントリー価格を入力してください。', 'Market price unavailable. Enter a price to continue.'));
        if (!market || market.validUntil <= Date.now())
          return status(tr('公開価格を取得するか、取引所の指値欄または手入力の価格を選んでください。', 'Refresh the market price, select the exchange’s limit price field or enter a price manually.'));
      } else {
        draft.entryPrice = manualMode ? decimalValue(entryInput)
          : source === 'field' ? priceValue(price) : byId('manual').valueAsNumber;
        draft.entrySource = source === 'field' ? 'limit-field' : 'manual';
        if (manualMode && draft.entryPrice == null) return invalid(entryInput,
          tr('価格は0より大きい10億以下の数値で入力してください。', 'Enter a price above zero and up to 1 billion.'));
        if (source === 'field' && (!Number.isFinite(draft.entryPrice) || draft.entryPrice <= 0))
          return status(price.message || tr('「指値欄を選択」から取引所の価格欄をクリックしてください。', 'Select the exchange’s limit price field.'));
        if (draft.orderDraft) draft.orderDraft.entryExact = source === 'field' ? price.rawValue ?? price.value : enteredPrice();
        if (!Number.isFinite(draft.entryPrice) || draft.entryPrice <= 0)
          return status(tr('正の入口価格（', 'Enter a positive entry price (') +
            (source === 'field' ? priceUnit : 'USD / ' + symbol) + tr('）が必要です。', ').'));
      }
      status(tr('試算中…', 'Calculating…'));
      const draftIdentity = orderIdentity();
      debounceTimer = setTimeout(async () => {
        try {
          const result = await send('live-estimate', { draft });
          if (!orderActive() || own !== generation || !open) return;
          if (!result?.ok) return clearOutputs(result?.error || tr('試算に必要なデータがありません。', 'Insufficient data for an estimate.'));
          if (orderIdentity() !== draftIdentity) return updateEstimate();
          estimate = result.estimate;
          estimate.orderIdentity = draftIdentity;
          if (estimate.validUntil <= Date.now()) return updateEstimate();
          const field = shadow.activeElement;
          // Restoring the result cards above a focused input must not push it off screen.
          const anchor = (byId('order-settings').contains(field) || byId('account-tools').contains(field))
            ? field.getBoundingClientRect().top : null;
          showOrderOutcomes(estimate, draft);
          showAssessment(estimate);
          if ((source !== 'market' || estimate.validUntil < market?.validUntil) && Number.isFinite(estimate.validUntil)) {
            estimateTimer = setTimeout(() => {
              if (!active() || own !== generation) return;
              if (document.hidden) clearOutputs(tr('取引タブに戻ると、現在の入力で再試算します。', 'The estimate will update when you return to the trading tab.'));
              else updateEstimate();
            }, Math.max(1, estimate.validUntil - Date.now()));
          }
          if (appliedRuleId && !estimate.preset) {
            appliedRuleId = null;
            ruleStatus(tr('保存版と条件が一致しないため、手動設定で試算しました。', 'Inputs differ from the saved version. This estimate uses manual settings.'));
          }
          for (const id of ['order-history','order-ai','order-history-ai','order-analysis','store-rule']) byId(id).disabled = false;
          const { current, comparison, dailyProjection: daily } = estimate;
          if (daily) {
            byId('daily-projection').hidden = byId('order-pnl').hidden;
            dailyRow.hidden = dailyStatus.hidden = false;
            fixed(byId('daily-ratio'),byId('compare-label').textContent);
            const origin = draft.dailySource ? names[context.venue] + tr(' 自動取得 ', ' automatic P&L ') : tr('自己申告 ', 'Reported P&L ');
            dailyStatus.replaceChildren(origin, privateAmount(daily.baseline),
              tr('（' + daily.timeZone + '）', ' (' + daily.timeZone + ')') + (daily.valuationNote ? ' · ' + daily.valuationNote : '') + (daily.projectionNote ? ' · ' + daily.projectionNote : '') +
              (daily.reason ? ' · ' + daily.reason : (daily.changes ? tr(' ＋ 独立評価の当日受払の下位10%平均', ' + worst 10% mean of same-day independent net receipts') : tr(' ＋ 新規入口の下位10%の平均（他の建玉は固定）', ' + worst 10% average for a fresh entry (other positions fixed)'))));
            for (const [id, value] of [['d1', daily.current], ['d2', daily.comparison]]) {
              const cell = byId(id);
              cell.replaceChildren(privateAmount(value));
              const reason = id === 'd1' ? daily.currentReason : daily.comparisonReason;
              if (reason) cell.append(el('small', {}, reason));
              cell.className = value > 0 ? 'up' : value < 0 ? 'down' : '';
            }
          }
          for (const [id, v] of [
            ['n1', estimate.notional], ['plan-notional',estimate.notional],
            ['n2', estimate.compareNotional],
            ['t2', comparison.takeProfit],
            ['s2', comparison.stopLoss],
            ['h1', current.mean],
            ['h2', comparison.mean],
            ['w1', current.winMean], ['w2', comparison.winMean],
            ['loss1', current.lossMean], ['loss2', comparison.lossMean],
            ['l1', current.worstDecileMean], ['l2', comparison.worstDecileMean],
          ]) {
            const node = byId(id);
            fixed(node, ((id === 't2' || id === 's2') && v > 0 ? '+' : '') + amount(v));
            node.className = v > 0 && !id.startsWith('n') ? 'up' : v < 0 ? 'down' : '';
          }
          fixed(
            byId('basis'),
            tr('入口 ', 'Entry ') +
              displayNumber(estimate.entryPrice) +
              tr(' · 利確 ', ' · Take profit ') +
              displayNumber(estimate.takeProfitPrice) +
              tr(' · 損切 ', ' · Stop loss ') +
              displayNumber(estimate.stopLossPrice) +
              ' USD / ' + symbol +
              (estimate.usdAssumption ? tr('。', '. ') + estimate.usdAssumption : '')
          );
          const similar = draft.signalMode === 'similar';
          if (similar) {
            const ref = estimate.reference;
            const info = byId('signal-status');
            info.hidden = false;
            if (ref) {
              const start = utc(ref.time);
              const move = [tr('下落', 'down'), tr('横ばい', 'flat'), tr('上昇', 'up')][ref.move + 1];
              fixed(info, tr(
                '現物5分足 ' + start + '開始 · ' + move + ' · 出来高は直前12本の中央値' +
                  (ref.volumeRatio >= 1 ? '以上' : '未満') + ' · 類似局面 ' + estimate.evaluated + '件を評価',
                '5-minute spot candle at ' + start + ' · ' + move + ' · Volume ' +
                  (ref.volumeRatio >= 1 ? 'at or above' : 'below') + ' the median of the previous 12 candles' +
                  ' · Similar scenarios evaluated: ' + estimate.evaluated
              ));
            } else fixed(info, tr('直近の現物5分足と出来高を照合できないため、類似局面の集計を保留しています。',
              'Similar scenarios are unavailable. Could not verify the latest 5-minute spot candle and volume.'));
          }
          const selection = similar ? '' : draft.signalMode === 'hourly'
            ? tr('毎時00分の試算 ' + estimate.evaluated + '件 · ', 'Hourly entries · ' + estimate.evaluated + ' cases · ')
            : tr(
            '過去平均 ' + estimate.evaluated + '件 · 現物15分変動幅 ' + draft.thresholdPct + '%、',
            'Historical sample: ' + estimate.evaluated + ' · 15-minute spot move ' + draft.thresholdPct + '% · '
          );
          status('');
          fixed(byId('history-status'), estimate.evaluated > 0
            ? selection + tr('保有上限 ' + draft.holdMinutes + '分での市場再生。', 'Market replay with a ' + draft.holdMinutes + '-minute hold limit.') +
              (estimate.priceBasis === 'oracle' ? tr('オラクル参照価格での仮想約定。先物出来高は未取得。', ' Simulated fills use oracle prices. Perp volume is unavailable.') : '')
            : estimate.historyReason || tr('市場履歴の平均は未取得です。', 'Historical average unavailable.'));
          if (anchor != null) {
            const card = shadow.querySelector('.card');
            const shift = field.getBoundingClientRect().top - anchor;
            card.scrollTop += shift;
          }
          byId('save').disabled = saving || savedId === estimate.id;
          watchButton.disabled=byId('save').disabled || !estimate.canWatchSubmission || !!stopWatch;
        } catch {
          if (active() && own === generation)
            clearOutputs(tr('拡張との接続が切れました。取引所ページを再読み込みしてください。', 'Extension disconnected. Reload the exchange page.'));
        }
      }, 80);
    }

    function previousPublicQuote() {
      return lastPublicQuote ? tr('　前回取得時の参考値 ', ' · Previous quote (reference only) ') +
        priceFormat.format(lastPublicQuote.price) + ' ' + priceUnit + tr('　最終取得 ', ' · Last retrieved ') +
        utc(lastPublicQuote.fetchedAt) : '';
    }
    function expireMarket(quote) {
      clearTimeout(expiryTimer);
      expiryTimer = setTimeout(
        () => {
          if (!active() || market !== quote) return;
          market = null;
          fixed(byId('market-info'), tr('参照価格の期限が切れました。', 'The reference price has expired.') + previousPublicQuote());
          if (priceSource() === 'market') updateEstimate();
          if (open && !document.hidden && priceSource() === 'market') refreshMarket();
        },
        Math.max(1, quote.validUntil - Date.now())
      );
    }
    function mayRefreshMarket() {
      return hasPublic && open && !document.hidden && priceSource() === 'market' && orderActive();
    }
    async function refreshMarket() {
      if (fetching || !hasPublic || !orderActive()) return;
      const own = ++request;
      fetching = true;
      historyRefreshAt = (Math.floor(Date.now() / 300_000) + 1) * 300_000;
      byId('refresh').disabled = byId('refresh-history').disabled = true;
      fixed(byId('market-info'), tr('取引所の価格を取得中…', 'Loading the exchange price…'));
      try {
        let result = await send('live-market');
        // Some venues trigger several tab loading events during startup.
        // Space out retries so one burst does not cancel all attempts.
        // A collapsed or background tab must be able to resume immediately.
        for (const delay of [250, 1000]) {
          if (!result?.canceled || request !== own || !mayRefreshMarket()) break;
          const retry = await new Promise(resolve => {
            const timer = setTimeout(() => {
              cancelPriceRetry = null;
              resolve(true);
            }, delay);
            cancelPriceRetry = () => {
              clearTimeout(timer);
              cancelPriceRetry = null;
              resolve(false);
            };
          });
          if (!retry || request !== own || !mayRefreshMarket()) break;
          result = await send('live-market');
        }
        if (!orderActive() || request !== own) return;
        if (
          !result?.ok ||
          !Number.isFinite(result.market?.price) ||
          (result.market.symbol ?? 'SOL') !== symbol ||
          !Number.isFinite(result.market.validUntil) ||
          result.market.validUntil <= Date.now()
        ) {
          market = null;
          fixed(byId('market-info'), (result?.error || tr('期限内の公開価格を取得できませんでした。', 'Could not get a recent public price.')) + previousPublicQuote());
        } else {
          market = result.market;
          lastPublicQuote = result.market;
          fixed(
            byId('market-info'),
            priceFormat.format(market.price) +
              ' ' + priceUnit + ' · ' +
              market.source +
              (Number.isFinite(market.observedAt) ? tr(' · 観測 ', ' · Observed ') + utc(market.observedAt) : '') +
              tr(' · 取得 ', ' · Fetched ') +
              utc(market.fetchedAt) + (result.gaps ? ' · ' + result.gaps : '')
          );
          expireMarket(market);
        }
      } catch {
        if (active() && request === own) {
          market = null;
          fixed(byId('market-info'), tr('公開価格を取得できませんでした。', 'Could not load the public price.') + previousPublicQuote());
        }
      } finally {
        if (active() && request === own) {
          fetching = false;
          byId('refresh').disabled = byId('refresh-history').disabled = false;
          updateEstimate();
        }
      }
    }
    function sourceChanged() {
      const source = priceSource();
      showSignalControls();
      byId('market-ui').hidden = source !== 'market';
      byId('field-ui').hidden = source !== 'field';
      byId('manual-ui').hidden = source !== 'manual';
      // A fixed price still needs the public candle history for replay.
      // Keep an in-flight history request alive when changing price sources.
      if (source !== 'field') priceBinder?.reset();
      if (!market && mayRefreshMarket()) refreshMarket();
      updateEstimate();
    }
    // Typed scenarios have no exchange ticket. Only start field discovery
    // after an explicit switch, including previously remembered BULK fields.
    const restoreFields = [];
    function showInputMode() {
      fixed(byId('order-intro'), manualMode
        ? tr('数量を入れると損益を自動計算します。発注はしません。', 'Enter a size to see P&L. This panel never places orders.')
        : tr(names[context.venue] + 'の注文欄から読み取ります。発注はしません。',
          'Read the ' + names[context.venue] + ' order form. This panel never places orders.'));
      byId('manual-mode').setAttribute('aria-pressed', String(manualMode));
      byId('link-mode').setAttribute('aria-pressed', String(!manualMode));
      byId('manual-order').hidden = byId('manual-price').hidden = !manualMode;
      byId('linked-unit').hidden = byId('linked-order').hidden = byId('linked-price').hidden = manualMode;
      byId('remembered').hidden = manualMode || !restoreFields.length;
      if (byId('watch-options')) byId('watch-options').hidden = manualMode;
      if (byId('jupiter-link-note')) byId('jupiter-link-note').hidden = manualMode;
      showSide(null, true);
    }
    function switchInputMode(manual) {
      if (manual === manualMode || !editing || !active()) return;
      cancelCandle();
      stopWatch?.();
      if (manualMode) manualSide = byId('side').value;
      manualMode = manual;
      if (manualMode) {
        sizeBinder?.reset();
        priceBinder?.reset();
      }
      showInputMode();
      sourceChanged();
      if (!manualMode) for (const restore of restoreFields) restore();
    }
    byId('manual-mode').onclick = e => { if (e.isTrusted) switchInputMode(true); };
    byId('link-mode').onclick = e => { if (e.isTrusted) switchInputMode(false); };
    byId('manual-unit').onchange = () => {
      const usd = byId('manual-unit').value === 'USD';
      fixed(byId('size-label'), usd ? tr('想定元本', 'Notional') : tr('数量', 'Size'));
      sizeInput.placeholder = usd ? tr('例 500', 'e.g. 500') : tr('例 2', 'e.g. 2');
      updateEstimate();
    };
    sizeInput.oninput = updateEstimate;
    entryInput.oninput = () => {
      showSignalControls();
      if (!market && mayRefreshMarket()) refreshMarket();
      updateEstimate();
    };
    byId('use-market').onclick = () => {
      entryInput.value = '';
      showSignalControls();
      refreshMarket();
      updateEstimate();
    };
    function setOpen(value) {
      if (!value) { details?.close(false); stopWatch?.(); cancelCandle(); stopPublicReads(); }
      open = value;
      if (!value) accountTracking?.pause();
      insights?.auto?.setVisible(value);
      byId('body').hidden = !value;
      shadow.querySelector('.card').classList.toggle('compact', !value);
      byId('toggle').textContent = value ? tr('畳む', 'Collapse') :
        historyOnly ? tr('取引レビュー', 'Trade review') : tr('注文前分析', 'Pre-trade analysis');
      byId('toggle').setAttribute('aria-expanded', String(value));
      byId('toggle').title = byId('toggle').textContent;
      byId('dock').hidden = !value;
      if (value && editing && hasPublic && priceSource() === 'market' && !market && !document.hidden)
        refreshMarket();
      updateEstimate();
    }
    byId('toggle').onclick = () => setOpen(!open);
    byId('dismiss').onclick = () => {
      hiddenPath = path;
      controller.destroy();
    };
    // Changing view cancels the picker, including a queued MAIN-world injection.
    let selection;
    function cancelCandle(message = '', keepPreview = false) {
      if (!selection) return false;
      const { token, onEnd, listeners, timer } = selection;
      selection = null;
      clearTimeout(timer);
      listeners.abort();
      onEnd(message);
      document.dispatchEvent(new Event('perp-atlas:cancel-' + token));
      if (!keepPreview) document.dispatchEvent(new Event('perp-atlas:chart-' + token + '-stop'));
      return true;
    }
    const pickingField = () => size.status === 'picking' || price.status === 'picking';
    async function selectCandle(onEnd) {
      // End only the field picker. A previously linked input stays bound.
      sizeBinder?.cancelPick();
      priceBinder?.cancelPick();
      const token = crypto.randomUUID();
      const listeners = new AbortController();
      const end = () => cancelCandle(tr('足の選択を終了しました。', 'Candle selection ended.'));
      selection = { token, onEnd, listeners, timer: setTimeout(end, 30_000) };
      // Injection may still be queued when the user cancels. Only acknowledge
      // a picker that is still current in this document.
      document.addEventListener('perp-atlas:check-' + token, event => {
        if (active()) event.preventDefault();
      }, { once: true, signal: listeners.signal });
      // The chart frame can receive focus before the worker injects its
      // picker. Keyboard events do not bubble from that document to ours.
      const escape = event => { if (event.key === 'Escape') end(); };
      const options = { capture: true, signal: listeners.signal };
      document.addEventListener('keydown', escape, options);
      for (const frame of document.querySelectorAll('iframe[id^="tradingview_"]'))
        frame.contentDocument?.addEventListener('keydown', escape, options);
      const result = await send('live-chart', { token }).catch(() => null);
      if (selection?.token !== token || !active()) return;
      cancelCandle(result?.bar ? '' : result?.error || tr('足を特定できませんでした。', 'Could not identify the candle.'),
        result?.bar?.provisional === true);
      return result?.bar;
    }
    function checkOrder(estimateId) {
      sizeBinder?.refresh();
      if (priceSource() === 'field') priceBinder?.refresh();
      if (estimateId && (displayedMarket() !== symbol || estimate?.id !== estimateId || estimate.validUntil <= Date.now() || estimate.orderIdentity !== orderIdentity()))
        throw Error(tr('注文試算が変わりました。数量と条件を確認して選び直してください。', 'The estimate changed. Check the size and settings, then select again.'));
    }
    async function openCandle(bar, estimateId, inline = false) {
      checkOrder(estimateId);
      if (inline) {
        const reply = await send('live-candle-replay', { bar, id: estimateId });
        if (active()) checkOrder(estimateId);
        return reply;
      }
      const result = estimateId
        ? await send('live-analysis', { id: estimateId, section: 'analysis', bar })
        : await send('open-analysis', { bar });
      if (!result?.opened) throw Error(result?.error || tr('選択足を開けませんでした。', 'Could not open the selected candle.'));
    }
    if (!editing && !historyOnly) byId('dashboard').onclick = async (e) => {
      if (!e.isTrusted || !active()) return;
      try {
        const result = await send('open-analysis', { section: 'journal' });
        if (!result?.opened) throw Error();
      } catch {
        fixed(byId('dashboard'), tr('拡張を再読み込みしてください', 'Reload the extension'));
      }
    };
    byId('saved-plans').onclick = async (e) => {
      if (!e.isTrusted || !active()) return;
      try {
        const reply = await send('open-analysis', { section: 'plans' });
        if (!reply?.opened) throw Error();
      } catch {
        fixed(byId('status'), tr('保存済み計画を開けませんでした。', 'Could not open saved plans.'));
      }
    };
    watchButton.onclick = byId('save').onclick = async (e) => {
      if (!e.isTrusted || !orderActive() || !estimate || saving) return;
      const before = generation;
      sizeBinder?.refresh?.();
      if (priceSource() === 'field') priceBinder?.refresh?.();
      if (before !== generation || !estimate) return;
      if (orderIdentity() !== estimate.orderIdentity) return updateEstimate();
      if (priceSource() === 'market' && (!market || market.validUntil <= Date.now())) {
        updateEstimate();
        refreshMarket();
        return;
      }
      const id = estimate.id, own = generation, validUntil=estimate.validUntil;
      const watch=e.currentTarget===watchButton;
      stopWatch?.();
      saving = true;
      byId('save').disabled = watchButton.disabled = true;
      try {
        if (watch && ['gmtrade','jupiter'].includes(context.venue)) {
          const permission=await send('live-account-permission');
          if (!permission?.ok || !orderActive() || generation!==own || Date.now()>=validUntil) {
            fixed(watchStatus,tr('RPC許可と最新の試算を確認し、再度保存してください。','Check RPC permission and save again with a fresh estimate.'));
            return;
          }
        }
        const result = await send('live-save', watch ? {id,watch:true} : {id});
        if (!orderActive() || own !== generation) return;
        if (!result?.ok) {
          updateEstimate();
          fixed(byId('status'), result?.error || tr('保存できませんでした。再試算します。', 'Could not save. Recalculating…'));
          return;
        }
        savedId = id;
        fixed(byId('save'), tr('保存済み', 'Saved'));
        insights?.saved(estimate);
        if (watch && result.token) {
          stopWatch=globalThis.PerpAtlasSubmission.watch({
            venue:context.venue,id,validUntil,token:result.token,active:()=>open && orderActive(),send,
            isEntry(button) {
              const data=sizeBinder?.orderSnapshot();
              if (priceSource()==='field') priceBinder?.refresh();
              return generation===own && estimate?.id===id && orderIdentity()===estimate.orderIdentity &&
                globalThis.PerpAtlasGuard?.matchesEntry(context.venue,data,button);
            },
            onStatus(text,waiting) {
              fixed(watchStatus,text);
              stopButton.hidden=!waiting;
              if (!waiting) stopWatch=null;
              watchButton.disabled=waiting || !estimate?.canWatchSubmission || byId('save').disabled;
            },
          });
        } else if (watch) fixed(watchStatus,tr('保存のみ完了。自動照合の条件を確認できません。','Saved only. Automatic checking is unavailable.'));
        byId('saved-plans').hidden = false;
        fixed(byId('status'), tr('この端末に注文計画を保存しました。「レビュー」で確認できます。', 'Plan saved on this device. See Review for a summary.'));
      } catch {
        if (active() && own === generation) fixed(byId('status'), tr('注文計画を保存できませんでした。', 'Could not save the plan.'));
      } finally {
        saving = false;
        if (active()) {
          byId('save').disabled = !estimate || savedId === estimate.id;
          watchButton.disabled=byId('save').disabled || !estimate?.canWatchSubmission || !!stopWatch;
        }
      }
    };
    for (const id of ['order-history','order-analysis']) {
      byId(id).onclick = async event => {
        if (!event.isTrusted || !active() || !estimate) return;
        try {
          checkOrder(estimate.id);
          const action = byId(id).dataset.action;
          if (action === 'recheck') return updateEstimate();
          if (action === 'journal' || action === 'matches') {
            const reply = action === 'journal' ? await send('open-analysis', {section:'journal'})
              : await send('live-analysis', {id:estimate.id, section:'matches'});
            if (!reply?.opened) throw Error(reply?.error || tr('履歴を開けませんでした。','Could not open your history.'));
          } else insights?.compare('analysis', estimate);
        } catch (err) { fixed(byId('action-status'), err.message); }
      };
    }
    async function compareOrder(event, history) {
      if (!event.isTrusted || !orderActive() || !estimate || event.currentTarget.disabled ||
          (history ? !historyAI(estimate) : !canSearchStrategies(estimate))) return;
      const trigger = event.currentTarget, id = estimate.id;
      try {
        checkOrder(id);
        trigger.disabled = true;
        const reply = await send('live-analysis', {id, section:history ? 'explain' : 'brackets',
          focusHistory:history, preview:true, ...(publicComparisons && {compareNow:true})});
        if (!reply?.opened) throw Error(reply?.error || tr('比較結果を開けませんでした。', 'Could not open the comparison.'));
      } catch (error) {
        if (active() && estimate?.id === id) fixed(byId('action-status'), error.message);
      } finally {
        if (active() && estimate?.id === id) trigger.disabled = false;
      }
    }
    byId('order-ai').onclick = event => compareOrder(event, false);
    byId('order-history-ai').onclick = event => compareOrder(event, true);
    let savedRules = [];
    const ruleStatus = text => fixed(byId('rule-status'),text);
    async function loadRules(id) {
      const result = await send('live-rules');
      if (!active() || !result?.ok) throw Error(result?.error || tr('保存したルールを取得できません。', 'Could not load saved rules.'));
      savedRules = result.records;
      const select = byId('rule-list');
      select.replaceChildren(...savedRules.map(row => new Option(row.name+' · v'+row.version,row.id)));
      byId('apply-rule').disabled = !savedRules.length;
      if (id) select.value = id;
      if (!savedRules.length) select.append(new Option(tr('保存したルールはありません', 'No saved rules'),''));
    }
    byId('order-rules').ontoggle = () => {
      if (byId('order-rules').open) loadRules().catch(err=>ruleStatus(err.message));
    };
    byId('store-rule').onclick = async (event) => {
      if (!event.isTrusted || !active() || byId('store-rule').disabled) return;
      sizeBinder?.refresh();
      if (priceSource() === 'field') priceBinder?.refresh();
      if (!estimate) return;
      byId('store-rule').disabled = true;
      try {
        const result = await send('live-rule-save',{id:estimate.id,name:byId('rule-name').value});
        if (!result?.ok) throw Error(result?.error || tr('条件を保存できません。', 'Could not save settings.'));
        await loadRules(result.id);
        ruleStatus(tr('分析画面でも呼び出せるよう、この取引所に条件を保存しました。', 'Saved for this exchange. You can also load these settings in Pre-trade analysis.'));
      } catch (err) { ruleStatus(err.message); }
      finally { if (active()) byId('store-rule').disabled = !estimate; }
    };
    byId('apply-rule').onclick = event => {
      if (!event.isTrusted || !active()) return;
      const rule = savedRules.find(row=>row.id === byId('rule-list').value);
      if (!rule) return;
      for (const [id,field] of [['hold','holdMinutes'],['carry','carryBpsPerHour'],['threshold','thresholdPct'],
        ['fee','feeBps'],['slip','slippageBps'],['exit-mode','exitMode'],['target','targetPct'],['stop','stopPct']]) {
        if (rule.draft[field] != null) byId(id).value = ['fee','slip','carry'].includes(id)
          ? shiftRate(rule.draft[field], -2) : rule.draft[field];
      }
      // Rebuilding a percentage from two USD amounts can put a valid endpoint
      // a few ULPs out of range. Leave genuinely out-of-range rules invalid.
      const percent = 100 * rule.draft.compareNotional / rule.draft.notional;
      const boundary = [0.1, 1000].find(limit => Math.abs(percent - limit) <= 4 * Number.EPSILON * limit);
      byId('ratio').value = boundary ?? percent;
      byId('exit-mode').value = rule.draft.exitMode ?? 'time';
      byId('signal-mode').value = rule.draft.signalMode ?? 'threshold';
      showSignalControls();
      showCostRate();
      appliedRuleId = rule.id;
      byId('rule-name').value = rule.name;
      const version = rule.name + ' v' + rule.version;
      ruleStatus(tr(version + ' を今回の数量・方向で再計算します。',
        'Recalculating ' + version + ' with your current size and side.'));
      updateEstimate();
    };
    byId('unit').onchange = () => {
      sizeBinder?.reset();
      updateEstimate();
    };
    byId('pick-size').onclick = (e) => {
      if (!e.isTrusted) return;
      if (size.status === 'picking') return sizeBinder?.cancelPick();
      cancelCandle();
      if (byId('unit').value) sizeBinder?.pick(byId('unit').value);
      else sizeBinder?.pickSize();
    };
    byId('pick-price').onclick = (e) => {
      if (!e.isTrusted) return;
      cancelCandle();
      if (price.status === 'picking') priceBinder?.cancelPick();
      else priceBinder?.pick('PRICE');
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
      if (!event.isTrusted || !active() || automatic || dailyEdit.disabled) return;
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
          fixed(dailyNote, tr('入力画面を開けません。取引タブを再読み込みしてください。', 'Could not open the editor. Reload the trading tab.'));
        }
      } finally {
        dailyEdit.disabled = false;
      }
    };
    dailyClear.onclick = event => {
      if (!event.isTrusted || !active()) return;
      resetDaily(tr('申告額を消去しました。', 'Cleared your reported P&L.'));
      updateEstimate();
    };
    dailyZone.onchange = () => {
      resetDaily(tr('日付の基準を変更しました。当日の確定損益を入力できます。', 'Time zone changed. Enter today’s realized P&L.'));
      updateEstimate();
    };
    for (const id of ['target','stop','ratio','fee','slip','hold','carry','signal-mode','threshold','exit-mode']) byId(id).oninput = () => {
      if (id === 'signal-mode') showSignalControls();
      if (['fee','slip','carry'].includes(id)) showCostRate();
      if (appliedRuleId) ruleStatus(tr('条件を変更したため、手動設定で試算します。', 'Settings changed. This estimate uses manual settings.'));
      appliedRuleId = null;
      updateEstimate();
    };
    for (const pct of [25,50,200]) byId('ratio-' + pct).onclick = event => {
      if (!event.isTrusted || !orderActive()) return;
      const field = byId('ratio');
      field.value = String(pct);
      field.oninput();
    };
    byId('hourly-test').onclick = event => {
      if (!event.isTrusted || !estimate || !orderActive()) return;
      const mode = byId('signal-mode');
      mode.value = mode.value === 'hourly' ? 'similar' : 'hourly';
      mode.oninput();
    };
    byId('refresh').onclick = refreshMarket;
    byId('refresh-history').onclick = refreshMarket;
    byId('replay-refresh').onclick = () => {
      if (fetching) return;
      byId('replay-refresh').disabled = true;
      fixed(byId('replay-refresh'), tr('取得中…','Loading…'));
      refreshMarket();
    };
    // Some venues replace the selector without navigating. Drop the old
    // inspection, including delayed responses, without reopening the panel
    // or discarding a user's order form while the venue is loading.
    function syncMarket() {
      if (document.hidden || !active()) return;
      const next = displayedMarket();
      if (next === viewSymbol) return;
      details?.close(false);
      viewSymbol = next;
      if (editing && next !== symbol) {
        ++submissionOperation;
        submissionSelection?.abort();
        stopWatch?.();
        accountTracking?.pause();
        for (const id of ['gm-result','jupiter-result']) byId(id).hidden = true;
      }
      stopPublicReads();
      cancelCandle();
      market = lastPublicQuote = null;
      clearTimeout(expiryTimer);
      fixed(byId('market-info'), '');
      insights?.marketChanged(next);
      updateEstimate();
      if (mayRefreshMarket()) refreshMarket();
    }
    const marketTimer = historyPage ? setInterval(syncMarket, 350) : null;
    const visible = () => {
      if (document.hidden) { cancelCandle(); stopPublicReads(); }
      else syncMarket();
      if (!document.hidden && open && (!estimate || estimate.validUntil <= Date.now())) updateEstimate();
      if (!mayRefreshMarket()) {
        return;
      }
      if (!market || market.validUntil <= Date.now()) refreshMarket();
    };
    document.addEventListener('visibilitychange', visible);
    const insights = globalThis.PerpAtlasClick?.mount({
      shadow, context, symbol: viewSymbol, name: names[context.venue], send, active, editing, historyPage, amount, priceFormat, utc, publicComparisons,
      displayedMarket, closeDetail:() => details?.close(false),
      openCandle, selectCandle, cancelCandle, stopPublicReads, checkOrder, canSearchStrategies,
      linkedOrder: () => viewSymbol === symbol && estimate && estimate.validUntil > Date.now()
        ? { id: estimate.id, notional: estimate.notional, side: byId('side').value } : null,
      bound: input => sizeBinder?.tracks(input) || priceBinder?.tracks(input),
      picking: pickingField,
      reveal: () => { if (!open) setOpen(true); },
    });
    const controller = {
      details,
      afterOrder() {
        accountTracking?.afterOrder();
        insights?.auto?.reset(2000);
      },
      autoReview(message) {
        if (active() && message.venue === context.venue && message.symbol === insights?.auto?.symbol)
          return insights?.auto?.snapshot(message.symbol);
      },
      eraseAccount(message) {
        if (message.venue !== context.venue) return;
        stopWatch?.();
        accountTracking?.eraseAccount(message.account);
        guard?.eraseAccount(message.account);
        if (estimate) delete estimate.similar;
        updateEstimate();
        insights?.auto?.reset();
        insights?.eraseMarkets(message.markets);
        if (automatic?.account === message.account) displayBulkDaily(null);
      },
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
          return { ok: true, token: editor.token, venue: names[context.venue], symbol, date: editor.date, timeZone: dailyZone.value,
            baseline: declaration?.baseline ?? null };
        }
        if (!editor.ready) return { ok: false };
        const { baseline } = message;
        if (!Number.isFinite(baseline) || Math.abs(baseline) > 1e9) return { ok: false };
        editor = null;
        declaration = { baseline, enteredAt: now };
        dailyClear.hidden = false;
        fixed(dailyEdit, tr('確定損益を変更', 'Edit realized P&L'));
        fixed(dailyNote, tr('このタブの試算に申告額を反映しました。', 'Applied your reported P&L to estimates in this tab.'));
        updateEstimate();
        return { ok: true };
      },
      reveal() {
        setOpen(true);
      },
      destroy() {
        details?.destroy();
        stopPublicReads();
        cancelCandle();
        dead = true;
        ++generation;
        ++request;
        clearTimeout(debounceTimer);
        clearTimeout(expiryTimer);
        clearTimeout(estimateTimer);
        clearTimeout(dailyTimer);
        clearInterval(marketTimer);
        document.removeEventListener('visibilitychange', visible);
        insights?.destroy();
        chrome.storage?.onChanged?.removeListener(changedAssessment);
        stopWatch?.();
        accountTracking?.destroy();
        guardObserver.disconnect();
        accountObserver.disconnect();
        guard?.destroy?.();
        sizeBinder?.destroy();
        priceBinder?.destroy();
        host.remove();
        if (panel === controller) panel = null;
      },
    };
    byId('trade').hidden = !editing;
    byId('save').hidden = !editing;
    byId('unsupported').hidden = editing || historyOnly;
    if (!editing && !historyOnly) {
      fixed(
        byId('unsupported'),
        context.symbol
          ? tr('この市場（' + context.symbol + '）の注文連携は未対応です。', 'Order linking is unavailable for ' + context.symbol + '.')
          : tr('このURLでは銘柄を特定できません。', 'Could not identify the market from this URL.')
      );
      if (context.venue === 'jupiter' && /^\/perps\/(?:long|short)\/[^/-]+\/?$/.test(path)) {
        fixed(byId('unsupported'), tr(
          'このURLの銘柄は担保を表す場合があります。Jupiterの市場一覧で建玉の銘柄を選択してください。',
          'This URL may identify the collateral. Choose the position market from Jupiter’s market list.'
        ));
      }
      if (context.venue === 'phoenix' && path === '/') {
        fixed(byId('unsupported'), tr('Phoenixで銘柄別の注文画面を開いてください。', 'Open the order page for your market on Phoenix.'));
      }
    }
    showInputMode();
    if (!hasPublic) {
      byId('source').value = 'field';
      byId('source').options[0].disabled = true;
    }
    setOpen(editing || historyOnly || forceOpen || (context.venue === 'phoenix' && path === '/'));
    if (historyOnly) insights?.review();
    else if (changedMarket) insights?.market();
    if (editing) sourceChanged();
    if (
      editing &&
      context.venue === 'bulk' &&
      !location.search &&
      !location.hash &&
      sizeBinder?.restore &&
      chrome.storage?.local
    ) {
      for (const kind of ['size', 'price']) {
        const binder = kind === 'size' ? sizeBinder : priceBinder;
        const name = kind === 'size' ? tr('数量欄', 'size field') : tr('指値欄', 'limit price field');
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
              if (!active() || own !== operation || manualMode) return;
              state.saved = result.saved;
              if (result.saved && kind === 'price' && !sourceEdited) {
                byId('source').value = 'field';
                sourceChanged();
              }
              if (result.saved)
                message = result.restored
                  ? tr(name + 'を再照合しました。', 'Relinked the ' + name + '.')
                  : tr(name + 'を特定できません。表示後に再照合するか、欄を選び直してください。',
                    'Could not find the ' + name + '. Relink it when visible or select it again.');
            } else if (action === 'remember') {
              const ok = await binder.remember();
              if (!active() || own !== operation) return;
              if (ok) state.saved = true;
              message = ok
                ? tr(name + 'の識別情報を記憶しました。', 'Saved the identifier for the ' + name + '.')
                : tr('次回も識別できる注文欄か確認できませんでした。', 'Could not verify that this field can be identified next time.');
            } else {
              const ok = await binder.forget(kind);
              if (!active() || own !== operation) return;
              if (ok !== false) {
                state.saved = false;
                binder.reset();
                message = tr(name + 'の記憶と連携を解除しました。', 'Forgot and unlinked the ' + name + '.');
              } else message = tr(name + 'の記憶を解除できませんでした。', 'Could not forget the ' + name + '.');
            }
            if (message) fixed(byId('memory-' + kind), message);
          } catch {
            if (active() && own === operation)
              fixed(byId('memory-' + kind), tr(name + 'の記憶設定を読み書きできませんでした。',
                'Could not read or save settings for the ' + name + '.'));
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
        restoreFields.push(() => apply('restore'));
      }
    }
    return controller;
  }

  let lastMarket, observingNativeActions = false;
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
      // Same-origin links may replace the entire document instead of using
      // pushState. Do not forward query strings, wallet URLs or external links.
      let fromPath;
      if (!lastMarket && document.referrer && performance.getEntriesByType('navigation')[0]?.type === 'navigate') {
        const from = new URL(document.referrer);
        if (from.origin === location.origin && globalThis.PerpAtlasHistoryMarket.nativeSymbol(from))
          fromPath = from.pathname;
      }
      const result = await chrome.runtime.sendMessage({ type: 'read-venue', path, fromPath });
      if (own !== routeGeneration || routeUrl !== location.href || !result?.available || !result.context)
        return;
      const layout = await globalThis.PerpAtlasPanelLayout.read(result.context.venue);
      if (own !== routeGeneration || routeUrl !== location.href) return;
      if (!observingNativeActions && globalThis.PerpAtlasAccountSnapshot) {
        observingNativeActions = true;
        globalThis.PerpAtlasAccountSnapshot.observeNativeActions(result.context.venue, () => {
          panel?.afterOrder();
          void chrome.runtime.sendMessage({ type: 'live-account-changed', path: location.pathname }).catch(() => {});
        });
      }
      // A native market selection may navigate synchronously or replace the
      // SPA route after the click. Confirm the new ticker in the worker first.
      const symbol = result.marketSymbol || result.context.symbol;
      const previous = lastMarket || result.previousMarket;
      const changedMarket = Boolean(symbol && previous && symbol !== previous);
      lastMarket = symbol;
      panel = createPanel(result.context, path, forceOpen, symbol, changedMarket, layout, result.accountSupported, result.publicComparisons);
    } catch {
      if (own === routeGeneration) panel?.destroy();
    }
  }
  chrome.runtime.onMessage?.addListener((message, sender, reply) => {
    if (sender.id !== chrome.runtime.id) return;
    if (message?.type === 'panel-detail') {
      if (sender.tab || sender.url !== chrome.runtime.getURL('background.js')) return;
      reply(panel?.details?.receive(message) ?? null);
      return;
    }
    if (message?.type === 'read-auto-review') {
      if (!panel?.details?.owns(sender, 'dashboard', message.panelKey) &&
          (sender.url?.split(/[?#]/)[0] !== chrome.runtime.getURL('dashboard.html') || sender.frameId !== 0)) return;
      Promise.resolve(panel?.autoReview(message)).then(value => reply(value ?? null), () => reply(null));
      return true;
    }
    if (message?.type === 'account-erased') {
      panel?.eraseAccount(message);
      reply({invalidated:true});
      return;
    }
    if (message?.type === 'daily-read' || message?.type === 'daily-apply') {
      if (!panel?.details?.owns(sender, 'daily-editor', message.panelKey)) return;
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
