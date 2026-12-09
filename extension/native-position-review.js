import { decimal, numeric, positivePrice } from './decimal.js';
import { matchesSpotRegime, spotContext } from './review.js';
import { backfillReviewSpot, reviewSpotWindows } from './review-spot.js';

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
    const closedAt = venue === 'gmtrade' ? p.closed && p.lastAt : p.closedAt;
    return Number.isSafeInteger(closedAt) && closedAt <= selection.cutoff;
  }) : positions;
  const scoped = recent ? beforeCutoff.slice(0,100) : beforeCutoff;
  const eligible = scoped.filter((p) => nativeSolEntry(venue, p) && (!selection?.side || selection.side === p.side));
  const shown = selection ? eligible.filter((p) => matchesSpotRegime(selection.reference, context(p))) : scoped;
  return { scoped, eligible, shown };
}

export function selectionNote(selection, count) {
  if (!selection) return '';
  const side = selection.side === 'long' ? 'ロング' : selection.side === 'short' ? 'ショート' : '両方向';
  const cutoff = new Date(selection.cutoff).toISOString();
  return '選択時点 ' + cutoff + ' までに決済した' + side + 'のSOL建玉のうち、入口直前の現物5分足の騰落方向と出来高区分が一致 ' +
    count + '件。' + (selection.reference?.volumeRatio == null ? '比較基準の現物足または出来高が不足しています。' : '');
}

export function nativePositionList(root, { venue, positions, spot, signal, draw, selection }) {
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
  root.append(controls, status, list, next);
  const original = new Set(spot.map((b) => b.time)), historical = new Map(), labels = new Map(), checkedTimes = new Set();
  let context = spotContext(spot), run, note = '', offset = 0;
  const scopeRows = () => nativeScope(venue, positions, scope.value !== 'all', selection, context);
  const missingWindows = (positions) => reviewSpotWindows(positions, context, Date.now(), 'SOL', null, checkedTimes);
  function update() {
    const {scoped, eligible:sol, shown} = scopeRows();
    const matched = sol.map(context).filter(Boolean);
    status.textContent = '表示対象 ' + scoped.length + ' / 取得 ' + positions.length + '件　｜　入口を確認したSOL ' +
      sol.length + '件　｜　直前5分の現物足 ' + matched.length + '件・出来高中央値比 ' +
      matched.filter((c) => c.volumeRatio != null).length + '件。' + selectionNote(selection,shown.length) + note;
    lookup.hidden = !missingWindows(sol).length;
    lookup.disabled = Boolean(run);
    for (const [position,node] of labels) {
      const c = context(position);
      node.textContent = c ? '入口直前のOrca SOL/USDC現物足　' + new Date(c.time).toISOString() +
        '開始　値幅 ' + c.rangePct.toFixed(2) + '%　出来高の直前12本中央値比 ' +
        (c.volumeRatio == null ? '取得できず' : c.volumeRatio.toFixed(2) + '倍') + '（確定時に利用可能と仮定）' :
        '入口直前の現物足は未照合です。';
    }
  }
  function page() {
    const rows = scopeRows().shown;
    for (const p of rows.slice(offset, offset + 100)) {
      const details = draw(p);
      if (nativeSolEntry(venue, p)) {
        const line = element('p');
        labels.set(p, line);
        details.append(line);
      }
      list.append(details);
    }
    offset += 100;
    next.hidden = offset >= rows.length;
    update();
  }
  next.onclick = page;
  function resetPage() {
    list.replaceChildren();
    labels.clear();
    offset = 0;
    page();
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
      signal:active, onWindow(bars, _asset, times) {
        if (!root.isConnected) return controller.abort();
        for (const b of bars) if (!original.has(b.time)) historical.set(b.time, b);
        for (const time of times) checkedTimes.add(time);
        context = spotContext([...historical.values(), ...spot]);
      },
    });
    if (run !== controller || active.aborted || !root.isConnected) return;
    run = null;
    note = result.completed + '期間取得・失敗 ' + result.failed + '期間・未照会 ' + result.remaining + '期間。' + result.lastError;
    if (selection) resetPage();
    else update();
  };
  page();
  return bars => {
    spot = bars;
    original.clear();
    for (const bar of bars) {
      original.add(bar.time);
      historical.delete(bar.time);
    }
    context = spotContext([...historical.values(), ...spot]);
    if (selection) resetPage();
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
