import { tr } from './i18n.js';
import { decimal, numeric, positivePrice, textAmount, UNIT } from './decimal.js';
import { closedBy, matchesSpotRegime } from './review.js';
import { backfillReviewSpot, reviewSpotWindows, reviewSpotCache } from './review-spot.js';
import { reviewUsd as money, reviewAmounts } from './review-money.js';
import { summarizeTrades } from './similar-trades.js';
import { isMarketSymbol, jupiterMints } from './markets.js';

export function nativeEntry(venue, p) {
  if (!isMarketSymbol(p.symbol) || !Number.isSafeInteger(p.openedAt)) return false;
  if (venue === 'phoenix' || venue === 'gmtrade') return p.complete === true;
  return venue === 'jupiter' && Object.hasOwn(jupiterMints, p.symbol) && p.mint === jupiterMints[p.symbol] && p.verifiedOpening === true;
}

const element = (tag, text) => {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
};

// The venue adapter supplies closed positions in newest-close-first order.
export function nativeScope(venue, positions, recent, selection, context, asset = selection?.symbol ?? 'SOL') {
  const beforeCutoff = selection ? positions.filter((p) => {
    if (venue === 'gmtrade') return p.closed && Number.isSafeInteger(p.lastAt) &&
      p.openedAt <= p.lastAt && p.lastAt <= selection.cutoff;
    return p.openedAt <= p.closedAt && closedBy(p, selection.cutoff);
  }) : positions;
  const scoped = recent ? beforeCutoff.slice(0,100) : beforeCutoff;
  const eligible = scoped.filter((p) => p.symbol === asset && nativeEntry(venue, p) && (!selection?.side || selection.side === p.side));
  const shown = selection ? eligible.filter((p) => matchesSpotRegime(selection.reference, context(p))) : scoped;
  return { scoped, eligible, shown };
}

// Only public candles are shared. Native accounts, fills and balances stay in
// the requesting panel. A backfill may supply the reference's baseline too.
export function nativeSpotSource(spot, selection, cache = reviewSpotCache(selection?.symbol)) {
  const asset = selection?.symbol ?? cache.sourceAsset;
  const decision = selection && { symbol: asset, openedAt: selection.cutoff };
  cache.setSource(spot);
  const context = p => cache.context(spot)(p);
  return {
    context, asset, label: () => cache.label(asset),
    selection: () => selection && { ...selection, symbol: asset, reference: context(decision) },
    windows: rows => reviewSpotWindows(decision && rows.length ? [decision, ...rows] : rows,
      context, Date.now(), asset, null, cache.checked.get(asset)).map(([until, times]) => [until, times, asset]),
    add: cache.add,
    refresh(bars) {
      if (spot !== bars) cache.setSource(bars);
      spot = bars;
    },
  };
}

export function selectionNote(selection, count) {
  if (!selection) return '';
  const asset = selection.symbol ?? 'SOL';
  const side = selection.side === 'long' ? tr('ロング', 'long') : selection.side === 'short' ? tr('ショート', 'short') : tr('両方向', 'long and short');
  const cutoff = new Date(selection.cutoff).toISOString();
  return tr(
    `選択時点 ${cutoff} までに決済した${side}の${asset}建玉のうち、入口直前の現物5分足の騰落方向と出来高区分が一致 ${count}件。`,
    `Among ${side} ${asset} positions closed by ${cutoff}, ${count} matched the direction and volume category of the 5-minute spot candle before entry. `
  ) + (selection.reference?.volumeRatio == null ? tr('比較基準の現物足または出来高が不足しています。', 'Missing reference spot candle or volume.') : '');
}

// A valid entry and spot match do not guarantee a reconciled closing amount.
// Normalize only the money columns, without reconstructing base fills or
// deducting any component already included in a venue's reported result.
function nativeAmounts(venue, p) {
  if (!Number.isSafeInteger(p.openedAt) || !numeric(p.gross) || !numeric(p.net)) return null;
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
    stats: summarizeTrades(rows.filter(p => nativeEntry(venue, p)).map((p) => nativeAmounts(venue, p)).filter(Boolean)),
  }));
}

