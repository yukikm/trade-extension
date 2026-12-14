import './history-market.js';
import { tr } from './i18n.js';
import { estimateBulkTime } from './bulk-time.js';
import { button, el, pnl, table } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { localHistoryChanges } from './review-history.js';
import { contextFromUrl, venueTabPatterns } from './venue-context.js';
import { mountFundamentals } from './fundamentals-page.js';
import './trade-trends.js';
import './trade-trends-ui.js';

const market = globalThis.PerpAtlasHistoryMarket;
const names = { bulk: 'BULK', pacifica: 'Pacifica', phoenix: 'Phoenix', jupiter: 'Jupiter Perps', gmtrade: 'GMTrade' };
const units = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
// Tiny tickers can differ by much less than a cent. Keep price precision
// separate from the rounding used for dollar-denominated fees and P&L.
const price = value => value > 0 ? '$' + units.format(value) : '—';
const timestamp = time => Number.isFinite(time) ? new Date(time).toISOString().slice(0, 19).replace('T', ' ') : '—';

// Keep a native button for keyboard and assistive technology. A trusted
// click on any other cell has the same effect, without a second request.
export function enableTradeRows(grid, select) {
  grid.classList.add('trade-rows');
  const headers = [...grid.querySelectorAll('th')].map(cell => cell.textContent);
  for (const [i, row] of grid.querySelectorAll('tbody tr').entries()) {
    headers.forEach((label, n) => { row.cells[n].dataset.label = label; });
    const action = row.cells[0].querySelector('button');
    if (!action) continue;
    row.classList.add('trade-selectable');
    row.addEventListener('click', event => {
      if (!event.isTrusted || !row.isConnected ||
          (!action.contains(event.target) && !window.getSelection()?.isCollapsed)) return;
      select(i, action);
    });
  }
}

export function tradeButton(date, expanded, review) {
  const action = el('button', date);
  action.type = 'button';
  const label = review ? tr('AI講評', 'AI review') : tr('明細', 'Details');
  const hint = el('span', label);
  hint.setAttribute('aria-hidden', 'true');
  action.append(hint);
  action.setAttribute('aria-description', label);
  action.setAttribute('aria-expanded', String(expanded));
  return action;
}

function description(row, symbol, context) {
  const side = row.side === 'long' ? tr('ロング', 'Long') : row.side === 'short' ? tr('ショート', 'Short') : '';
  const kind = context?.review.action ?? ({increase:'add', decrease:'reduce'})[row.kind] ??
    row.action ?? (row.exit > 0 ? 'close' : row.kind);
  const label = row.kind === 'funding' ? tr('資金調達', 'Funding') : globalThis.PerpAtlasFundamentals.tradeActionLabel(kind);
  return [!symbol && row.symbol, side, label].filter(Boolean).join(' · ');
}

function tradeTarget(row, venue, symbol, screen) {
  if (!globalThis.chrome?.runtime?.id) return null;
  const context = trade => globalThis.PerpAtlasFundamentals.tradeContext(venue, symbol || row.symbol, trade);
  if (row.time != null) return context(row);
  const times = row.bulkClock?.times;
  if (!screen || venue !== 'bulk' || row.kind !== 'history' || !Array.isArray(times) ||
      ![2,3].includes(times.length) || !times.every(time => Number.isSafeInteger(time) && Math.abs(time) <= 8.64e15)) return null;
  // These are the source tab's UTC and local interpretations, including
  // both possible offsets during a DST fold. Never guess or accept input.
  const choices = times.map((time, i) => ({
    zone:i ? Intl.DateTimeFormat().resolvedOptions().timeZone : 'UTC',
    context:context({...row, time}),
  })).filter(choice => choice.context);
  return choices.length ? { choices, wall:timestamp(times[0]) } : null;
}

