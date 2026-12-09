import { decimal, numeric, positivePrice, textAmount } from './decimal.js';
import { closedBy, matchesSpotRegime } from './review.js';
import { backfillReviewSpot, reviewSpotWindows, reviewSpotCache } from './review-spot.js';
import { reviewUsd as money, reviewAmounts } from './review-money.js';
import { summarizeTrades } from './similar-trades.js';

const SOL_MINT = 'So11111111111111111111111111111111111111112';

export function nativeSolEntry(venue, p) {
  if (p.symbol !== 'SOL' || !Number.isSafeInteger(p.openedAt)) return false;
  if (venue === 'phoenix' || venue === 'gmtrade') return p.complete === true;
  return venue === 'jupiter' && p.mint === SOL_MINT && p.verifiedOpening === true;
}

const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
};

// The venue adapter supplies closed positions in newest-close-first order.
export function nativeScope(venue, positions, recent, selection, context) {
  const beforeCutoff = selection ? positions.filter((p) => {
    if (venue === 'gmtrade') return p.closed && Number.isSafeInteger(p.lastAt) &&
      p.openedAt <= p.lastAt && p.lastAt <= selection.cutoff;
    return p.openedAt <= p.closedAt && closedBy(p, selection.cutoff);
  }) : positions;
  const scoped = recent ? beforeCutoff.slice(0,100) : beforeCutoff;
  const eligible = scoped.filter((p) => nativeSolEntry(venue, p) && (!selection?.side || selection.side === p.side));
  const shown = selection ? eligible.filter((p) => matchesSpotRegime(selection.reference, context(p))) : scoped;
  return { scoped, eligible, shown };
}

// Only public candles are shared. Native accounts, fills and balances stay in
// the requesting panel. A backfill may supply the reference's baseline too.
export function nativeSpotSource(spot, selection, cache = reviewSpotCache()) {
  const decision = selection && { symbol: 'SOL', openedAt: selection.cutoff };
  cache.setSource(spot);
  const context = p => cache.context(spot)(p);
  return {
    context,
    selection: () => selection && { ...selection, reference: context(decision) },
    windows: rows => reviewSpotWindows(decision && rows.length ? [decision, ...rows] : rows,
      context, Date.now(), 'SOL', null, cache.checked.get('SOL')),
    add: cache.add,
    refresh(bars) {
      if (spot !== bars) cache.setSource(bars);
      spot = bars;
    },
  };
}

export function selectionNote(selection, count) {
  if (!selection) return '';
  const side = selection.side === 'long' ? 'ロング' : selection.side === 'short' ? 'ショート' : '両方向';
  const cutoff = new Date(selection.cutoff).toISOString();
  return '選択時点 ' + cutoff + ' までに決済した' + side + 'のSOL建玉のうち、入口直前の現物5分足の騰落方向と出来高区分が一致 ' +
    count + '件。' + (selection.reference?.volumeRatio == null ? '比較基準の現物足または出来高が不足しています。' : '');
}

// A valid entry and spot match do not guarantee a reconciled closing amount.
// Normalize only the money columns, without reconstructing base fills or
// deducting any component already included in a venue's reported result.
function nativeAmounts(venue, p) {
  if (!nativeSolEntry(venue, p) || !numeric(p.gross) || !numeric(p.net)) return null;
  const { closedAt } = p;
  if (!Number.isSafeInteger(closedAt) || closedAt < p.openedAt) return null;
  let cost;
  if (venue === 'phoenix') {
    if (!numeric(p.totalFees) || !numeric(p.funding) || !Number.isSafeInteger(p.subaccount)) return null;
    cost = decimal(p.totalFees) - decimal(p.funding);
  } else if (venue === 'jupiter') {
    if (p.verified !== true || !numeric(p.fees)) return null;
    cost = decimal(p.fees); // Includes the borrow fee.
  } else return null;
  if (decimal(p.gross) - cost !== decimal(p.net)) return null;
  return { closedAt, netExact: p.net, costExact: textAmount(cost) };
}

// Each request verifies a single wallet. Phoenix also verifies the Trader PDA,
// which can cover distinct subaccounts. GMTrade lacks settled net amounts.
export function nativeSummaryGroups(venue, shown) {
  if (venue !== 'phoenix' && venue !== 'jupiter') return [];
  const groups = new Map();
  for (const p of shown) {
    const key = venue === 'phoenix' ? p.subaccount : null;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(p);
  }
  return [...groups].map(([key, rows]) => ({
    key,
    matched: rows.length,
    stats: summarizeTrades(rows.map((p) => nativeAmounts(venue, p)).filter(Boolean)),
  }));
}

