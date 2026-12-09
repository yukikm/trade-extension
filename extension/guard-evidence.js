import { tr, currentLanguage } from './i18n.js';
import {
  publicKey,
  request,
  loadPacificaHistory,
  loadPhoenixPositions,
  loadJupiterPositionReview,
  phoenixState,
} from './account.js';
import { decimal, textAmount } from './decimal.js';
import { jupiterDailyEvidence } from './jupiter-history.js';
import { bulkMasterState, loadBulkHistory } from './bulk-history.js';
import { sameMasterState } from './bulk-daily.js';
import { dayBounds } from './daily-pnl.js';
import { evaluateRules } from './order-control.js';
import { reconstructPositions } from './review.js';

const pacApi = 'https://api.pacifica.fi/api/v1/';
const amount = (value) =>
  ['number', 'string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value));

async function netPosition(venue, account, fetcher, pdaIndex, subaccount) {
  if (venue === 'bulk') {
    const state = await bulkMasterState(account, fetcher);
    if (!state) return null;
    const { positions, openOrders } = state;
    const quantity = textAmount(positions.get('SOL-USD')?.size ?? 0n);
    const position = Array.isArray(openOrders) && !openOrders.length && amount(quantity) ? quantity : null;
    return { position, positions, margin: state.margin };
  }
  if (venue === 'pacifica') {
    const [positions, orders] = await Promise.all(
      ['positions', 'orders'].map((path) => request(fetcher, pacApi + path + '?account=' + account))
    );
    if (
      positions.success !== true ||
      orders.success !== true ||
      !Array.isArray(positions.data) ||
      !Array.isArray(orders.data) ||
      orders.data.length ||
      positions.data.some((p) => !p || typeof p.symbol !== 'string')
    )
      return null;
    const sol = positions.data.filter((p) => p.symbol === 'SOL');
    // Positions and resting orders have distinct snapshot endpoints. Sample
    // the SOL leg again to catch a change while the order query was running.
    const after = await request(fetcher, pacApi + 'positions?account=' + account);
    if (
      after.success !== true ||
      !Array.isArray(after.data) ||
      after.data.some((p) => !p || typeof p.symbol !== 'string')
    )
      return null;
    const latest = after.data.filter((p) => p.symbol === 'SOL');
    if (
      latest.length !== sol.length ||
      sol.some((p, i) => ['side', 'amount', 'updated_at'].some((k) => p[k] !== latest[i][k]))
    )
      return null;
    if (!sol.length) return '0';
    if (
      sol.length !== 1 ||
      !['bid', 'ask'].includes(sol[0].side) ||
      !amount(sol[0].amount) ||
      Number(sol[0].amount) <= 0
    )
      return null;
    return (sol[0].side === 'ask' ? '-' : '') + sol[0].amount;
  }
  if (venue === 'phoenix') {
    const state = await phoenixState(account, pdaIndex, fetcher);
    if (state.capabilities?.state !== 'active') return null;
    const matches = state.subaccounts.filter((p) => p?.subaccountIndex === subaccount);
    if (matches.length !== 1) return null;
    const [selected] = matches;
    if (
      !['orders', 'splines', 'triggers'].every((k) => Array.isArray(selected[k]) && !selected[k].length) ||
      !Array.isArray(selected.positions) ||
      selected.positions.some((p) => !p || typeof p.symbol !== 'string')
    )
      return null;
    const sol = selected.positions.filter((p) => p.symbol === 'SOL');
    if (!sol.length) return '0';
    const [p] = sol;
    if (
      sol.length !== 1 ||
      ![
        'takeProfitTriggers',
        'stopLossTriggers',
        'conditionalTakeProfitTriggers',
        'conditionalStopLossTriggers',
      ].every((k) => Array.isArray(p[k]) && !p[k].length) ||
      !/^-?\d{1,20}$/.test(p.basePositionLots)
    )
      return null;
    const markets = await request(fetcher, 'https://perp-api.phoenix.trade/v1/view/exchange/markets');
    const source =
      Array.isArray(markets) && markets.filter((m) => m.symbol === 'SOL' && m.marketStatus === 'active');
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

async function historyEvidence(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart) {
  const unknown = { closes: [], cashflows: [], dailyComplete: false, closesComplete: false };
  if (venue === 'bulk') {
    const r = await loadBulkHistory(account, { fetcher, clock, dailyStart });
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
    const { history, cashflows } = await loadPacificaHistory(account, { fetcher, withRiskEvidence: true });
    const { closed } = reconstructPositions(history);
    return {
      ...unknown,
      closes: closed.map((p) => ({ time: p.closedAt, pnl: p.netExact })),
      cashflows,
      dailyComplete: true,
      closesComplete: true,
      coverage: tr('Pacificaの先物約定と資金調達を全ページ取得し、残数量を現在建玉と照合。', 'All Pacifica perp fills and funding pages loaded. Remaining size matches the current position.'),
    };
  }
  if (venue === 'phoenix') {
    const rows = await loadPhoenixPositions(account, pdaIndex, { fetcher });
    const selected = rows.filter((row) => row.subaccount === subaccount);
    return {
      ...unknown,
      closes: selected.map((row) => ({ time: row.closed, pnl: row.net })),
      closesComplete: selected.every((row) => row.complete),
      coverage: tr('Phoenixの選択サブ口座の決済集計を使用（1 USDC＝1 USDの仮定）。日次の計上時刻は未確定。', 'Using closed positions for the selected Phoenix subaccount at 1 USDC = 1 USD. Daily posting times are unconfirmed.'),
    };
  }
  if (venue === 'jupiter') {
    const r = await loadJupiterPositionReview(account, { fetcher });
    const rows = r.positions.filter((p) => p.verified && !r.warning);
    return {
      ...unknown,
      ...jupiterDailyEvidence(r),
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
  return { ...unknown, coverage: tr('GMTradeのイベントだけでは全費用を含む決済損益を確認できません。', 'GMTrade events alone do not verify realized P&L after all costs.') };
}

export function createGuardService({
  fetcher = fetch,
  clock = Date.now,
  readHistory = historyEvidence,
  readPosition = netPosition,
} = {}) {
  const cache = new Map();
  const scopeKey = (venue, msg) => JSON.stringify([venue, publicKey(msg.account), msg.pdaIndex ?? 0, msg.subaccount ?? 0]);
  async function guard(venue, msg) {
    const account = publicKey(msg.account);
    const pdaIndex = msg.pdaIndex ?? 0,
      subaccount = msg.subaccount ?? 0;
    if (![pdaIndex, subaccount].every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
      throw Error(tr('サブ口座の番号を確認してください。', 'Check the subaccount number.'));
    const { dailyLimit, lossThreshold, cooldownMs, timeZone } = msg;
    for (const n of [dailyLimit, lossThreshold]) {
      if (n != null && n !== '' && (!amount(n) || Number(n) <= 0))
        throw Error(tr('損失額には正のUSD額を指定してください。', 'Enter a positive loss amount in USD.'));
    }
    const dailyOnly = venue === 'bulk' && msg.dailyOnly === true && !dailyLimit && !lossThreshold;
    if ((venue === 'bulk' && (pdaIndex || subaccount)) || (msg.dailyOnly && !dailyOnly))
      throw Error(tr('BULKの通常口座と照会条件を確認してください。', 'Check the BULK master account and lookup settings.'));
    if (!dailyOnly && !dailyLimit && !lossThreshold) throw Error(tr('使用する休止条件を設定してください。', 'Set a condition for pausing orders.'));
    if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs < 60000 || cooldownMs > 86400000))
      throw Error(tr('待機時間は1〜1440分です。', 'Choose a cooldown of 1 to 1,440 minutes.'));
    if (typeof timeZone !== 'string' || timeZone.length > 100)
      throw Error(tr('タイムゾーンを指定してください。', 'Specify a time zone.'));
    new Intl.DateTimeFormat('en', { timeZone });
    const scope = scopeKey(venue, msg);
    const now = clock();
    const [start, end] = venue === 'bulk' ? dayBounds(now, timeZone) : [null, Infinity];
    const key = JSON.stringify([scope, msg.ruleRevision ?? null, currentLanguage(), start, end]);
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    let item = cache.get(key);
    if (!item || item.asOf > now) {
      item = { scope, asOf: now, until: Math.min(now + 30000, end),
        reading: readHistory(venue, account, pdaIndex, subaccount, fetcher, clock, start) };
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, item);
    }
    const history = await item.reading;
    const observedAt = clock();
    const observation = dailyOnly ? null : await readPosition(venue, account, fetcher, pdaIndex, subaccount).catch(() => null);
    const isSnapshot = venue === 'bulk' && observation?.positions instanceof Map;
    const position = isSnapshot ? observation.position : observation;
    // A fill on another tab or device can change any market while history
    // is cached. Never pair a changed position with the old daily ledger.
    const positionsChanged = isSnapshot && cache.get(key) === item && history.masterState &&
      !sameMasterState(history.masterState, observation);
    if (positionsChanged) guard.invalidate(venue, msg);
    const decisionAt = clock();
    const fresh = cache.get(key) === item && decisionAt >= observedAt && observedAt >= now && decisionAt < item.until;
    const validUntil = fresh ? Math.min(dailyOnly ? Infinity : observedAt + 5000, item.until) : 0;
    const verified = fresh && history.dailyComplete && Array.isArray(history.cashflows);
    const daily = venue === 'bulk' ? {
      status: verified ? 'verified' : 'unknown', timeZone, start, end, asOf: item.asOf,
      validUntil: fresh ? item.until : 0,
      net: verified ? textAmount(history.cashflows.reduce((sum, row) => sum + decimal(row.amount), 0n)) : null,
      reason: verified ? null : history.dailyReason || tr('当日損益を再確認しています。', 'Rechecking daily P&L.'),
    } : null;
    const rules = evaluateRules({
      ...history,
      ...(daily && { dailyComplete: verified }),
      now: decisionAt,
      dailyLimit,
      lossThreshold,
      cooldownMs,
      timeZone,
    });
    return {
      ok: true,
      account,
      pdaIndex,
      subaccount,
      mode: ['gmtrade', 'jupiter'].includes(venue) ? 'hedge' : 'net',
      position,
      observedAt,
      validUntil,
      ...(positionsChanged && { positionsChanged: true }),
      ...(daily && { daily }),
      rules,
      coverage: history.coverage,
    };
  }
  guard.invalidate = (venue, msg) => {
    const scope = scopeKey(venue, msg);
    for (const [key, item] of cache) if (item.scope === scope) cache.delete(key);
  };
  return guard;
}