function drawSummary(container, venue, shown) {
  container.replaceChildren();
  if (!shown.length) return;
  container.append(element('small', venue === 'phoenix'
    ? tr('費用は手数料から資金調達の受取額を引き、支払額を加算。1 USDC＝1 USDと仮定します。', 'Costs include fees and funding paid, less funding received. Assumes 1 USDC = 1 USD.')
    : tr('取引所の最新建玉と照合できた決済が対象です。借入料は合計手数料に含みます。', 'Only closes verified against the latest exchange positions are included. Total fees include borrow fees.')));
  for (const { key, matched, stats } of nativeSummaryGroups(venue, shown)) {
    const s = reviewAmounts(stats);
    const account = venue === 'phoenix' ? tr(`サブ口座 ${key} ／ `, `Subaccount ${key} · `) : '';
    const excluded = matched - s.count;
    container.append(element('p', account + tr(
      `類似 ${matched}件のうち集計 ${s.count}件。`, `Included ${s.count} of ${matched} similar trades. `
    ) + (excluded ? tr(
      `決済・費用・純損益を照合できない ${excluded}件は集計外です。`,
      `Excluded ${excluded} with unverified closes, costs or net P&L.`
    ) : '')));
    if (!s.count) continue;
    const total = money(s.total), mean = money(s.mean), tail = money(s.tailMean), cost = money(s.cost, false);
    const win = money(s.winMean), loss = money(s.lossMean);
    container.append(element('p', tr(
      `純損益合計 ${total} ／ 1回平均 ${mean} ／ 下位10%平均 ${tail}（${s.tailCount}件） ／ 費用合計 ${cost}`,
      `Net P&L ${total} · Average ${mean} · Bottom 10% average ${tail} (${s.tailCount}) · Total costs ${cost}`
    )), element('p', tr(
      `勝ち ${s.wins}件（平均 ${win}） ／ 負け ${s.losses}件（平均 ${loss}） ／ 損益ゼロ ${s.flat}件`,
      `Wins ${s.wins} (avg. ${win}) · Losses ${s.losses} (avg. ${loss}) · Break-even ${s.flat}`
    )));
  }
}

