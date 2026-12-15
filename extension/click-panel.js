// In the isolated world, observe native actions without changing their target,
// propagation, focus or default behavior. Never inspect free-form input values.
(() => {
  const tr = globalThis.PerpAtlasI18n.tr;
  const positive = n => Number.isFinite(n) && n > 0;
  const sheet = new CSSStyleSheet();
  sheet.replaceSync(`
    .compact #context-nav,.compact #insight,.card[data-insight] #body {display:none}
    #context-nav {display:flex;gap:2px;padding:0 8px;background:#0e1f2e;border-bottom:1px solid #32485b}
    .card[data-market][data-insight]:not(.compact,[data-detail]) {height:var(--panel-height,min(800px,calc(100vh - 24px)))}
    #activity-notice {display:flex;align-items:center;justify-content:space-between;gap:6px;padding:7px 8px 7px 11px;
      border-left:3px solid #ffb873;background:#382e28;color:#ffe0b2;font-size:12px;overflow-wrap:anywhere}
    #activity-notice b {display:block;font-weight:650}
    #dismiss-activity {flex:none;font-size:18px;width:30px;min-height:30px;padding:0;background:transparent;border-color:transparent}
    #dismiss-activity:hover {border-color:currentColor}
    @media (pointer:coarse) {#dismiss-activity {width:40px;min-height:40px}}
    #insight a {color:#fdd4a5}
    #insight .replay-table thead {background:#213b50}
    #insight .replay-table th,#insight .replay-table td {padding:6px 4px}
    #insight .replay-table tbody tr:first-child {font-weight:650}
    #insight .replay-table tbody tr:nth-child(5) {border-top:2px solid #6f8698}
    #insight .comparison-nav {display:flex;gap:8px}
    #insight .comparison-nav button {flex:1}
    #insight .comparison-nav [aria-pressed=true] {color:#142638;background:#fae6c4;border-color:#fae6c4;font-weight:650}
    #insight .replay-table th:first-child {width:37%}
    #insight .back {text-align:left;color:#fae6c4;background:transparent;border:none;padding:0;justify-self:start}
    #insight :focus-visible {outline-offset:1px}
    #insight .block:empty {display:none}
    .card[data-insight]:not(.compact,[data-detail]):has(#auto-history) {height:var(--panel-height,auto)}
    #auto-history-line {display:flex;gap:7px;align-items:center;font-size:11px;background:#1c3449;border-color:#40586c;color:#b8cbd9}
    #auto-history-line b {flex:1;font-weight:500;text-align:right;overflow-wrap:anywhere}
    #auto-history-line > span:last-child {font-size:17px;line-height:1}
    #auto-history-line .activity-preview {flex:1;min-width:0;display:grid;gap:4px}
    #auto-history-line .activity-title,#auto-history-line .activity-latest {display:flex;align-items:baseline;justify-content:space-between;gap:4px}
    #auto-history-line .activity-title > span {color:#fae6c4}
    #auto-history-line .activity-latest {color:#fffcf6;flex-wrap:wrap;font-size:12px}
    #auto-history-line .activity-latest b {flex:auto}
    #auto-history-line .activity-latest b:first-child {text-align:left}
    #auto-history-line[data-status=ready] .activity-title > span::before, #auto-history[data-status=ready] .note[role=status]::before {
      content:"";display:inline-block;vertical-align:2px;width:6px;height:6px;margin-right:6px;background:#67d0f3;border-radius:50%
    }
    #auto-history {background:#1a3045;border-radius:9px;padding:10px 12px}
    #insight .review-intro {line-height:1.6;color:#dce6ef}
    #insight .trade-back {min-height:32px;font-size:13px}
    #insight .trade-title {font-size:18px}
    #insight .trade-title b {font-weight:650}
    #insight .trade-facts {gap:2px}
    #insight .trade-facts .pair {padding:2px 0;border:0}
    #insight .trade-facts b {font-size:13px}
    #insight .trade-trends {display:grid;gap:6px;min-width:0}
    #insight .trend-controls {display:flex;gap:8px;flex-wrap:wrap}
    #insight .trend-controls > button:first-of-type:not([hidden]),#insight .trend-toggle[hidden] + button {flex:1}
    #insight .trend-run,#insight .trend-toggle {min-height:40px;font-weight:650}
    #insight .trend-toggle[hidden] + .trend-run,#insight .trade-trends > .trend-run {background:#fae6c4;border-color:#fae6c4;color:#142638}
    #insight .trade-trends .trend-run:enabled:hover {background:#ffdbad;color:#142638}
    #insight .trend-status {color:#ffdbad;font-size:12px}
    #insight .trend-status:empty {display:none}
    #insight .trend-result {line-height:1.65;font-size:14px;padding:4px 2px 8px}
    #insight .trend-result h4 {font-size:13px;color:#ffdbad;margin:0 0 3px}
    #insight .trend-result section {border-top:1px solid #506579;padding:8px 0 0;margin:8px 0 0}
    #insight .trend-result .note {margin:6px 0}
    #insight .trend-result summary {cursor:pointer;color:#ffdbad;font-size:12px;padding:6px 0}
    #insight .trend-pair {font-size:12px;display:flex;gap:4px 10px;flex-wrap:wrap;justify-content:space-between}
    @media (pointer:coarse) {#insight .trend-result summary {min-height:40px}}
    #auto-history .activity-list {gap:0}
    #insight .recent-close {display:grid;grid-template-columns:1fr auto;align-items:center;text-align:left;gap:4px 8px;font-size:12px}
    #insight .recent-close .review-hint {grid-column:1/-1}
    #insight .recent-close b:first-child {font-weight:500}
    #auto-history .topline h3 {overflow-wrap:anywhere;min-width:0}
    #auto-history-toggle {flex-shrink:0}
    #auto-history-toggle {font-size:11px;color:#b8cbd9;border:none;background:none;text-decoration:underline;text-underline-offset:3px;min-height:26px;padding:3px}
    #auto-history .activity {display:grid;gap:4px;border-top:1px solid #495f73;padding:10px 0;font-size:12px}
    #auto-history button.activity {width:100%;text-align:left;margin:0 0 8px;background:#20374c;border:1px solid #506579;padding:10px}
    #insight .review-hint {color:#ffdbad;justify-self:end;font-weight:600}
    #insight :is(button.activity,.recent-close):is(:hover,:focus-visible) {background:#28465e;border-color:#ffdbad}
    #auto-history details > summary {cursor:pointer;color:#ffdbad;padding:6px 0}
    #auto-history .activity b {text-align:left}
    #auto-history .activity .topline:first-child b:last-child {font-size:11px;color:#b8cbd9;font-weight:400}
    #auto-history .activity > b {font-weight:400}
    #auto-history .activity .fee {font-weight:400;color:#b8cbd9}
    #auto-history .activity .topline:first-child b:first-child {font-size:13px}
    #auto-history .note:not([role]) {text-wrap:pretty}
    #auto-history .note b {font-weight:inherit}
    #context-nav button {flex:1;min-width:0;background:none;color:#bbcbd8;border:0;border-bottom:3px solid transparent;border-radius:0;min-height:38px;font:600 12px system-ui}
    #context-nav button {padding:7px 3px 5px;overflow-wrap:anywhere}
    #context-nav {flex-wrap:wrap;padding-inline:4px}
    #context-nav button {flex:1 1 auto;white-space:nowrap}
    #context-nav #manage-tab {flex-grow:.8}
    @container (max-width:330px) {
      #context-nav {padding-inline:2px;gap:0}
      #context-nav button {font-size:11px;padding-inline:2px}
    }
    #candle-metrics th:first-child {width:22%}
    #candle-metrics td {white-space:nowrap}
    #insight .fill-line {font-size:12px;padding-bottom:7px;border-bottom:1px solid #32485b}
    #insight .fill-line button {font-size:11px;min-height:28px;padding:4px 7px}
    .compact #inspect-status,#inspect-status:empty {display:none}
    #inspect-status {padding:8px 13px 0}
    #context-nav button:enabled:hover {background:#20374c}
    #context-nav button:disabled {color:#90a4b6;opacity:.82;cursor:not-allowed}
    .compact #review-availability,.card[data-detail] #review-availability {display:none}
    #review-availability {padding:6px 12px;background:#142638;line-height:1.5}
    .card[data-review-unavailable] #insight :is(.review-intro,#auto-history,#review-summary) {display:none}
    #context-nav [aria-pressed=true] {color:#fffaf2;background:#1d354a;border-color:#ff7949}
    #context-nav #inspect-candle {flex:1.1 1 auto}
    #context-nav #inspect-candle[aria-pressed=true],#insight #candle-again[aria-pressed=true] {
      background:#ff925f;color:#102131;border-color:#ff925f;font-weight:700
    }
    #context-nav #inspect-candle:focus-visible {outline:2px solid #fffaf2;outline-offset:-3px}
    #insight {font-variant-numeric:tabular-nums;overflow-wrap:anywhere;gap:12px}
    #insight .fundamentals .fund-card {border-top:1px solid #506579;padding-top:8px}
    #insight .block.fund-brief {gap:12px}
    #insight .fund-brief > section:first-child {background:#213b50;border-radius:8px;padding:12px}
    #insight .fund-brief > section:has(> .fund-auto) {grid-template-columns:minmax(0,1fr) auto;align-items:center}
    #insight .fund-brief .fund-auto {display:flex;align-items:center;gap:6px;cursor:pointer}
    #insight .fund-brief .fund-auto input {cursor:pointer;width:16px;height:16px;min-height:16px;padding:0}
    #insight .fund-brief .fund-auto ~ * {grid-column:1/-1}
    #insight .fund-brief > section > h3 {font-size:15px;color:#fffaf2}
    #insight .fund-brief :is(p,div):empty {display:none}
    #insight .fund-brief .fund-actions {display:flex;flex-wrap:wrap;align-items:center;gap:8px}
    #insight .fund-brief .fund-actions button {font-size:12px;padding:5px 10px}
    #insight .fund-brief :is(.fund-reading,.fund-outcome) {font-size:14px;line-height:1.65}
    #insight .fund-brief .fund-hindsight {border-top:1px solid #506579;padding-top:8px}
    #insight .fund-brief:has(.fund-hindsight) :is(.fund-overview,.fund-hindsight h4) {color:#ffdbad;font-size:13px}
    #insight .fund-brief .fund-follow-prices {padding:8px 0;gap:4px}
    #insight .fund-follow-prices table {width:100%;color:inherit;border-collapse:collapse;font-size:11px}
    #insight .fund-follow-prices td:first-child {text-align:left}
    #insight .fund-follow-prices td b {font-size:12px}
    #insight .fund-brief .fund-follow-prices h4,#insight .fund-brief .fund-later h4 {font-size:13px;color:#dce6ef}
    #insight .fund-brief .fund-jump {color:#ffdbad;border-color:#829bad}
    #insight .fund-brief .fund-news {grid-template-columns:1fr auto;align-items:baseline}
    #insight .fund-brief .fund-news > .block {grid-column:1/-1}
    #insight .fund-news h3:focus-visible {outline:2px solid #ffdbad;outline-offset:2px}
    #insight .fund-brief .fund-prices {gap:6px}
    #insight .fund-prices b {font:600 13px/1.4 ui-monospace,monospace;font-variant-numeric:tabular-nums}
    #insight .fund-quote {display:flex;align-items:center;flex-wrap:wrap;gap:6px}
    #insight .fund-market-summary {grid-template-columns:auto minmax(0,1fr);align-items:baseline}
    #insight .fund-market-summary > .note {text-align:right}
    #insight .fund-market-summary > .fund-prices {grid-column:1/-1}
    #insight .fund-quote b:first-child {font-size:19px}
    #insight .fund-quote svg {width:108px;max-width:30%;margin-left:auto}
    #insight .fund-stats {display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px}
    #insight .fund-stats .pair {display:grid;gap:1px;padding:3px 0;font-size:11px}
    #insight .fund-stats b {text-align:left}
    #insight .fund-more-market > .block {padding-block:8px}
    #insight .fund-brief .fund-card {gap:4px;line-height:1.45}
    #insight .fund-card strong {font-weight:600}
    #insight .fund-card a {color:#ffdbad;font-weight:550;text-underline-offset:3px}
    #insight .fund-card p[lang] {font-size:12px}
    #insight .fund-brief details {padding:0;border:0}
    #insight .fund-brief summary {color:#c5d3dd;cursor:pointer;font-size:12px}
    #insight .fund-brief :is(.fund-more-market,.fund-review-detail) summary {color:#ffdbad;padding:4px 0}
    #insight .fund-brief :is(.fund-overview,.fund-review-detail h4) {font-size:12px;color:#c5d3dd}
    #insight .fund-brief .fund-review-detail h4 {margin:8px 0 3px}
    #insight .fund-brief .fund-review-detail p {font-size:14px;line-height:1.6}
    #insight .fund-brief .fund-later {border-top:1px solid #506579;padding-top:8px}
    #insight :is(button,summary,a):focus-visible {outline:2px solid #ffdbad;outline-offset:2px}
    #insight .fundamentals h4 {font-size:14px;margin:0}
    #insight h2,#insight h3,#insight p {margin:0}
    #insight h2 {font:700 20px/1.3 system-ui}
    #insight h3 {font:600 13px/1.4 system-ui}
    #insight .topline,#insight .pair {display:flex;align-items:baseline;justify-content:space-between;gap:8px}
    #insight .pair {border-bottom:1px solid #32485b;padding:5px 0;color:#c5d3dd;font-size:12px}
    #insight b {font-weight:600;text-align:right;font-variant-numeric:tabular-nums}
    #insight .numbers {display:grid;grid-template-columns:1fr 1fr;gap:10px;background:#213b50;padding:11px;border-radius:6px}
    #insight .numbers b {display:block;text-align:left;font-size:18px}
    #insight .block {display:grid;gap:7px;min-width:0}
    #insight .scenario {border-top:1px solid #506579;padding-top:10px}
    #insight input {width:100%;font-variant-numeric:tabular-nums;font-size:14px}
    #insight .range {height:5px;background:#495f73;border-radius:3px;position:relative;margin:2px 4px}
    #insight .range i {position:absolute;top:-3px;width:3px;height:11px;background:#ffad6a;border-radius:2px}
    #insight .note {line-height:1.55}
    #insight .results {table-layout:fixed}
    #insight .results th {vertical-align:bottom}
    @media (pointer:coarse) {#context-nav button,#insight button,#insight .fund-brief :is(a,summary) {min-height:40px}}
  `);

  // Require a market control or a full pair. An isolated ticker in an order
  // ticket (e.g. the SOL/USD unit selector) must never switch the view.
  function marketTarget(target, current, venue) {
    if (!current || target.closest('form,input,textarea,label,select,[contenteditable],#placeorder-section,' +
        '[data-name="order-form"],[id^="ticket-content-"],[role="switch"],[role="checkbox"],tr,[role=row]')) return false;
    if (!target.closest('[role=option],[role=menuitem],[role=listbox],[role=menu]') &&
        target.closest('.trade-header .market-selector,[data-testid="market-selector-controls"] [role=combobox],' +
          '#perps-market-sidebar button[aria-current=true],[data-market-selector]'))
      return globalThis.PerpAtlasHistoryMarket.selected(venue) === current;
    const pair = new RegExp('^' + current.replaceAll('.', '\\.') + '(?:\\s*[-/]\\s*|\\s+)(?:USD[C]?|PERP)(?:-PERP)?$', 'i');
    for (let node = target, i = 0; i < 4 && node; node = node.parentElement, i++) {
      if (node.matches('body,main,section,table,tr,[role="row"]')) break;
      const label = node.innerText?.trim();
      if (!label) continue;
      if (label.length > 48) break;
      if (pair.test(label)) return !(location.hostname === 'app.pacifica.fi' && /USDC/i.test(label));
      if (label.toUpperCase() !== current) continue;
      if (node.closest('[data-testid="market-selector-controls"],[role="option"],[role="combobox"],' +
        '[aria-haspopup="listbox"],[data-market-selector],h1,h2,a[href*="/trade/"],a[href*="/perps/"]')) return true;
      if (node.closest('[class*="cursor-pointer"],[class*="market-selector" i],[class*="market-sidebar" i]') &&
          !node.closest('[class*="input" i],label')) return true;
      if (location.hostname === 'jup.ag' && node.matches('span.font-bold') && !node.closest('button')) return true;
    }
    return false;
  }

  function mount({ shadow, closeDetail, context, symbol, name, send, publicComparisons, canSearchStrategies, active, reveal, editing, historyPage, displayedMarket, bound, picking, amount, priceFormat, utc, linkedOrder, openCandle, checkOrder, selectCandle, cancelCandle, stopPublicReads }) {
    const card = shadow.querySelector('.card');
    shadow.adoptedStyleSheets = [...shadow.adoptedStyleSheets, sheet];
    const el = (tag, cls, ...children) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      node.append(...children);
      return node;
    };
    const note = text => el('p', 'note', text);
    const button = (text, run) => {
      const node = el('button', '', text);
      node.type = 'button';
      node.addEventListener('click', e => { if (e.isTrusted && active()) run(); });
      return node;
    };
    let chartSymbol = symbol;
    const historyOnly = historyPage && !editing;
    const tradingPage = editing || historyPage;
    const badge = shadow.querySelector('.bar .symbol');
    badge.textContent = chartSymbol || '';
    const title = {
      order: tr('試算', 'Simulator'), manage: tr('保有・計画','Plans'), market: tr('銘柄', 'Market'),
      history: tr('取引履歴', 'History'), position: tr('保有中', 'Position'),
      review: tr('取引レビュー', 'Trade review'), analysis: tr('過去の試算', 'Historical simulation'),
      similar: tr('自分の実績', 'My results'),
    };
    const nav = el('nav');
    nav.id = 'context-nav';
    nav.setAttribute('aria-label', tr('分析対象', 'Analysis view'));
    const view = el('section', 'main');
    view.id = 'insight';
    view.hidden = true;
    const body = shadow.getElementById('body');
    if (editing) card.setAttribute('data-market', '');
    shadow.querySelector('.panel-head').append(nav);
    body.after(view);
    const order = button(title.order, () => show({ kind: 'order' }));
    order.id = 'panel-order';
    const managePane = shadow.getElementById('manage');
    const manage = button(title.manage, () => show({kind:'manage'}));
    manage.id = 'manage-tab';
    manage.hidden = !editing || !managePane;
    manage.setAttribute('aria-pressed','false');
    manage.setAttribute('aria-controls','manage');
    order.setAttribute('aria-controls','trade');
    const review = button(tr('取引履歴', 'Review'), () => show({kind:'review'}));
    review.id = 'panel-review';
    review.hidden = !historyPage && !editing;
    review.setAttribute('aria-label', tr('取引履歴とAI講評', 'Trade review'));
    review.setAttribute('aria-pressed', 'false');
    const availabilityNote = note('');
    availabilityNote.id = 'review-availability';
    availabilityNote.hidden = true;
    availabilityNote.setAttribute('role', 'status');
    nav.after(availabilityNote);
    const market = button(title.market, () => show({ kind: 'market', symbol: chartSymbol }));
    market.id = 'panel-market';
    const selected = button('', () => show(lastRow));
    selected.hidden = true;
    market.hidden = !chartSymbol;
    order.hidden = !editing;
    order.setAttribute('aria-pressed', String(editing));
    market.setAttribute('aria-pressed', 'false');
    const pickLabel = tr('足を選択', 'Pick candle');
    const againLabel = tr('別の足を選択', 'Pick another candle');
    const inspect = button(pickLabel, inspectCandle);
    inspect.id = 'inspect-candle';
    inspect.hidden = !tradingPage;
    inspect.setAttribute('aria-pressed', 'false');
    const candle = button(tr('選択足', 'Candle'), () => show(lastCandle));
    candle.id = 'last-candle';
    candle.hidden = true;
    const feedback = el('div', 'note');
    feedback.id = 'inspect-status';
    feedback.hidden = true;
    feedback.setAttribute('role', 'status');
    nav.after(feedback);
    nav.append(order, market, inspect, candle, review, manage, selected);
    nav.hidden = !chartSymbol && !tradingPage;
    const controller = new AbortController();
    let orderScroll = 0, manageScroll = 0, lastPlan;
    let current = 'order', lastRow, lastCandle, formingWatch, revision = 0;
    const small = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 4 });
    const number = value => positive(value)
      ? (value < 1e-8 ? small.format(value) : priceFormat.format(value)) : '—';
    const money = n => !Number.isFinite(n) ? '—' : (n >= 0.005 ? '+' : '') + amount(n);
    const percent = new Intl.NumberFormat('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2, signDisplay: 'exceptZero' });
    const pct = n => !Number.isFinite(n) ? '—' : n && Math.abs(n) < 0.005
      ? (n < 0 ? '−' : '+') + '<0.01%' : percent.format(n) + '%';
    const tone = n => n > 0 ? 'up' : n < 0 ? 'down' : '';
    // CSS-generated values also avoid exposing private figures via page find.
    const figure = (text, n) => {
      const node = el('b', 'private-amount ' + tone(n));
      node.setAttribute('role', 'img');
      node.setAttribute('aria-label', text);
      return node;
    };
    const pair = (label, text, n) => el('div', 'pair', el('span', '', label), figure(text, n));
    const metric = (label, text, n) => el('div', '', note(label), figure(text, n));
    const stats = (...items) => el('div', 'numbers', ...items);
    const sideText = side => side === 'long' ? tr('ロング', 'Long') : side === 'short' ? tr('ショート', 'Short') : '';
    const date = time => new Date(time).toISOString().slice(0, 16).replace('T', ' ') + ' UTC';

    function reviewButton(query, valid) {
      const open = button(tr('この建玉の詳細', 'Position details'), async () => {
        if (!valid()) return;
        open.disabled = true;
        const reply = await send('live-click-review', query).catch(() => null);
        if (!valid()) return;
        if (reply?.opened) open.disabled = false;
        else open.replaceWith(note(tr('取込履歴を確認できません。対象を選び直してください。',
          'Could not verify this position. Select it again.')));
      });
      open.className = 'open-position-review detail-action';
      return open;
    }
    const replayUI = globalThis.PerpAtlasReplayUI.create({el, note, pair, stats, metric, figure, amount, money, sideText, date});
    async function openConnections() {
      const response = await send('open-analysis', {section:'connections'}).catch(() => null);
      if (active() && !response?.opened) {
        feedback.textContent = tr('接続設定を開けませんでした。拡張を再読み込みしてください。',
          'Could not open connections. Reload the extension.');
        feedback.hidden = false;
      }
    }
    const candleRenderer = () => globalThis.PerpAtlasCandle.create({
      replay: replayUI.replay, defaultSide:context.side, settings:openConnections, refresh:() => lastCandle && show(lastCandle),
      el, note, button, sideText, number, pct, figure, tone, reviewButton, send, linkedOrder, openCandle, amount, symbol:chartSymbol, venue:context.venue,
    });
    let renderCandle = candleRenderer();

    function setPicking(waiting) {
      inspect.textContent = waiting ? tr('足を選択中', 'Picking candle') : pickLabel;
      inspect.setAttribute('aria-pressed', String(waiting));
      const again = view.querySelector('#candle-again');
      if (again) {
        again.textContent = waiting ? tr('選択を解除', 'Cancel selection') : againLabel;
        again.setAttribute('aria-pressed', String(waiting));
      }
    }

    // Keep the current view until a new candle is actually selected. The
    // picker releases its own controls synchronously, even on a late reply.
    async function inspectCandle() {
      if (cancelCandle(tr('足の選択を終了しました。', 'Candle selection ended.'))) return;
      feedback.hidden = false;
      card.scrollTop = 0;
      if (!chartSymbol || displayedMarket() !== chartSymbol) {
        feedback.textContent = tr('銘柄を確認中です。銘柄が表示されたら、もう一度押してください。',
          'Checking the market. Try again once the symbol appears.');
        return;
      }
      const hint = note(tr('足を選ぶと、確定時点の市況と関連記事を確認し、似た局面の損益を試算できます。',
        'Pick a candle to review the market and news at its close, then test returns in similar conditions.'));
      const status = note(tr('30秒以内にチャートのローソク足をクリックしてください。もう一度押すか、Escで解除できます。',
        'Click a candle within 30 seconds. Press the button again or Esc to cancel.'));
      feedback.replaceChildren(status, hint);
      setPicking(true);
      const own = revision;
      const bar = await selectCandle(message => {
        setPicking(false);
        feedback.textContent = message;
        feedback.hidden = !message;
      });
      if (bar && active() && revision === own && displayedMarket() === chartSymbol)
        show({ kind: 'candle', bar });
    }

    function stopForming() {
      if (!formingWatch) return;
      formingWatch.abort();
      formingWatch = null;
      lastCandle = null;
      candle.hidden = true;
    }

    function formingCandle(bar, again) {
      const watch = new AbortController();
      formingWatch = { abort: () => watch.abort(), refresh: close };
      const eventName = 'perp-atlas:chart-' + bar.token;
      const end = bar.start + bar.minutes * 60_000;
      let reading = false;
      const discard = message => {
        if (watch.signal.aborted) return;
        if (current === 'candle') stopPublicReads?.('inspection');
        stopForming();
        if (current === 'candle') view.replaceChildren(note(message || tr('チャートが変わりました。足を選び直してください。',
          'The chart changed. Select a candle again.')), again);
      };
      document.addEventListener(eventName + '-invalid', () => discard(), { signal: watch.signal });
      renderCandle.forming(view, bar, again);
      async function close() {
        if (!active() || current !== 'candle' || watch.signal.aborted || reading || Date.now() < end) return;
        const own = revision;
        const currentPick = () => active() && own === revision && !watch.signal.aborted && displayedMarket() === chartSymbol &&
          !document.dispatchEvent(new Event(eventName + '-check', { cancelable: true }));
        if (!currentPick()) return;
        clearTimeout(timer);
        reading = true;
        // A retry must re-export the selected chart candle before checking
        // public OHLC again. Keep any earlier result out of the new view.
        lastCandle = { kind: 'candle', bar };
        view.replaceChildren(note(tr('確定足を再取得中…', 'Reading the closed candle…')), again);
        const result = await send('live-chart-close', { bar, token: bar.token }).catch(() => null);
        if (!currentPick()) return;
        if (!result?.bar || result.bar.provisional) return discard(result?.error);
        view.replaceChildren();
        const verified = await renderCandle(view, result.bar, currentPick, again);
        if (!currentPick()) return;
        // Keep the confirmed view on navigation only after its public OHLC agrees.
        reading = false;
        if (verified) {
          document.dispatchEvent(new Event(eventName + '-verified'));
          lastCandle = { kind: 'candle', bar: result.bar };
          candle.hidden = false;
        }
      }
      const timer = setTimeout(close, Math.max(0, end - Date.now()));
      watch.signal.addEventListener('abort', () => {
        clearTimeout(timer);
        document.dispatchEvent(new Event(eventName + '-stop'));
      }, { once: true });
      // The marketplace can move between the MAIN-world export and its reply.
      if (document.dispatchEvent(new Event(eventName + '-check', { cancelable: true }))) discard();
    }

    function scenario(row, reference) {
      const { entry, quantity, side, liquidation } = row;
      if (!positive(entry) || !positive(quantity) || !['long', 'short'].includes(side))
        return note(tr('方向・建値・原資産の数量を確認できないため、損益試算を保留しています。',
          'To estimate an exit, the row must show direction, entry price and size in base units.'));
      const field = el('input');
      field.type = 'number';
      field.step = 'any';
      field.min = '0';
      field.inputMode = 'decimal';
      field.value = String(positive(reference) ? reference : entry);
      const result = el('div');
      result.id = 'scenario-output';
      result.setAttribute('role', 'status');
      const signed = side === 'long' ? quantity : -quantity;
      function calculate() {
        const price = field.valueAsNumber;
        const gross = (price - entry) * signed;
        if (!positive(price) || !Number.isFinite(gross)) {
          result.replaceChildren(note(tr('正の価格を入力してください。', 'Enter a positive price.')));
          return;
        }
        if (positive(liquidation) && (side === 'long' ? price <= liquidation : price >= liquidation)) {
          result.replaceChildren(note(tr('表示された清算価格に達するため試算を保留しています。', 'This price reaches or crosses the displayed liquidation level.')));
          return;
        }
        const lines = [pair(tr('決済時の粗損益', 'Gross P&L at exit'), money(gross), gross)];
        if (positive(reference)) {
          const delta = (price - reference) * signed;
          lines.push(pair(row.kind === 'position' ? tr('マーク価格との差', 'Change vs. mark') : tr('決済価格との差', 'Change vs. exit'), money(delta), delta));
        }
        result.replaceChildren(...lines);
      }
      const step = scale => button(scale < 1 ? '−1%' : '+1%', () => {
        field.value = String(Number(((positive(field.valueAsNumber) ? field.valueAsNumber : entry) * scale).toPrecision(12)));
        calculate();
      });
      field.addEventListener('input', calculate);
      calculate();
      return el('div', 'block scenario', el('h3', '', tr('決済価格を試す', 'Try another exit')),
        el('div', 'row', step(0.99), el('label', '', tr('価格（USD）', 'Price (USD)'), field), step(1.01)),
        result, note(tr('全数量を指定価格で決済した場合。費用・滑りを除きます。', 'Assumes a full exit at this price, before fees, funding and slippage.')));
    }

    function rowDetails(row) {
      const section = el('div');
      const { entry, exit, mark, price, liquidation, pnl, fee, quantity, notional } = row;
      if (Number.isFinite(pnl)) {
        const label = row.pnlKind === 'realized' ? tr('確定損益', 'Realized P&L') :
          row.pnlKind === 'unrealized' ? tr('未実現損益', 'Unrealized P&L') : tr('表示損益', 'Reported P&L');
        section.append(pair(label, money(pnl), pnl));
      }
      if (positive(quantity)) section.append(pair(tr('数量', 'Size'), number(quantity) + ' ' + row.symbol));
      if (positive(notional)) section.append(pair(tr('想定元本', 'Notional'), amount(notional)));
      for (const [label, val] of [[tr('建値', 'Entry price'), entry], [tr('決済価格', 'Exit price'), exit],
        [tr('表示価格', 'Price'), price], [tr('マーク価格', 'Mark price'), mark], [tr('清算価格', 'Liquidation price'), liquidation]]) {
        if (positive(val)) section.append(pair(label, '$' + number(val)));
      }
      if (positive(liquidation) && positive(mark)) {
        const distance = 100 * Math.abs(mark - liquidation) / mark;
        section.append(pair(tr('清算価格までの距離', 'Distance to liquidation'), distance.toFixed(2) + '%'));
      }
      if (Number.isFinite(fee)) section.append(pair(tr('手数料', 'Fees'), amount(fee)));
      if (row.time) section.append(pair(tr('取引所の時刻', 'Exchange time'), date(row.time)));
      return section;
    }

    const marketDetails = globalThis.PerpAtlasMarket.create({
      note, button, send, venue:context.venue, settings:openConnections,
    });

    function compareButton(block, query, trade, valid) {
      const compare = button(tr('15・30・60分後の決済を比較', 'Compare 15, 30 and 60 min exits'), async () => {
        compare.disabled = true;
        const info = note(tr('確定した先物足を取得中…', 'Loading closed perp candles…'));
        block.append(info);
        const reply = await send('live-click-exits', { ...query, openedAt: trade.openedAt, closedAt: trade.closedAt }).catch(() => null);
        if (!valid()) return;
        if (!reply?.ok) {
          block.replaceChildren(note(tr('照合できる取引がありません。履歴の行を選び直してください。',
            'No verified match. Select the history row again.')));
          return;
        }
        if (!reply?.rows?.length) {
          compare.disabled = false;
          info.textContent = tr('照合できる取引と確定足がありません。行を選び直してください。', 'No verified trade and candle pair. Reselect the row to try again.');
          return;
        }
        const table = el('table', 'results', el('thead', '', el('tr', '',
          ...[tr('経過', 'Hold'), tr('始値', 'Open'), tr('粗損益', 'Gross'), tr('差額', 'Change')].map(x => el('th', '', x)))));
        const rows = el('tbody');
        for (const r of reply.rows) rows.append(el('tr', '', el('th', '', r.minutes + tr('分', ' min')),
          el('td', '', figure(number(r.price))), el('td', '', figure(money(r.gross), r.gross)),
          el('td', '', figure(money(r.difference), r.difference))));
        table.append(rows);
        info.replaceWith(table, note(tr('各時点以降の最初の5分足の始値で比較。差額は実際の決済との差で、費用・滑りを除きます。',
          'First 5-minute open at or after each hold. Change is vs. the actual exit, before fees, funding and slippage.')));
        compare.remove();
      });
      compare.id = 'compare-exits';
      block.append(compare);
    }

    let importedTrends;
    async function imported(block, pick, valid, result) {
      const isTrade = pick.kind === 'history' && !pick.tab;
      const { symbol, id, idKind, time, side, quantity, entry, exit, price, pnl } = pick;
      const query = { symbol, evidence: isTrade ? { id, idKind, time, side, quantity, entry, exit, price, pnl, nativeAmounts: pick.nativeAmounts, positionAddress: pick.positionAddress } : {} };
      if (pick.selected) delete query.evidence;
      const reply = await send('live-click-history', pick.tab
        ? {allMarkets:true, recent:true} : { ...query, selected:pick.selected }).catch(() => null);
      if (!valid()) return;
      const summary = reply?.summary, trade = summary?.matched;
      block.replaceChildren();
      if (isTrade && trade) {
        result.append(pair(Object.hasOwn(trade, 'tradeNet') ? tr('取引純損益', 'Trade net P&L') : tr('純損益', 'Net P&L'),
          summary.matchedNetLabel ?? money(trade.net), trade.tradeNet ?? trade.net));
        block.append(el('h3', '', tr('取込履歴と一致', 'Matched to imported history')),
          pair(tr('保有時間', 'Held for'), priceFormat.format((trade.closedAt - trade.openedAt) / 60000) + tr('分', ' min')));
        if (summary.matchKey) {
          query.matchKey = summary.matchKey;
          block.append(reviewButton(query, valid));
        }
        if (reply.canCompare) compareButton(block, query, trade, valid);
        if (trade.simple && !(positive(entry) && positive(exit) && positive(quantity) && side))
          block.append(scenario({ ...trade, kind: 'history' }, trade.exit));
      } else if (isTrade) {
        if (!pick.time) block.append(note(tr('取込履歴から該当する決済を一意に照合できません。', 'No unique match in imported closed trades.')));
      } else if (reply?.multiple) {
        block.append(note(tr('複数の取込履歴があります。「履歴の取込・一覧」で分析する口座を選んでください。',
          'Several histories are saved. Choose an account in Full trade review.')));
      } else if (summary?.count || summary?.trends) {
        const n = Math.max(summary.count, summary.trends?.points.length ?? 0);
        block.append(el('h3', '', tr('取込履歴 · 直近' + n + '件の決済',
          n === 1 ? 'Imported history · 1 close' : 'Imported history · Last ' + n + ' closes')));
        if (pick.tab && summary.trends) {
          importedTrends = globalThis.PerpAtlasTrendUI.create({valid, settings:openConnections});
          importedTrends.update({sample:summary.trends});
          block.append(importedTrends.node);
        }
        for (const [index, item] of (summary.recent ?? []).entries()) {
          const open = button('', () => {
            if (valid()) show({kind:'history', symbol:item.symbol, side:item.side, selected:item.matchKey, action:'close'}, true, open);
          });
          open.id = 'recent-close-' + index;
          open.className = 'recent-close topline';
          open.append(figure([date(item.closedAt), item.symbol, sideText(item.side)].join(' · ')), figure(item.netLabel, item.net),
            el('span', 'review-hint', tr('AI講評を見る ›', 'View AI review ›')));
          block.append(open);
        }
        if (summary.count && summary.count < n) block.append(note(tr('純損益を確認できた' + summary.count + '件の集計',
          'Based on ' + summary.count + ' closes with net P&L')));
        if (summary.count) block.append(stats(metric(tr('勝率', 'Win rate'), (summary.wins * 100 / summary.count).toFixed(1) + '%'),
          metric(tr('純損益', 'Net P&L'), summary.netLabel ?? money(summary.net), summary.net)));
      } else if (!auto || !pick.tab) {
        block.append(note(tr('この銘柄の取込履歴がないか、口座を一つに絞れません。', 'No imported closes for this market, or multiple accounts found.')));
      }
      return trade && { ...trade, fillTime:summary.fillTime };
    }

    async function historyView(pick, valid, heading) {
      const selectedTime = el('div', 'block trade-facts');
      const block = el('div', 'block');
      const details = el('div','block');
      details.id = 'imported-metrics';
      const brief = el('div', 'block', note(tr('取引日時を確認中…', 'Checking trade time…')));
      const more = el('details', '', el('summary', '', tr('取引の明細', 'Trade details')), rowDetails(pick));
      more.hidden = !!pick.selected;
      details.append(selectedTime, brief, block, more);
      view.append(details);
      if (positive(pick.entry) && positive(pick.exit) && positive(pick.quantity) && pick.side)
        more.append(scenario(pick, pick.exit));
      if (positive(pick.price) && positive(pick.quantity))
        selectedTime.append(pair(tr('価格・数量', 'Price & size'), '$' + number(pick.price) + ' · ' + number(pick.quantity) + ' ' + pick.symbol));
      if (context.venue === 'bulk' && pick.bulkClock && !pick.time) {
        const {symbol, side, action, price, quantity, bulkClock} = pick;
        const reply = pick.chooseZone ? null : await send('live-auto-history', { historySymbol:auto?.symbol,
          bulkFill:{symbol, side, action, price, quantity, ...bulkClock} }).catch(() => null);
        if (!valid()) return;
        const { times } = bulkClock;
        if (!times.includes(reply?.time)) {
          brief.replaceChildren(el('h3','',tr('取引時刻の確認','Confirm trade time')),
            pair(tr('BULKの表示','Shown on BULK'),new Date(times[0]).toISOString().slice(0,19).replace('T',' ')),
            note(tr('BULKの表示時刻に合うタイムゾーンを選ぶと、AIが講評します。',
              'Choose the time zone shown on BULK to review this trade.')));
          for (const [index, time] of times.entries()) {
            const zone = index ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC';
            const choice = button(tr(zone + ' として見る', 'Use ' + zone), () => {
              if (valid()) show({ ...pick, time });
            });
            choice.id = index ? 'bulk-time-local-' + index : 'bulk-time-utc';
            if (index) choice.append(' · ', figure(new Date(time).toISOString().slice(5,19).replace('T',' ') + ' UTC'));
            brief.append(choice);
          }
          return;
        }
        if (reply.estimated) {
          const change = button(tr('時刻を変更','Change time zone'), () => {
            if (valid()) show({ ...pick, time:null, estimated:false, chooseZone:true });
          });
          change.className = 'back';
          change.id = 'bulk-time-change';
          selectedTime.append(el('div', 'topline', note(tr('BULKの1分足から時刻を推定',
            'Time estimated from BULK 1m candles')), change));
        }
        pick = { ...pick, time:reply.time, estimated:reply.estimated };
      }
      // A price range can help date a review, never link a saved trade.
      const trade = pick.estimated ? null : await imported(block, pick, valid, selectedTime);
      if (!valid()) return;
      const row = { ...pick, side:pick.side ?? trade?.side, time:pick.time ?? trade?.fillTime };
      if (trade && !row.action && trade.openedAt !== trade.closedAt) {
        if (row.time === trade.closedAt) row.action = 'close';
        else if (row.time === trade.openedAt) row.action = 'open';
      }
      if (row.time) selectedTime.prepend(pair(tr('取引日時', 'Trade time'),
        new Date(row.time).toISOString().slice(0,19).replace('T',' ') + ' UTC'));
      if (!trade && Number.isFinite(pick.pnl)) selectedTime.append(pair(pick.pnlKind === 'gross'
        ? tr('費用前損益','Gross P&L') : tr('表示損益','Reported P&L'), money(pick.pnl), pick.pnl));
      else if (!trade && positive(pick.entry) && positive(pick.exit) && positive(pick.quantity) && row.side) {
        const gross = (pick.exit - pick.entry) * pick.quantity * (row.side === 'long' ? 1 : -1);
        selectedTime.append(pair(tr('費用前の試算','Estimated gross P&L'), money(gross), gross));
      }
      const target = globalThis.PerpAtlasFundamentals.tradeContext(context.venue, pick.symbol, row);
      if (!target) {
        brief.replaceChildren(note(tr('約定日時を確認できません。日時付きの明細を選ぶか、履歴を取り込んでください。',
          'Fill time unavailable. Choose a dated fill or import your trade history.')),
          detailButton(tr('履歴を取り込む', 'Import history'), 'history-import', 'journal', valid));
        return;
      }
      heading.append(' · ', figure(globalThis.PerpAtlasFundamentals.tradeActionLabel(target.review.action)));
      brief.replaceChildren();
      globalThis.PerpAtlasFundamentals.mount(brief, {panel:true, auto:true, context:target, valid, settings:openConnections});
    }

    function detailButton(label, id, section, valid, estimateId) {
      const link = button(label, async () => {
        if (!valid() || link.disabled) return;
        link.disabled = true;
        try {
          if (estimateId) checkOrder(estimateId);
          const reply = estimateId ? await send('live-analysis', {id:estimateId, section,
            ...(publicComparisons && section === 'brackets' && { preview:true, compareNow:true })})
            : await send('open-analysis', { section });
          if (!reply?.opened) throw Error(reply?.error || tr('拡張を再読み込みしてください。', 'Reload the extension.'));
        } catch (error) {
          if (valid()) {
            const alert = note(error.message);
            alert.setAttribute('role', 'alert');
            link.replaceWith(alert);
          }
        } finally { link.disabled = false; }
      });
      link.id = id;
      link.className = 'detail-action';
      return link;
    }

    // Preserve access to saved records without asking the user to import
    // anything just to get past an empty review tab.
    const shortcuts = el('div', 'detail-actions',
      detailButton(tr('履歴の取込・一覧', 'Full trade review'), 'history-journal', 'journal', active),
      detailButton(tr('保存した計画', 'Saved plans'), 'history-plans', 'plans', active));
    shortcuts.hidden = true;
    function availability(reason) {
      if (availabilityNote.textContent === reason) return;
      review.disabled = !!reason;
      card.toggleAttribute('data-review-unavailable', !!reason);
      availabilityNote.textContent = reason;
      availabilityNote.hidden = !reason;
      shortcuts.hidden = !reason;
      review.setAttribute('aria-pressed', String(!reason && (current === 'review' || current === 'history')));
      if (reason) {
        review.title = reason;
        review.setAttribute('aria-describedby', availabilityNote.id);
        // If the list lost its source, return to the order form. Leave an
        // individual review or an open dashboard in place.
        if (editing && !card.hasAttribute('data-detail') &&
            (current === 'review' || (current === 'history' && lastRow?.tab)))
          show({kind:'order'}, false);
      } else {
        review.removeAttribute('title');
        review.removeAttribute('aria-describedby');
      }
    }
    // Keep the reminder independent of the optional account rules. Updating
    // the history must never change the open view, focus or order handling.
    const notice = el('div');
    notice.id = 'activity-notice';
    notice.hidden = true;
    const reason = el('div');
    reason.setAttribute('role','status');
    reason.setAttribute('aria-atomic','true');
    let dismissed, currentNotice;
    const dismiss = button('×', () => {
      dismissed = currentNotice;
      notice.hidden = true;
    });
    dismiss.id = 'dismiss-activity';
    dismiss.setAttribute('aria-label',tr('この注意を閉じる','Dismiss this reminder'));
    notice.append(reason, dismiss);
    nav.before(notice);
    function onActivity(activity) {
      if (!activity) {
        notice.hidden = true;
        reason.replaceChildren();
        return;
      }
      const {source, symbol, token, kind, latest, minutes, count} = activity;
      currentNotice = JSON.stringify([source, symbol, token, kind, latest]);
      const screen = source === 'screen';
      const closesOnly = !screen && ['bulk', 'phoenix'].includes(context.venue);
      const fact = kind === 'losses'
        ? tr(minutes + '分間に損失の出た決済が' + count + '件', count + ' losing closes in ' + minutes + ' min') +
          (screen ? tr('（画面の確定損益）',' (On screen)') : tr('（費用前）',' (gross)'))
        : closesOnly ? tr(minutes + '分間に決済が' + count + '件', count + ' closes in ' + minutes + ' min')
        : tr(minutes + '分間に約定が' + count + '件', count + ' fills in ' + minutes + ' min') +
          (screen ? tr('（画面の履歴）',' (On screen)') : '');
      const label = symbol + ' · ' + fact;
      if (reason.firstElementChild?.getAttribute('aria-label') !== label)
        reason.replaceChildren(figure(label), tr('次の注文の前に、ひと息つきませんか。','Take a moment before your next order.'));
      notice.hidden = dismissed === currentNotice;
    }
    const historyHost = editing ? shadow.getElementById('history-settings') ?? managePane ?? body : body;
    const auto = historyPage ? globalThis.PerpAtlasAutoHistory?.mount({
      venue:context.venue, body:historyHost, send, active, signal:controller.signal, settings:openConnections,
      availability, onActivity,
      openReview: () => show({kind:'review'}), openTrade:(row, item) => show(row, true, item), el, note, button, figure, sideText, number, money, amount, utc,
    }) : null;
    if (auto && editing) {
      historyHost.prepend(el('strong','',tr('取引ペースの注意表示', 'Automatic reminders')),
        note(tr('自動取得した履歴や画面の履歴で、同じ銘柄の取引が5分に5件、または損失の出た決済が30分に3件あると、全タブに注意を表示します。注文は止まりません。',
          'Auto view checks this market’s recent activity or visible history. A reminder appears across tabs after 5 trades in 5 minutes or 3 losing closes in 30 minutes. Orders still go through.')));
      historyHost.append(availabilityNote, shortcuts);
    }

    function reviewView(valid) {
      view.append(el('p', 'review-intro', tr('銘柄をまたいで直近の取引をまとめて分析できます。1件ずつ振り返るには、取引を選んでください。',
        'Review recent trades across markets, or select one trade for an individual AI review.')));
      if (auto) {
        view.append(auto.section);
        void auto.refresh();
      }
      if (tradingPage) {
        const block = el('div', 'block', note(tr('履歴を照合中…', 'Checking imported history…')));
        block.id = 'review-summary';
        block.setAttribute('role', 'status');
        view.append(block);
        void imported(block, { kind:'history', tab:true }, valid);
      }
      view.append(el('div', 'detail-actions',
        detailButton(tr('履歴の取込・一覧', 'Full trade review'), 'dashboard', 'journal', valid),
        detailButton(tr('保存した計画', 'Saved plans'), 'review-plans', 'plans', valid)));
      if (lastPlan && chartSymbol === context.symbol) {
        view.append(el('section', 'block scenario',
          el('h3', '', tr('このパネルで最後に保存した計画', 'Last plan saved in this panel')),
          pair(sideText(lastPlan.side) + ' · ' + tr('想定元本', 'Notional'), amount(lastPlan.notional)),
          pair(tr('入口価格', 'Entry price'), number(lastPlan.entryPrice)),
          pair(tr('利確 / 損切価格', 'Target / stop price'), number(lastPlan.takeProfitPrice) + ' / ' + number(lastPlan.stopLossPrice))));
      }
    }

    function comparisonView(kind, estimate, valid) {
      const back = button(tr('← 保有・計画に戻る', '← Back to Plans'), () => {
        show({kind:'manage'});
        shadow.getElementById(kind === 'analysis' ? 'order-analysis' : 'order-history').focus({preventScroll:true});
      });
      back.className = 'back';
      const tabs = el('div', 'comparison-nav');
      const canCompare = estimate.similar?.count || estimate.similarEvidenceState === 'ambiguous';
      for (const section of canCompare ? ['analysis', 'similar'] : []) {
        const tab = button(title[section], () => {
          if (valid() && section !== kind) show({kind:section, estimate});
        });
        tab.setAttribute('aria-pressed', String(section === kind));
        tabs.append(tab);
      }
      view.append(el('div', 'topline', back, note(name + ' · ' + chartSymbol)), canCompare ? tabs : el('h2','',title.analysis),
        kind === 'analysis' ? replayUI.replay(estimate) : replayUI.similar(estimate));
      if (kind === 'analysis') {
        view.append(detailButton(tr('バックテストの詳細', 'Backtest details'),
          'analysis-dashboard', 'analysis', valid, estimate.id));
        if (!publicComparisons || canSearchStrategies(estimate)) {
          view.append(detailButton(publicComparisons ? tr('AIで他の条件を検証する', 'Test other conditions with AI') :
            tr('AI解説を確認', 'Review AI explanation'), 'order-explain', publicComparisons ? 'brackets' : 'explain', valid, estimate.id));
          if (publicComparisons) view.append(note(tr('OpenAIには候補の順位・損益の正負・件数の区分だけを送ります。',
            'OpenAI receives only ranks, P&L signs and trade count ranges.')));
        }
      } else {
        // Prefer the matching records and backfill controls over sending the
        // user to a full journal with no selection or no market reference.
        const label = estimate.similar?.count ? tr('取引ごとの損益を見る', 'See individual results')
          : tr('比較する口座を選ぶ', 'Choose an account to compare');
        view.append(detailButton(label, 'similar-dashboard', estimate.results ? 'matches' : 'similar', valid, estimate.id));
      }
      (tabs.querySelector('[aria-pressed=true]') ?? back).focus({preventScroll:true});
    }

    function show(pick, expand = true, trigger) {
      if (!pick || !active()) return;
      if (review.disabled && pick.kind === 'history' && (pick.tab || (!pick.time && !pick.bulkClock && !pick.selected))) return;
      if (review.disabled && editing && pick.kind === 'review') pick = {kind:'order'};
      const followsMarket = pick.kind === 'market' || pick.kind === 'candle';
      if (followsMarket && (!chartSymbol || displayedMarket() !== chartSymbol ||
          (pick.kind === 'market' && pick.symbol !== chartSymbol))) return;
      closeDetail?.();
      cancelCandle();
      const returning = formingWatch && pick === lastCandle;
      if (returning && current === 'candle') {
        formingWatch.refresh();
        return;
      }
      if (!returning && (pick.kind === 'candle' || lastCandle?.bar?.provisional)) stopForming();
      stopPublicReads?.('inspection');
      const own = ++revision;
      const valid = () => active() && own === revision && (!followsMarket || displayedMarket() === chartSymbol);
      if (current === 'order' && pick.kind !== 'order') orderScroll = card.scrollTop;
      if (current === 'manage' && pick.kind !== 'manage') manageScroll = card.scrollTop;
      current = pick.kind;
      feedback.hidden = true;
      if (current === 'candle') lastCandle = pick;
      candle.hidden = !lastCandle;
      const isRow = current === 'position';
      const history = current === 'history';
      if (history) {
        lastRow = pick;
        selected.hidden = true;
      }
      if (isRow) {
        lastRow = pick;
        selected.hidden = false;
        selected.textContent = title[current];
      }
      const managing = current === 'manage';
      const analysis = current !== 'order' && !managing;
      if (editing && managePane) {
        managePane.hidden = !managing;
        shadow.getElementById('trade').hidden = managing;
      }
      if (auto && editing) {
        if (analysis) nav.after(availabilityNote);
        else shortcuts.before(availabilityNote);
      }
      importedTrends?.dispose();
      importedTrends = null;
      const asset = pick.tab ? chartSymbol : pick.symbol;
      badge.textContent = (history ? asset : chartSymbol) || '';
      card.toggleAttribute('data-insight', analysis);
      card.setAttribute('aria-label', analysis || managing ? title[current] ?? candle.textContent : tr('注文前分析', 'Pre-trade analysis'));
      nav.hidden = !chartSymbol && !lastRow && !tradingPage;
      const comparing = current === 'analysis' || current === 'similar';
      for (const [node, pressed] of [[order, current === 'order'], [manage, managing || comparing], [market, current === 'market'],
        [selected, isRow], [candle, current === 'candle'], [review, !review.disabled && (current === 'review' || history)]])
        node.setAttribute('aria-pressed', String(pressed));
      view.hidden = !analysis;
      view.replaceChildren();
      if (expand) reveal();
      card.scrollTop = analysis ? 0 : managing ? manageScroll : orderScroll;
      if (!analysis) return;
      if (comparing || current === 'review') {
        if (comparing) comparisonView(current, pick.estimate, valid);
        else {
          view.append(el('div', 'topline', el('h2', '', title[current]), note(name)));
          reviewView(valid);
        }
        return;
      }
      if (current === 'candle') {
        const again = button(againLabel, inspectCandle);
        again.id = 'candle-again';
        again.setAttribute('aria-pressed', 'false');
        view.append(el('div', 'topline', el('h3', '', name), note(tr('選択したローソク足', 'Selected candle'))));
        if (returning) formingWatch.refresh();
        else if (pick.bar.provisional) formingCandle(pick.bar, again);
        else void renderCandle(view, pick.bar, valid, again);
        return;
      }
      if (history && !pick.tab) {
        const back = button(tr('← 取引履歴に戻る', '← Back to trade history'), () => {
          if (!valid()) return;
          show({kind:'review'});
          (current === 'order' ? order : trigger?.isConnected ? trigger : review).focus();
        });
        back.className = 'back trade-back';
        view.append(back);
        if (trigger) back.focus({preventScroll:true});
      }
      const headline = pick.tab ? title[current] : [asset, sideText(pick.side)].filter(Boolean).join(' · ');
      const heading = el('h2', '', headline);
      heading.setAttribute('aria-live', 'polite');
      const venueTime = note(current === 'history' ? name : name + ' · ' + utc(pick.observedAt || Date.now()));
      view.append(el('div', 'topline', heading, venueTime));
      if (pick.tab) {
        if (history) return reviewView(valid);
        view.append(note(tr('取引所の保有建玉の行を選ぶと、決済価格を試せます。', 'Select an open position on the exchange to try exit prices.')));
      } else if (current === 'market') {
        const block = el('div', 'block', note(tr('市場データを取得中…', 'Loading market data…')));
        block.id = 'market-metrics';
        view.append(block);
        void marketDetails(block, pick, valid, time => { venueTime.textContent = name + ' · ' + utc(time); });
        return;
      } else if (current === 'history' && !pick.unfilled) {
        heading.className = 'trade-title';
        void historyView(pick, valid, heading);
        return;
      } else {
        view.append(note(tr('選択時点の表示値です。行を選び直すと更新します。', 'Snapshot of the selected row. Select it again to refresh.')), rowDetails(pick));
        if (pick.unfilled) view.append(note(tr('約定を確認できないため決済比較の対象外です。', 'No confirmed fill for exit comparison.')));
        else if (current === 'position' || (positive(pick.entry) && positive(pick.exit) && positive(pick.quantity) && pick.side))
          view.append(scenario(pick, current === 'position' ? pick.mark : pick.exit));
      }
      if (current !== 'position' && asset && !pick.unfilled) {
        const block = el('div', 'block', note(tr('履歴を照合中…', 'Checking imported history…')));
        block.id = 'imported-metrics';
        view.append(block);
        void imported(block, { ...pick, symbol: asset }, valid);
      }
      if (context.venue === 'phoenix') view.append(note(tr('1 USDC＝1 USDと仮定。', 'Assumes 1 USDC = 1 USD.')));
      if (!editing && current !== 'position') view.append(detailButton(tr('取引レビューの詳細', 'Full trade review'),
        'market-review', 'journal', valid));
    }

    function observe(e) {
      const target = e.target;
      if (!e.isTrusted || !active() || !(target instanceof Element) || target === shadow.host || picking()) return;
      if (e.type === 'click' && (e.button || e.altKey || e.ctrlKey || e.shiftKey || e.metaKey)) return;
      if (target instanceof HTMLInputElement) {
        if (editing && (bound(target) || (e.type === 'click' && globalThis.PerpAtlasBinding.isOrderField(target)))) {
          if (current !== 'order') show({ kind: 'order' });
          else { closeDetail?.(); cancelCandle(); }
        }
        return;
      }
      if (e.type !== 'click') return;
      const row = globalThis.PerpAtlasRows.read(target, context.venue);
      // The native tab may render its list after the click. Keep the live
      // calculator visible while it loads, without requiring a row selection.
      if (editing && row?.tab && row.kind === 'position' && managePane && displayedMarket() === symbol) {
        if (current !== 'manage') show({kind:'manage'});
        else reveal();
        return;
      }
      if (row) show({ ...row, observedAt: Date.now() });
      else if (marketTarget(target, chartSymbol, context.venue)) show({ kind: 'market', symbol: chartSymbol });
    }
    for (const type of ['click', 'input'])
      window.addEventListener(type, observe, { capture: true, passive: true, signal: controller.signal });
    // Pacifica opens its menu on pointerdown, then retargets the click to
    // the backdrop. Confirm the native selector actually opened first.
    if (context.venue === 'pacifica') window.addEventListener('pointerdown', e => {
      if (!e.isTrusted || !e.isPrimary || e.button || picking() || !active() || !chartSymbol) return;
      const menu = e.target.closest?.('[aria-haspopup="menu"].cursor-pointer');
      if (!menu || menu.innerText.trim().toUpperCase() !== chartSymbol || menu.getAttribute('aria-expanded') === 'true') return;
      const own = revision;
      requestAnimationFrame(() => {
        if (active() && own === revision && menu.getAttribute('aria-expanded') === 'true')
          show({ kind: 'market', symbol: chartSymbol });
      });
    }, { capture: true, passive: true, signal: controller.signal });
    function eraseMarkets(markets) {
      // The source is matched by market, not by a wallet supplied by the page.
      // Rows and candle activity cannot be reused after that projection changes.
      const affects = symbol => !Array.isArray(markets) || markets.includes(context.venue + '/' + symbol);
      // The caller already checked the venue. A review list can include
      // imports with no single-market click key, so always clear that list.
      const historyList = lastRow?.tab && lastRow.kind === 'history';
      const resetRow = historyList || (lastRow && affects(lastRow.tab ? chartSymbol : lastRow.symbol));
      const resetCandle = lastCandle && affects(chartSymbol);
      // Both comparison sections reference the same estimate, even while
      // only its public backtest is visible.
      const resetView = current === 'review' || (['similar','analysis','market'].includes(current) && affects(chartSymbol));
      if (affects(chartSymbol)) lastPlan = null;
      if (resetRow || resetCandle || resetView) {
        const showing = (resetRow && ['history','position'].includes(current)) || (resetCandle && current === 'candle') || resetView;
        if (resetRow) { lastRow = null; selected.hidden = true; }
        if (resetCandle) {
          stopForming();
          lastCandle = null;
          candle.hidden = true;
        }
        if (showing) show({kind:historyOnly ? 'review' : 'order'});
      }
    }
    return {
      eraseMarkets, auto,
      marketChanged(next) {
        ++revision;
        stopForming();
        lastRow = lastCandle = lastPlan = null;
        selected.hidden = candle.hidden = feedback.hidden = true;
        chartSymbol = next;
        badge.textContent = next || '';
        market.hidden = !next;
        nav.hidden = !next && !tradingPage;
        renderCandle = candleRenderer();
        auto?.reset();
        if (current === 'order') return;
        if (current === 'market' && next && !card.classList.contains('compact'))
          show({kind:'market', symbol:next}, false);
        else show({kind:'review'}, false);
      },
      compare: (kind, estimate) => show({kind, estimate}),
      saved({terms, entryPrice, takeProfitPrice, stopLossPrice}) {
        lastPlan = { side:terms.side, notional:terms.notional, entryPrice, takeProfitPrice, stopLossPrice };
      },
      order: () => show({ kind: 'order' }),
      manage: () => show({ kind: 'manage' }),
      review: () => show({ kind: 'review' }),
      market: () => chartSymbol && show({ kind: 'market', symbol: chartSymbol }),
      destroy: () => { ++revision; stopForming(); importedTrends?.dispose(); controller.abort(); },
    };
  }
  globalThis.PerpAtlasClick = Object.freeze({ mount });
})();