function drawSummary(container, venue, shown) {
  container.replaceChildren();
  if (!shown.length) return;
  container.append(element('small', venue === 'phoenix'
    ? '費用は手数料から資金調達の受取額を引き、支払額を加算。1 USDC＝1 USDと仮定します。'
    : '取引所の最新建玉と照合できた決済が対象です。借入料は合計手数料に含みます。'));
  for (const { key, matched, stats } of nativeSummaryGroups(venue, shown)) {
    const s = reviewAmounts(stats);
    const account = venue === 'phoenix' ? 'サブ口座 ' + key + ' ／ ' : '';
    const excluded = matched - s.count;
    container.append(element('p', account + '類似 ' + matched + '件のうち集計 ' + s.count + '件。' +
      (excluded ? '決済・費用・純損益を照合できない ' + excluded + '件は集計外です。' : '')));
    if (!s.count) continue;
    container.append(element('p',
      '純損益合計 ' + money(s.total) + ' ／ 1回平均 ' + money(s.mean) + ' ／ 下位10%平均 ' +
      money(s.tailMean) + '（' + s.tailCount + '件） ／ 費用合計 ' + money(s.cost, false)),
    element('p',
      '勝ち ' + s.wins + '件（平均 ' + money(s.winMean) + '） ／ 負け ' + s.losses +
      '件（平均 ' + money(s.lossMean) + '） ／ 損益ゼロ ' + s.flat + '件'));
  }
}

export function nativePositionList(root, { venue, positions, spot, signal, draw, selection, spotCache, onSpotChange }) {
  const controls = element('div'), scope = element('select'), status = element('p'), list = element('div');
  const label = element('label', '表示対象 ');
  for (const [value, text] of [['recent','直近100件'],['all','取得した全期間']]) {
    const option = element('option', text);
    option.value = value;
    scope.append(option);
  }
  label.append(scope);
  const lookup = element('button','過去のSOL現物足を取得'), next = element('button','次の100件');
  lookup.type = next.type = 'button';
  status.setAttribute('role','status');
  controls.append(label, lookup);
  const summary = element('div');
  summary.className = 'review-similar';
  root.append(controls, status, summary, list, next);
  const source = nativeSpotSource(spot, selection, spotCache), labels = new Map();
  const { context, windows: missingWindows } = source;
  let run, note = '', offset = 0;
  const scopeRows = () => nativeScope(venue, positions, scope.value !== 'all', source.selection(), context);
  function update() {
    const {scoped, eligible:sol, shown} = scopeRows();
    const matched = sol.map(context).filter(Boolean);
    status.textContent = '表示対象 ' + scoped.length + ' / 取得 ' + positions.length + '件　｜　入口を確認したSOL ' +
      sol.length + '件　｜　直前5分の現物足 ' + matched.length + '件・出来高中央値比 ' +
      matched.filter((c) => c.volumeRatio != null).length + '件。' + selectionNote(source.selection(),shown.length) + note;
    if (selection) drawSummary(summary, venue, shown);
    lookup.hidden = !missingWindows(sol).length;
    lookup.disabled = Boolean(run);
    for (const [position, { line: node }] of labels) {
      const c = context(position);
      node.textContent = c ? '入口直前のOrca SOL/USDC現物足　' + new Date(c.time).toISOString() +
        '開始　値幅 ' + c.rangePct.toFixed(2) + '%　出来高の直前12本中央値比 ' +
        (c.volumeRatio == null ? '取得できず' : c.volumeRatio.toFixed(2) + '倍') + '（確定時に利用可能と仮定）' :
        '入口直前の現物足は未照合です。';
    }
  }
  function page(previous = null, count = 100) {
    const rows = scopeRows().shown;
    // Reuse visible fills, exit settings and pending requests. Keep pagination
    // bounded even when the backfill inserts many earlier matches.
    const end = offset + count;
    for (const p of rows.slice(offset, end)) {
      const retained = previous?.get(p);
      const details = retained?.details ?? draw(p);
      if (retained) labels.set(p, retained);
      else if (nativeSolEntry(venue, p)) {
        const line = element('p');
        labels.set(p, { line, details });
        details.append(line);
      }
      list.append(details);
    }
    offset = end;
    next.hidden = offset >= rows.length;
    update();
  }
  next.onclick = () => page();
  function resetPage(keepMatches = false) {
    const previous = keepMatches ? new Map(labels) : null;
    const count = keepMatches ? offset : 100;
    list.replaceChildren();
    labels.clear();
    offset = 0;
    page(previous, count);
  }
  scope.onchange = () => {
    run?.abort();
    run = null;
    note = '';
    resetPage();
  };
  lookup.onclick = async () => {
    if (run || signal?.aborted) return;
    const controller = new AbortController();
    const active = signal ? AbortSignal.any([controller.signal, signal]) : controller.signal;
    run = controller;
    note = 'CoinGeckoのOrca SOL/USDC現物5分足を照会しています。';
    update();
    const result = await backfillReviewSpot(missingWindows(scopeRows().eligible), {
      signal:active, onWindow(bars, asset, times) {
        if (!root.isConnected) return controller.abort();
        source.add(bars, asset, times);
      },
    });
    if (result.completed && root.isConnected) onSpotChange?.();
    if (run !== controller || active.aborted || !root.isConnected) return;
    run = null;
    note = result.completed + '期間取得・失敗 ' + result.failed + '期間・未照会 ' + result.remaining + '期間。' + result.lastError;
    if (selection) resetPage(true);
    else update();
  };
  page();
  return bars => {
    source.refresh(bars);
    if (selection) resetPage(true);
    else update();
  };
}