export function nativePositionList(root, { venue, positions, spot, signal, draw, selection, spotCache, onSpotChange }) {
  const controls = element('div'), scope = element('select'), status = element('p'), list = element('div');
  const label = element('label', tr('表示対象 ', 'Show '));
  for (const [value, text] of [['recent',tr('直近100件', 'Latest 100')],['all',tr('取得した全期間', 'All loaded history')]]) {
    const option = element('option', text);
    option.value = value;
    scope.append(option);
  }
  label.append(scope);
  const source = nativeSpotSource(spot, selection, spotCache), labels = new Map();
  const { context, asset, windows: missingWindows } = source;
  const lookup = element('button',tr(`過去の${asset}現物足を取得`, `Load historical ${asset} spot candles`)), next = element('button',tr('次の100件', 'Next 100'));
  lookup.type = next.type = 'button';
  status.setAttribute('role','status');
  controls.append(label, lookup);
  const summary = element('div');
  summary.className = 'review-similar';
  root.append(controls, status, summary, list, next);
  let run, note = '', offset = 0;
  const scopeRows = () => nativeScope(venue, positions, scope.value !== 'all', source.selection(), context, asset);
  function update() {
    const {scoped, eligible, shown} = scopeRows();
    const matched = eligible.map(p => context(p)).filter(Boolean);
    const volumes = matched.filter(c => c.volumeRatio != null).length;
    status.textContent = tr(
      `表示対象 ${scoped.length} / 取得 ${positions.length}件　｜　入口を確認した${asset} ${eligible.length}件　｜　直前5分の現物足 ${matched.length}件・出来高中央値比 ${volumes}件。`,
      `In scope ${scoped.length} of ${positions.length} loaded · Verified ${asset} entries ${eligible.length} · Prior 5-minute spot candles ${matched.length} · Volume ratios ${volumes}. `
    ) + selectionNote(source.selection(), shown.length) + note;
    if (selection) drawSummary(summary, venue, shown);
    lookup.hidden = !missingWindows(eligible).length;
    lookup.disabled = Boolean(run);
    for (const [position, { line: node }] of labels) {
      const c = context(position);
      if (!c) {
        node.textContent = tr('入口直前の現物足は未照合です。', 'No matching spot candle before entry.');
        continue;
      }
      const start = new Date(c.time).toISOString(), range = c.rangePct.toFixed(2);
      const ratio = c.volumeRatio == null ? tr('取得できず', 'unavailable') : c.volumeRatio.toFixed(2) + tr('倍', '×');
      node.textContent = tr(
        `入口直前の${source.label()}現物足　${start}開始　値幅 ${range}%　出来高の直前12本中央値比 ${ratio}（確定時に利用可能と仮定）`,
        `${source.label()} spot candle before entry · Start ${start} · Range ${range}% · Volume vs. median of prior 12 candles ${ratio} (assumed available at candle close)`
      );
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
      else if (p.symbol === asset && nativeEntry(venue, p)) {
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
    note = tr(`CoinGeckoの${asset}現物5分足を照会しています。`, `Loading ${asset} 5-minute spot candles from CoinGecko…`);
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
    note = tr(
      `${result.completed}期間取得・失敗 ${result.failed}期間・未照会 ${result.remaining}期間。`,
      `Periods loaded ${result.completed} · Failed ${result.failed} · Not requested ${result.remaining}. `
    ) + result.lastError;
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

export function comparePhoenixTradeKeys(a, b) {
  const left = tradeKey(a), right = tradeKey(b);
  return left && right ? compareKeys(left, right) : Number(!!left) - Number(!!right);
}

const abs = value => value < 0n ? -value : value;
// Compare products without dropping fractional digits. Allow at most one
// micro-dollar per fill, capped at a ten-millionth of its notional.
const maxRounding = decimal('0.000001') * UNIT;
const rounding = value => value / 10_000_000n < maxRounding ? value / 10_000_000n : maxRounding;

// A reported average may be rounded or use a residual-size basis after a
// reduction. Neither can justify a price outside the range of its fills.
function coversAverage(records, raw, opening) {
  if (!positivePrice(raw)) return false;
  const average = decimal(raw);
  let below = false, above = false;
  for (const t of records) {
    if ((t.action === 'open' || t.action === 'increase') !== opening) continue;
    const price = decimal(t.price);
    below ||= price <= average;
    above ||= price >= average;
  }
  return below && above;
}

// The preview and the stored journal must share the same economic checks.
function reconcilesPhoenixValues(row, records) {
  if ((row.avgEntryPrice != null && !coversAverage(records, row.avgEntryPrice, true)) ||
      (row.avgExitPrice != null && !coversAverage(records, row.avgExitPrice, false))) return false;
  let funding = 0n, realized = 0n, proceeds = 0n, tolerance = 0n;
  const reported = records[0].realizedPnl != null;
  const quoted = records[0].value != null;
  const funded = records[0].funding != null;
  for (const t of records) {
    if ((reported ? !numeric(t.realizedPnl) : t.realizedPnl != null) ||
        (quoted ? !positivePrice(t.value) : t.value != null) ||
        (funded ? !numeric(t.funding) : t.funding != null)) return false;
    const adding = t.action === 'open' || t.action === 'increase';
    const buy = adding === (row.side === 'long');
    const pnl = reported ? decimal(t.realizedPnl) : 0n;
    if (adding && pnl !== 0n) return false;
    realized += pnl;
    if (funded) funding += decimal(t.funding);
    const product = decimal(t.price) * decimal(t.quantity);
    const value = quoted ? decimal(t.value) * UNIT : product;
    if (quoted && abs(product - value) > rounding(value)) return false;
    if (!quoted && reported) tolerance += rounding(product);
    proceeds += buy ? -value : value;
  }
  // A flat position's net sale proceeds reconcile before fees and funding.
  // Only legacy fills with independent realized P&L can use the accumulated
  // rounding allowance. Reported quotes must reconcile exactly.
  const gross = decimal(row.gross);
  if (funded && (decimal(records.at(-1).funding) !== 0n || funding !== decimal(row.funding))) return false;
  return (!reported || realized === gross) && proceeds * gross >= 0n &&
    abs(proceeds - gross * UNIT) <= tolerance;
}

// Phoenix position trades report unsigned base quantities and signed sizeAfter.
// The public summary supplies the opening/closing keys, both base-size totals
// and the fee total, including the position's share of a reversing fill.
export function verifyPhoenixFills(p, trades) {
  const incomplete = tr('Phoenixの開閉約定、建玉数量、または費用の合計を照合できません。', 'Could not verify Phoenix entry and exit fills, position size or total fees.');
  if (p.complete !== true) return { reason:incomplete };
  const settlement = nativeAmounts('phoenix', p);
  if (!settlement) return { reason: tr('Phoenixの価格損益・手数料・資金調達と純損益を照合できません。', 'Phoenix price P&L, fees and funding do not reconcile with net P&L.') };
  const open = tradeKey(p.openKey), close = tradeKey(p.closeKey);
  if (!open || !close || !positivePrice(p.entrySize) || !positivePrice(p.exitSize) ||
      !['long','short'].includes(p.side) || !trades.length ||
      trades.some((t) => !tradeKey(t) || (t.marketSymbol != null && t.marketSymbol !== p.symbol))) return {reason:incomplete};
  const records = trades.slice().sort((a,b) => compareKeys(tradeKey(a),tradeKey(b)));
  const last = records.at(-1);
  if (compareKeys(open,tradeKey(records[0])) || compareKeys(close,tradeKey(last)) ||
      records[0].time !== p.openedAt || last.time !== p.closedAt ||
      (records[0].subMs ?? '') !== (p.openedSubMs ?? '') || (last.subMs ?? '') !== (p.closedSubMs ?? ''))
    return {reason:incomplete};
  const side = p.side === 'long' ? 1n : -1n;
  let size = 0n, peak = 0n, entry = 0n, exit = 0n, fees = 0n;
  for (let i = 0; i < records.length; i++) {
    const t = records[i], previous = records[i-1];
    if (!Number.isSafeInteger(t.time) || (previous && (previous.time > t.time ||
        (previous.time === t.time && (previous.subMs ?? '') > (t.subMs ?? '')) ||
        !compareKeys(tradeKey(previous), tradeKey(t)))) || !positivePrice(t.quantity) ||
        !positivePrice(t.price) || !numeric(t.fee) || !numeric(t.sizeAfter)) return {reason:incomplete};
    const qty = decimal(t.quantity), adding = t.action === 'open' || t.action === 'increase';
    const next = size + (adding ? qty : -qty);
    const expected = adding ? size === 0n ? 'open' : 'increase' : next === 0n ? 'close' : 'reduce';
    if (expected !== t.action || next < 0n || (!next && i !== records.length-1) ||
        decimal(t.sizeAfter) !== side * next) return {reason:incomplete};
    size = next;
    if (size > peak) peak = size;
    fees += decimal(t.fee);
    if (adding) entry += qty;
    else exit += qty;
  }
  if (size || entry !== decimal(p.entrySize) || exit !== decimal(p.exitSize) || fees !== decimal(p.totalFees) ||
      (p.peakSize !== undefined && (!positivePrice(p.peakSize) || peak !== decimal(p.peakSize))))
    return {reason:incomplete};
  if (!reconcilesPhoenixValues(p, records))
    return { reason: tr('Phoenixの約定価格・取引額・資金調達と決済集計が一致しません。',
      'Phoenix fill prices, notionals or funding do not reconcile with the settlement.') };
  return { records, settlement };
}

export function phoenixReplayPosition(p, trades) {
  if (!nativeEntry('phoenix', p)) return { reason: tr('開始から完全な建玉履歴が必要です。', 'A complete position history from entry is required.') };
  const { records, settlement, reason } = verifyPhoenixFills(p, trades);
  if (reason) return { reason };
  const events = records.filter(t => t.action === 'open' || t.action === 'increase').map(t => ({
    type:'fill', action:t.action === 'open' ? '新規' : '増玉', time:t.time,
    ...(t.subMs && {subMs:t.subMs}), quantity:t.quantity, price:t.price, fee:t.fee,
  }));
  return { position:{ venue:'phoenix', symbol:p.symbol, side:p.side, openedAt:p.openedAt,
    openedAfterMs:Boolean(p.openedSubMs), closedAfterMs:Boolean(p.closedSubMs), ...settlement, events } };
}