function tradeList(rows, symbol, screen, targets) {
  const entry = rows.some(row => row.entry != null);
  const costs = rows.some(row => row.fee != null);
  const mixed = targets.some(target => target?.choices);
  const labels = [
    mixed ? tr('日時', 'Time') : tr('日時 UTC', 'Time (UTC)'),
    symbol ? tr('取引', 'Trade') : tr('銘柄・取引', 'Market and trade'), tr('数量・元本', 'Size or value'),
    ...(entry ? [tr('建値', 'Entry')] : []), tr('約定価格', 'Fill price'),
    ...(costs ? [tr('費用', 'Cost')] : []), screen ? tr('表示損益', 'Displayed P&L') : tr('費用前損益', 'Gross P&L'),
  ];
  const grid = table(labels, rows.map((row, i) => {
    const target = targets[i];
    const date = target?.choices ? target.wall + ' BULK' :
      row.time == null ? tr('日時不明', 'Time unknown') : timestamp(row.time) + (mixed ? ' UTC' : '');
    return [
      target ? tradeButton(date, false, true) : date,
      description(row, symbol, target?.choices ? null : target),
      row.quantity != null ? units.format(row.quantity) + ' ' + (symbol ?? row.symbol) : reviewUsd(row.notional, false),
      ...(entry ? [price(row.entry)] : []), price(row.exit ?? row.price),
      ...(costs ? [reviewUsd(row.fee, false)] : []), pnl(row.pnl),
    ];
  }));
  grid.tabIndex = 0;
  grid.setAttribute('role', 'region');
  grid.setAttribute('aria-label', tr('最近の取引', 'Recent activity'));
  return grid;
}

