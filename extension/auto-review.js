import './history-market.js';
import { tr } from './i18n.js';
import { el, pnl, table } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { localHistoryChanges } from './review-history.js';
import { contextFromUrl, venueTabPatterns } from './venue-context.js';
import { mountFundamentals } from './fundamentals-page.js';

const market = globalThis.PerpAtlasHistoryMarket;
const names = { bulk: 'BULK', pacifica: 'Pacifica', phoenix: 'Phoenix', jupiter: 'Jupiter Perps', gmtrade: 'GMTrade' };
const units = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 10 });
// Tiny tickers can differ by much less than a cent. Keep price precision
// separate from the rounding used for dollar-denominated fees and P&L.
const price = value => value > 0 ? '$' + units.format(value) : '—';
const timestamp = time => Number.isFinite(time) ? new Date(time).toISOString().slice(0, 19).replace('T', ' ') : '—';

function tradeList(rows, symbol, screen, select) {
  const actions = {
    open: tr('新規', 'Open'), increase: tr('増加', 'Increase'), decrease: tr('縮小', 'Decrease'),
    close: tr('決済', 'Close'), funding: tr('資金調達', 'Funding'), history: tr('約定', 'Fill'),
  };
  const entry = rows.some(row => row.entry != null);
  const costs = rows.some(row => row.fee != null);
  const labels = [
    tr('日時 UTC', 'Time (UTC)'), symbol ? tr('取引', 'Trade') : tr('銘柄・取引', 'Market and trade'), tr('数量・元本', 'Size or value'),
    ...(entry ? [tr('建値', 'Entry')] : []), tr('約定価格', 'Fill price'),
    ...(costs ? [tr('費用', 'Cost')] : []), screen ? tr('表示損益', 'Displayed P&L') : tr('費用前損益', 'Gross P&L'),
  ];
  const grid = table(labels, rows.map(row => {
    const side = row.side === 'long' ? tr('ロング', 'Long') : row.side === 'short' ? tr('ショート', 'Short') : '';
    const kind = row.kind === 'history' && row.exit != null ? 'close' : row.kind;
    const date = timestamp(row.time);
    const open = row.time && kind !== 'funding' && globalThis.chrome?.runtime?.id && el('button', date);
    if (open) {
      open.type = 'button';
      open.onclick = event => { if (event.isTrusted) select(row); };
    }
    return [
      open || date, [!symbol && row.symbol, side, actions[kind]].filter(Boolean).join(' · '),
      row.quantity != null ? units.format(row.quantity) + ' ' + (symbol ?? row.symbol) : reviewUsd(row.notional, false),
      ...(entry ? [price(row.entry)] : []), price(row.exit ?? row.price),
      ...(costs ? [reviewUsd(row.fee, false)] : []), pnl(row.pnl),
    ];
  }));
  for (const row of grid.querySelectorAll('tbody tr'))
    labels.forEach((label, i) => { row.cells[i].dataset.label = label; });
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
    missing: tr('取引画面を開くと、最近の取引がここに表示されます。', 'Open the exchange’s trading page to see recent activity here.'),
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
  const labels = [
    screen ? tr('画面の表示分のみ · 口座未照合', 'Visible rows only · Account unverified')
      : tr('接続口座 ', 'Connected account ') + '…' + data.suffix,
    !screen && venue === 'phoenix' && 'PDA 0 / 0',
    !screen && venue === 'bulk' && tr('通常口座', 'Standard account'),
    rows.length && (screen ? tr(`${rows.length}件`, `${rows.length} visible`) : tr(`直近${rows.length}件`, `Latest ${rows.length}`)),
    data.partial && tr('取得できた範囲のみ', 'Partial history'),
    data.checkedAt && tr('取得 ', 'Checked ') + timestamp(data.checkedAt).slice(-8) + ' UTC',
    tr('保存なし', 'Not saved'),
  ];
  host.append(el('p', labels.filter(Boolean).join(' · ')));
  if (rows.length) {
    const region = el('div');
    let current;
    host.append(tradeList(rows, symbol, screen, row => {
      const context = globalThis.PerpAtlasFundamentals.tradeContext(venue, symbol || row.symbol, row);
      current?.dispose();
      if (!context) {
        region.textContent = tr('取引日時を確認できません。', 'Could not verify the trade time.');
        return;
      }
      region.replaceChildren(el('h3', context.asset + ' · ' + timestamp(row.time) + ' UTC'));
      current = mountFundamentals(region, { context, selectedByUser:true, valid:() => region.isConnected });
      region.scrollIntoView({block:'nearest'});
    }), region);
  }
  else host.append(el('p', tr('この銘柄の取引は取得範囲にありません。', 'No trades for this market in the available history.')));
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
  let sourceId, timer, generation = 0, last;
  function update(data) {
    const key = JSON.stringify(data);
    if (key === last) return;
    last = key;
    display(host, data, venue, symbol);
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
    if (signal.aborted || document.hidden) {
      last = null;
      host.replaceChildren();
      return;
    }
    // A wallet switch can trigger a slower lookup. Do not leave the last
    // account in the table while the exchange checks the new one.
    timer = setTimeout(() => update({ status:'loading' }), 400);
    const result = await read().catch(() => null);
    if (signal.aborted || own !== generation) return;
    clearTimeout(timer);
    update(result ?? { status:'missing' });
    timer = setTimeout(refresh, 5000);
  }
  signal.addEventListener('abort', () => clearTimeout(timer), { once:true });
  document.addEventListener('visibilitychange', refresh, { signal });
  localHistoryChanges.addEventListener('change', ({ detail }) => {
    if (!detail.history?.revision?.startsWith('erased/')) return;
    update({ status:'loading' });
    void refresh();
  }, { signal });
  void refresh();
}