function tradeKey(k) {
  if (!k || ![k.slot,k.slotIndex,k.eventIndex].every((v) => Number.isSafeInteger(v) && v >= 0)) return null;
  return [k.slot,k.slotIndex,k.eventIndex];
}
function compareKeys(a,b) {
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

// Phoenix position trades report unsigned base quantities and signed sizeAfter.
// The public summary supplies the opening/closing keys, both base-size totals
// and the fee total, including the position's share of a reversing fill.
export function phoenixReplayPosition(p, trades) {
  const incomplete = 'Phoenixの開閉約定、建玉数量、または費用の合計を照合できません。';
  if (!nativeSolEntry('phoenix', p)) return { reason: '開始から完全なSOL建玉が必要です。' };
  const open = tradeKey(p.openKey), close = tradeKey(p.closeKey);
  if (!open || !close || !positivePrice(p.entrySize) || !positivePrice(p.exitSize) ||
      !numeric(p.totalFees) || !numeric(p.net) || !['long','short'].includes(p.side) || !trades.length ||
      trades.some((t) => !tradeKey(t))) return {reason:incomplete};
  const records = trades.slice().sort((a,b) => compareKeys(tradeKey(a),tradeKey(b)));
  const last = records.at(-1);
  if (compareKeys(open,tradeKey(records[0])) || compareKeys(close,tradeKey(last)) ||
      records[0].time !== p.openedAt || last.time !== p.closedAt) return {reason:incomplete};
  const side = p.side === 'long' ? 1n : -1n;
  let size = 0n, entry = 0n, exit = 0n, fees = 0n;
  const events = [];
  for (let i = 0; i < records.length; i++) {
    const t = records[i], previous = records[i-1];
    if (!Number.isSafeInteger(t.time) || (previous && (previous.time > t.time ||
        !compareKeys(tradeKey(previous), tradeKey(t)))) || !positivePrice(t.quantity) ||
        !positivePrice(t.price) || !numeric(t.fee) || !numeric(t.sizeAfter)) return {reason:incomplete};
    const qty = decimal(t.quantity), adding = t.action === 'open' || t.action === 'increase';
    const next = size + (adding ? qty : -qty);
    const expected = adding ? size === 0n ? 'open' : 'increase' : next === 0n ? 'close' : 'reduce';
    if (expected !== t.action || next < 0n || (!next && i !== records.length-1) ||
        decimal(t.sizeAfter) !== side * next) return {reason:incomplete};
    size = next;
    fees += decimal(t.fee);
    if (adding) {
      entry += qty;
      events.push({ type:'fill', action:t.action === 'open' ? '新規' : '増玉', time:t.time,
        quantity:t.quantity, price:t.price, fee:t.fee });
    } else exit += qty;
  }
  if (size || entry !== decimal(p.entrySize) || exit !== decimal(p.exitSize) || fees !== decimal(p.totalFees))
    return {reason:incomplete};
  return { position:{ venue:'phoenix', symbol:'SOL', side:p.side, openedAt:p.openedAt,
    closedAt:p.closedAt, netExact:p.net, events } };
}