function display(host, data, venue, symbol) {
  const screen = data.status === 'screen';
  const ready = data.status === 'ready' || screen;
  const rows = ready ? data.rows ?? [] : [];
  const header = el('header');
  const title = names[venue] + ' · ' + (symbol ?? tr('画面の取引履歴', 'Visible activity'));
  header.append(el('h2', title), el('span', screen ? tr('画面から取得', 'On screen')
    : ready ? tr('自動取得', 'Auto-updated') : tr('取引所と連携', 'Exchange activity')));
  host.dataset.status = data.status;
  host.replaceChildren(header);
  const states = {
    missing: tr('取引所で日時のある約定を選ぶか、下から履歴を取り込むと、取引ごとのAI講評を確認できます。',
      'Select a dated fill on the exchange or import your history below to see an AI review for each trade.'),
    multiple: tr('同じ市場を複数のタブで開いています。各タブのパネルで履歴を確認できます。',
      'Several tabs show this market. Each tab has its own history in the exchange panel.'),
    off: tr('取引履歴の自動取得はオフです。', 'Automatic history is off.'),
    loading: tr('最近の取引を取得中…', 'Loading recent activity…'),
    waiting: symbol
      ? tr('取引画面で接続口座または約定履歴を確認できると、自動で表示します。',
        'Recent activity appears when the exchange shows a connected account or visible fills.')
      : tr('取引画面で約定を確認できると、ここに自動で表示します。', 'Fills appear automatically when visible on the exchange.'),
    unmapped: tr('画面の約定履歴を確認できると表示します。', 'Activity appears when fills are visible on the exchange.'),
    permission: tr('GMTradeの画面に表示された履歴のみ読み取ります。インデクサーへのアクセスは未許可です。',
      'Only visible GMTrade activity is available. Indexer access has not been granted.'),
    error: tr('履歴を取得できません。自動で再試行します。', 'Could not load history. Retrying automatically.'),
    erased: tr('削除済みの口座の自動取得を停止しています。', 'Automatic history is paused for this deleted account.'),
  };
  if (!ready) {
    host.append(el('p', states[data.status] ?? states.missing));
    return;
  }
  const pending = el('p', states.loading, 'trade-check');
  pending.setAttribute('role', 'status');
  host.append(pending);
  const checked = el('span');
  const verify = time => { checked.textContent = time ? ' · ' + tr('取得 ', 'Checked ') + timestamp(time).slice(-8) + ' UTC' : ''; };
  verify(data.checkedAt);
  const labels = [
    screen ? tr('画面の表示分のみ · 口座未照合', 'Visible rows only · Account unverified')
      : tr('接続口座 ', 'Connected account ') + '…' + data.suffix,
    !screen && venue === 'phoenix' && 'PDA 0 / 0',
    !screen && venue === 'bulk' && tr('通常口座', 'Standard account'),
    rows.length && (screen ? tr(`${rows.length}件`, `${rows.length} visible`) : tr(`直近${rows.length}件`, `Latest ${rows.length}`)),
    data.partial && tr('取得できた範囲のみ', 'Partial history'),
    tr('保存なし', 'Not saved'),
  ];
  const info = el('p', labels.filter(Boolean).join(' · '));
  info.append(checked);
  host.append(info);
  let current, trends;
  if (rows.length) {
    const targets = rows.map(row => tradeTarget(row, venue, symbol, screen));
    const region = el('section', null, 'trade-review');
    region.tabIndex = -1;
    const grid = tradeList(rows, symbol, screen, targets);
    let selected;
    function close() {
      current?.dispose();
      current = null;
      region.replaceChildren();
      selected?.setAttribute('aria-expanded', 'false');
      selected = null;
    }
    enableTradeRows(grid, async (index, action) => {
      const collapse = action === selected;
      close();
      if (collapse) return action.focus();
      selected = action;
      action.setAttribute('aria-expanded', 'true');
      const row = rows[index], target = targets[index];
      const request = new AbortController();
      let widget;
      current = {dispose() { request.abort(); widget?.dispose(); }};
      const valid = () => !request.signal.aborted && region.isConnected && selected === action;
      const back = button(tr('取引履歴に戻る', 'Back to history'), () => {
        close();
        action.focus();
      });
      function show(context, {estimated = false, checking = false} = {}) {
        const focus = !region.childElementCount || region.contains(document.activeElement);
        widget?.dispose();
        widget = null;
        const date = context ? timestamp(context.time) + ' UTC' : target.wall + ' BULK';
        const title = [symbol, description(row, symbol, context), date].filter(Boolean).join(' · ');
        const heading = el('h3', title, 'trade-heading');
        heading.append(back);
        region.replaceChildren(heading);
        region.setAttribute('aria-label', title);
        if (checking) {
          const status = el('p', tr('BULKの1分足で取引時刻を確認中…', 'Checking the trade time against BULK 1m candles…'));
          status.setAttribute('role', 'status');
          region.append(status);
        } else if (context) {
          if (estimated) {
            const note = el('div', null, 'fund-actions');
            note.append(el('span', tr('BULKの1分足から時刻を推定', 'Time estimated from BULK 1m candles')),
              button(tr('時刻を変更', 'Change time zone'), event => {
                if (event.isTrusted && note.isConnected && valid()) show(null);
              }));
            region.append(note);
          }
          widget = mountFundamentals(region, { context, selectedByUser:true, valid });
        } else {
          const controls = el('div', null, 'fund-actions');
          region.append(el('p', tr('BULKの表示時刻に合う方を選ぶと、AIが講評します。',
            'Choose the time zone shown on BULK to review this trade.')), controls);
          for (const {zone, context:candidate} of target.choices) {
            const label = tr(zone + ' として見る', 'Use ' + zone) + ' · ' + timestamp(candidate.time) + ' UTC';
            controls.append(button(label, event => {
              if (event.isTrusted && controls.isConnected && valid()) show(candidate);
            }));
          }
        }
        if (focus) {
          region.focus({preventScroll:true});
          region.scrollIntoView({block:'start'});
        }
      }
      if (!target.choices) return show(target);
      // Only an explicit selection of an unzoned BULK screen fill can
      // trigger this lookup. Never accept a time outside the source row.
      show(null, {checking:true});
      const estimate = await estimateBulkTime({symbol:row.symbol || symbol, side:row.side, action:row.action,
        quantity:row.quantity, price:row.price, ...row.bulkClock}, {signal:request.signal});
      if (!valid()) return;
      const match = estimate?.estimated && target.choices.find(choice => choice.context.time === estimate.time);
      show(match?.context, {estimated:!!match});
    });
    if (targets.some(Boolean)) host.append(el('p', tr(
      '取引を選ぶと、約定前後のCoinGeckoデータと関連記事をもとにしたAI講評が開きます。',
      'Select a trade for an AI review, CoinGecko data and news before and after the fill.'), 'trade-guide'));
    else if (globalThis.chrome?.runtime?.id && rows.some(row => row.kind !== 'funding')) host.append(el('p', tr(
      '約定日時を確認できません。日時のある履歴を取引所で開くか、下から取り込んでください。',
      'No verified fill time. Open dated fills on the exchange or import history below.')));
    if (globalThis.chrome?.runtime?.id) {
      trends = globalThis.PerpAtlasTrendUI.create({valid:() => host.isConnected && !host.classList.contains('review-checking')});
      trends.update({rows, source:screen ? 'screen' : 'auto', symbol, venue});
      host.append(trends.node);
    }
    host.append(grid, region);
  }
  else host.append(el('p', tr('この銘柄の取引は取得範囲にありません。', 'No trades for this market in the available history.')));
  return { verify, dispose() { current?.dispose(); trends?.dispose(); } };
}

