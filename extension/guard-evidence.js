import { tr, currentLanguage } from './i18n.js';
import { isOrderAsset } from './markets.js';
import {
  publicKey,
  request,
  loadPacificaHistory,
  loadJupiterPositionReview,
  phoenixState,
} from './account.js';
import { decimal, textAmount } from './decimal.js';
import { nativeGuardHistory } from './native-guard-history.js';
import { guardPages, postingDayEvidence, uncertainCash } from './guard-postings.js';
import { cashPostings } from './cash-postings.js';
import { jupiterDailyEvidence } from './jupiter-history.js';
import { bulkMasterState, loadBulkHistory } from './bulk-history.js';
import { sameMasterState } from './bulk-daily.js';
import { dayBounds } from './daily-pnl.js';
import { evaluateRules } from './order-control.js';
import { reconstructPositions } from './review.js';

const pacApi = 'https://api.pacifica.fi/api/v1/';
const amount = (value) =>
  ['number', 'string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value));

async function netPosition(venue, account, fetcher, pdaIndex, subaccount, symbol) {
  const ambiguous = p => !p || typeof p.symbol !== 'string' || !p.symbol || p.symbol.trim() !== p.symbol ||
    (p.symbol.toUpperCase() === symbol && p.symbol !== symbol);
  if (venue === 'bulk') {
    const state = await bulkMasterState(account, fetcher);
    if (!state) return null;
    const { positions, openOrders } = state;
    const market = symbol + '-USD';
    if ([...positions.keys()].some(key => key !== market &&
        [symbol, market].includes(key.trim().toUpperCase()))) return null;
    const quantity = textAmount(positions.get(market)?.size ?? 0n);
    const position = Array.isArray(openOrders) && !openOrders.length && amount(quantity) ? quantity : null;
    return { position, positions, margin: state.margin };
  }
  if (venue === 'pacifica') {
    // Keep numeric tokens exact on both reads. Rounding the position down
    // can make an exact close look like a reversal.
    const snapshot = path => request(fetcher, pacApi + path + '?account=' + account, {}, new Set(['amount']));
    const complete = page => page?.success === true && Array.isArray(page.data) &&
      (page.has_more == null || page.has_more === false) && page.next_cursor == null;
    const [positions, orders] = await Promise.all([snapshot('positions'), snapshot('orders')]);
    if (!complete(positions) || !complete(orders) || orders.data.length || positions.data.some(ambiguous))
      return null;
    const leg = positions.data.filter((p) => p.symbol === symbol);
    // Positions and resting orders have distinct snapshot endpoints. Sample
    // the selected leg again to catch a change while the order query was running.
    const after = await snapshot('positions');
    if (!complete(after) || after.data.some(ambiguous)) return null;
    const latest = after.data.filter((p) => p.symbol === symbol);
    if (
      latest.length !== leg.length ||
      leg.some((p, i) => ['side', 'amount', 'updated_at'].some((k) => p[k] !== latest[i][k]))
    )
      return null;
    if (!leg.length) return '0';
    if (
      leg.length !== 1 ||
      !['bid', 'ask'].includes(leg[0].side) ||
      !amount(leg[0].amount) ||
      Number(leg[0].amount) <= 0
    )
      return null;
    return (leg[0].side === 'ask' ? '-' : '') + leg[0].amount;
  }
  if (venue === 'phoenix') {
    const state = await phoenixState(account, pdaIndex, fetcher);
    if (state.capabilities?.state !== 'active') return null;
    const matches = state.subaccounts.filter((p) => p?.subaccountIndex === subaccount);
    if (matches.length !== 1) return null;
    const [selected] = matches;
    if (
      (selected.traderPdaIndex != null && selected.traderPdaIndex !== pdaIndex) ||
      !['orders', 'splines', 'triggers'].every((k) => Array.isArray(selected[k]) && !selected[k].length) ||
      !Array.isArray(selected.positions) ||
      selected.positions.some(p => ambiguous(p) ||
        (p.traderPdaIndex != null && p.traderPdaIndex !== pdaIndex) ||
        (p.subaccountIndex != null && p.subaccountIndex !== subaccount))
    )
      return null;
    const leg = selected.positions.filter((p) => p.symbol === symbol);
    if (!leg.length) return '0';
    const [p] = leg;
    if (
      leg.length !== 1 ||
      ![
        'takeProfitTriggers',
        'stopLossTriggers',
        'conditionalTakeProfitTriggers',
        'conditionalStopLossTriggers',
      ].every((k) => Array.isArray(p[k]) && !p[k].length) ||
      !(typeof p.basePositionLots === 'string' || Number.isSafeInteger(p.basePositionLots)) ||
      !/^-?\d{1,20}$/.test(p.basePositionLots)
    )
      return null;
    const markets = await request(fetcher, 'https://perp-api.phoenix.trade/v1/view/exchange/markets');
    const source =
      Array.isArray(markets) && markets.filter((m) => m.symbol === symbol && m.marketStatus === 'active');
    if (source.length !== 1) return null;
    const places = source[0].baseLotsDecimals;
    if (!Number.isInteger(places) || places < 0 || places > 18) return null;
    const size = decimal(p.basePositionLots) / 10n ** BigInt(places);
    if (
      p.basePositionUnits != null &&
      (!amount(p.basePositionUnits) || decimal(p.basePositionUnits) !== size)
    )
      return null;
    return textAmount(size);
  }
  return null;
}

async function historyEvidence(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart, dailyBasis) {
  const posted = dailyBasis === 'posted-cashflows';
  const asOf = clock(), scan = posted ? guardPages : undefined;
  const unknown = { closes: [], cashflows: [], dailyComplete: false, closesComplete: false };
  if (venue === 'bulk') {
    const r = await loadBulkHistory(account, { fetcher, clock, dailyStart, scan });
    return {
      ...unknown,
      ...r.dailyEvidence,
      closes: r.cooldownCloses,
      closesCoveredFrom: r.closesCoveredFrom,
      closesComplete:
        r.native.coverage === 'complete' &&
        r.matched.length === r.native.positions.length &&
        (r.dailyEvidence.dailyComplete || r.confirmedHistory.events.length === r.sourceEventCount),
      coverage:
        tr('BULK 決済集計と照合した通常口座の建玉 ', 'BULK standard account positions matched to settlement records: ') +
        r.cooldownCloses.length + tr('件。', '.') +
        (r.dailyEvidence.dailyReason || tr('通常口座の全銘柄の実現損益・手数料・資金調達を集計。', 'Includes realized P&L, fees and funding across master account markets.')),
    };
  }
  if (venue === 'pacifica') {
    const { history, cashflows } = await loadPacificaHistory(account, { fetcher, withRiskEvidence: true, scan });
    for (const e of history.events) e.importSource = 'exchange';
    const { closed, open } = reconstructPositions(history);
    const evidence = posted ? postingDayEvidence(cashPostings([...closed, ...open]), dailyStart, asOf) :
      { cashflows, dailyComplete: true };
    return {
      ...evidence,
      closes: closed.map(p => ({ time: p.closedAt, pnl: p.netExact })),
      closesComplete: true,
      coverage: tr('Pacificaの全先物市場の約定と資金調達を全ページ取得し、残数量を現在建玉と照合。',
        'All Pacifica perp markets, fills and funding pages reconciled against current positions.'),
    };
  }
  if (venue === 'phoenix' || venue === 'gmtrade')
    return nativeGuardHistory(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart, dailyBasis);
  if (venue === 'jupiter') {
    const r = await loadJupiterPositionReview(account, { fetcher, now: asOf, scan });
    const rows = r.positions.filter((p) => p.verified && !r.warning);
    let evidence = jupiterDailyEvidence(r);
    if (posted && evidence.dailyComplete) {
      const receipts = evidence.cashflows.map(({ time, amount }, i) => ({
        postedAt: time, usdAmount: amount, sourceType: 'jupiter', sourceId: r.rows[i].txHash,
        idScope: r.rows[i].positionId, symbol: r.rows[i].symbol,
      }));
      evidence = postingDayEvidence(receipts, dailyStart, asOf);
    }
    return {
      ...unknown,
      ...evidence,
      closes: rows.map((p) => ({ time: p.closedAt, pnl: p.net })),
      closesComplete:
        r.scopeComplete === true &&
        !r.warning &&
        !r.unmatched &&
        rows.length === r.positions.length &&
        rows.every((p) => p.net != null),
      coverage:
        tr('Jupiter JLPのSOL・BTC・ETHを対象に、公開履歴の損益から取引・借入・清算料を控除。ネットワーク費用と外部スワップ費用は対象外。照合済み決済 ', 'Jupiter JLP SOL, BTC and ETH P&L after trading, borrowing and liquidation fees. Excludes network and external swap fees. Verified closes: ') +
        rows.length +
        tr('件。', '.'),
    };
  }
  throw Error(tr('取引所を確認してください。', 'Check the exchange.'));
}

export const guardObservationMs = 5000;

export function createGuardService({
  fetcher = (url, options) => globalThis.fetch(url, options),
  clock = Date.now,
  readHistory = historyEvidence,
  readPosition = netPosition,
} = {}) {
  const cache = new Map();
  // A partial state response can omit the selected market even though it still parses as a
  // valid snapshot. Never infer a flat position from that response.
  const read = async (url, options) => {
    const response = await fetcher(url, options);
    if (response.status === 206 || response.headers?.has('content-range')) throw Error('Incomplete exchange response');
    return response;
  };
  const scopeKey = (venue, msg) => JSON.stringify([venue, publicKey(msg.account), msg.pdaIndex ?? 0, msg.subaccount ?? 0]);
  async function guard(venue, msg) {
    const account = publicKey(msg.account);
    const pdaIndex = msg.pdaIndex ?? 0,
      subaccount = msg.subaccount ?? 0;
    if (![pdaIndex, subaccount].every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
      throw Error(tr('サブ口座の番号を確認してください。', 'Check the subaccount number.'));
    const { dailyLimit, lossThreshold, cooldownMs, timeZone, symbol = 'SOL' } = msg;
    if (!isOrderAsset(symbol))
      throw Error(tr('休止対象の銘柄を確認してください。', 'Check the market for safeguards.'));
    const posted = msg.dailyBasis === 'posted-cashflows' && !!dailyLimit;
    const closedDaily = !posted && ['gmtrade', 'phoenix'].includes(venue) && !!dailyLimit;
    if (!posted && (closedDaily ? msg.dailyBasis !== 'closed-positions' : msg.dailyBasis != null))
      throw Error(tr('日次上限の集計対象を確認してください。', 'Check the basis for the daily limit.'));
    for (const n of [dailyLimit, lossThreshold]) {
      if (n != null && n !== '' && (!amount(n) || Number(n) <= 0))
        throw Error(tr('損失額には正のUSD額を指定してください。', 'Enter a positive loss amount in USD.'));
    }
    const dailyOnly = venue === 'bulk' && msg.dailyOnly === true && !dailyLimit && !lossThreshold;
    if (venue !== 'phoenix' && (pdaIndex || subaccount))
      throw Error(tr('サブ口座の番号を確認してください。', 'Check the subaccount number.'));
    if (msg.dailyOnly && !dailyOnly)
      throw Error(tr('BULKの通常口座と照会条件を確認してください。', 'Check the BULK master account and lookup settings.'));
    if (!dailyOnly && !dailyLimit && !lossThreshold) throw Error(tr('使用する休止条件を設定してください。', 'Set a condition for pausing orders.'));
    if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs < 60000 || cooldownMs > 86400000))
      throw Error(tr('待機時間は1〜1440分です。', 'Choose a cooldown of 1 to 1,440 minutes.'));
    if (typeof timeZone !== 'string' || timeZone.length > 100)
      throw Error(tr('タイムゾーンを指定してください。', 'Specify a time zone.'));
    new Intl.DateTimeFormat('en', { timeZone });
    const scope = scopeKey(venue, msg);
    const now = clock();
    const [start, end] = venue === 'bulk' || closedDaily || posted ? dayBounds(now, timeZone) : [null, Infinity];
    const key = JSON.stringify([scope, msg.ruleRevision ?? null, msg.dailyBasis ?? null, currentLanguage(), start, end]);
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    let item = cache.get(key);
    if (!item || item.asOf > now) {
      item = { scope, venue, account, asOf: now, until: Math.min(now + 30000, end),
        reading: readHistory(venue, account, pdaIndex, subaccount, read, clock, start, msg.dailyBasis) };
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, item);
    }
    const history = await item.reading;
    const observedAt = clock();
    const observation = dailyOnly ? null : await readPosition(venue, account, read, pdaIndex, subaccount, symbol).catch(() => null);
    const isSnapshot = venue === 'bulk' && observation?.positions instanceof Map;
    const position = isSnapshot ? observation.position : observation;
    // A fill on another tab or device can change any market while history
    // is cached. Never pair a changed position with the old daily ledger.
    const positionsChanged = isSnapshot && cache.get(key) === item && history.masterState &&
      !sameMasterState(history.masterState, observation);
    if (positionsChanged) guard.invalidate(venue, msg);
    const decisionAt = clock();
    const fresh = cache.get(key) === item && decisionAt >= observedAt && observedAt >= now && decisionAt < item.until;
    const validUntil = fresh ? Math.min(dailyOnly ? Infinity : observedAt + guardObservationMs, item.until) : 0;
    const verified = fresh && history.dailyComplete && Array.isArray(history.cashflows);
    const currentFlows = (history.cashflows ?? []).filter(r => r.time >= start && r.time <= item.asOf &&
      (r.time !== item.asOf || !r.subMs));
    const knownTotal = verified && currentFlows.every(r => ['number','string'].includes(typeof r.amount) && /^-?\d{1,38}(?:\.\d{1,30})?$/.test(r.amount));
    const daily = venue === 'bulk' || posted ? {
      status: knownTotal ? 'verified' : 'unknown', timeZone, start, end, asOf: item.asOf,
      ...(posted && { basis: msg.dailyBasis }), validUntil: fresh ? item.until : 0,
      net: knownTotal ? textAmount(currentFlows.reduce((sum, row) => sum + decimal(row.amount), 0n)) : null,
      reason: knownTotal ? null : history.dailyReason || uncertainCash(),
    } : null;
    const rules = evaluateRules({
      ...history,
      ...((daily || closedDaily) && { dailyComplete: verified }),
      dailyBasis: msg.dailyBasis,
      now: decisionAt,
      dailyLimit,
      lossThreshold,
      cooldownMs,
      timeZone,
    });
    return {
      ok: true,
      account,
      symbol,
      pdaIndex,
      subaccount,
      mode: ['gmtrade', 'jupiter'].includes(venue) ? 'hedge' : 'net',
      position,
      observedAt,
      validUntil,
      ...(positionsChanged && { positionsChanged: true }),
      ...(daily && { daily }),
      rules,
      coverage: posted ? [history.coverage, history.dailyReason ?? (!verified ? uncertainCash() :
        rules[0]?.status === 'unknown' ? tr('同時刻の受払順またはUSD額を確認できません。', 'The order or USD amount of simultaneous receipts is unverified.') : '')]
        .filter(Boolean).join(' ') : closedDaily && knownTotal ? history.coverage + tr(' 本日決済の合計 ', ' Today’s closed positions: ') +
        textAmount(history.cashflows.reduce((sum, row) => sum + decimal(row.amount), 0n)) +
        tr(' USD（' + history.cashflows.length + '件）。', ' USD (' + history.cashflows.length + ').') : history.coverage,
    };
  }
  guard.invalidateVenue = venue => {
    for (const [key, item] of cache) if (item.venue === venue) cache.delete(key);
  };
  guard.invalidate = (venue, msg) => {
    const scope = scopeKey(venue, msg);
    for (const [key, item] of cache) if (item.scope === scope) cache.delete(key);
  };
  guard.invalidateAccount = (venue, account) => {
    for (const [key, item] of cache) if (item.venue === venue && item.account === account) cache.delete(key);
  };
  return guard;
}