// Keep the live preview separate from the journal, its stats and plan matching.
// Once linked, losing the source tab must never switch to a different wallet.
export function mountAutoReview(container, venue, ticker, signal) {
  const tabs = globalThis.chrome?.tabs;
  if (!tabs?.getCurrent || !names[venue]) return;
  // Only the explicit no-market route can show rows from several markets.
  const symbol = ticker === null ? null : market.normalize(ticker);
  if (!symbol && ticker !== null) return;
  const host = el('section');
  host.id = 'auto-review';
  container.append(host);
  let sourceId, timer, generation = 0, last, view;
  function update(data) {
    host.classList.remove('review-checking');
    // Checking the same history again must not discard a review or
    // re-submit it. Any scope, status or row change still clears the view.
    const key = JSON.stringify({ ...data, checkedAt:undefined });
    if (key === last) return view?.verify(data.checkedAt);
    last = key;
    view?.dispose();
    view = display(host, data, venue, symbol);
  }
  async function read() {
    const current = await tabs.getCurrent();
    if (!current) return;
    const origin = globalThis.PerpAtlasDetail?.tabId ?? current.openerTabId;
    sourceId ??= origin;
    const candidates = (await tabs.query({ windowId:current.windowId, url:venueTabPatterns(venue) })).filter(tab => {
      if (contextFromUrl(tab.url)?.venue !== venue || !market.isTradingPage(tab.url)) return false;
      // Only the originating panel may identify a different ticker from
      // its DOM. It verifies the requested symbol again before replying.
      return tab.id === origin || market.fromUrl(tab.url) === symbol;
    });
    if (sourceId == null && candidates.length > 1) return { status:'multiple' };
    if (sourceId == null) sourceId = candidates[0]?.id;
    if (!candidates.some(tab => tab.id === sourceId) || signal.aborted) return;
    const panelKey = globalThis.PerpAtlasDetail?.key;
    const result = await tabs.sendMessage(sourceId, { type:'read-auto-review', venue, symbol,
      ...(panelKey && {panelKey}) }, { frameId:0 });
    if (result?.status === 'screen' && result.rows?.some(row =>
      symbol ? row.symbol != null && row.symbol !== symbol : !row.symbol)) return;
    return result;
  }
  async function refresh() {
    const own = ++generation;
    clearTimeout(timer);
    if (signal.aborted) return;
    if (document.hidden) return host.classList.add('review-checking');
    // A wallet switch can trigger a slower lookup. Do not leave the last
    // account in the table while the exchange checks the new one.
    timer = setTimeout(() => {
      if (view) host.classList.add('review-checking');
      else update({ status:'loading' });
    }, 400);
    const result = await read().catch(() => null);
    if (signal.aborted || own !== generation) return;
    clearTimeout(timer);
    update(result ?? { status:'missing' });
    timer = setTimeout(refresh, 5000);
  }
  signal.addEventListener('abort', () => { clearTimeout(timer); view?.dispose(); }, { once:true });
  document.addEventListener('visibilitychange', refresh, { signal });
  localHistoryChanges.addEventListener('change', ({ detail }) => {
    if (!detail.history?.revision?.startsWith('erased/')) return;
    update({ status:'loading' });
    void refresh();
  }, { signal });
  void refresh();
}
