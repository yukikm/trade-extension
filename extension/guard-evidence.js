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
import { loadBulkHistory } from './bulk-history.js';
import { evaluateRules } from './order-control.js';
import { reconstructPositions } from './review.js';

const bulkApi = 'https://mainnet-api1.bulk.trade/api/v1/account';
const pacApi = 'https://api.pacifica.fi/api/v1/';
const amount = (value) =>
  ['number', 'string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value));

async function netPosition(venue, account, fetcher, pdaIndex, subaccount) {
  if (venue === 'bulk') {
    const payload = await request(fetcher, bulkApi, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ type: 'fullAccount', user: account }),
    });
    const state = Array.isArray(payload) && payload.length === 1 && payload[0].fullAccount;
    if (
      state?.kind !== 'MasterEOA' ||
      !Array.isArray(state.positions) ||
      !Array.isArray(state.openOrders) ||
      state.openOrders.length ||
      state.positions.some((p) => !p || typeof p.symbol !== 'string')
    )
      return null;
    const sol = state.positions.filter((p) => p.symbol === 'SOL-USD');
    if (!sol.length) return '0';
    if (sol.length !== 1 || sol[0].iso || sol[0].isoPubkey || !amount(sol[0].size)) return null;
    return String(sol[0].size);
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

async function historyEvidence(venue, account, pdaIndex, subaccount, fetcher) {
  const unknown = { closes: [], cashflows: [], dailyComplete: false, closesComplete: false };
  if (venue === 'bulk') {
    const r = await loadBulkHistory(account, { fetcher });
    const native = reconstructPositions(r.confirmedHistory).closed.filter((p) => !p.subaccount);
    // Realized PnL on a native closed-position row spans the entire holding
    // period. It cannot be booked wholesale on the last day of that period.
    return {
      ...unknown,
      closes: native.map((p) => ({ time: p.closedAt, pnl: p.netExact })),
      closesComplete:
        r.native.coverage === 'complete' &&
        r.matched.length === r.native.positions.length &&
        r.confirmedHistory.events.length === r.sourceEventCount,
      coverage:
        tr('BULK 決済集計と照合した通常口座の建玉 ', 'BULK standard account positions matched to settlement records: ') +
        native.length +
        tr('件。日次の費用計上時刻・全期間の網羅性は未確定。', '. Daily cost timestamps and full coverage are unverified.'),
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
    if (!dailyLimit && !lossThreshold) throw Error(tr('使用する休止条件を設定してください。', 'Set a condition for pausing orders.'));
    if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs < 60000 || cooldownMs > 86400000))
      throw Error(tr('待機時間は1〜1440分です。', 'Choose a cooldown of 1 to 1,440 minutes.'));
    if (typeof timeZone !== 'string' || timeZone.length > 100)
      throw Error(tr('タイムゾーンを指定してください。', 'Specify a time zone.'));
    new Intl.DateTimeFormat('en', { timeZone });
    const scope = scopeKey(venue, msg);
    const key = JSON.stringify([scope, msg.ruleRevision ?? null, currentLanguage()]);
    const now = clock();
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    let item = cache.get(key);
    if (!item) {
      item = { scope, until: now + 30000, reading: readHistory(venue, account, pdaIndex, subaccount, fetcher) };
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, item);
    }
    const history = await item.reading;
    const observedAt = clock();
    const position = await readPosition(venue, account, fetcher, pdaIndex, subaccount).catch(() => null);
    const decisionAt = clock();
    const rules = evaluateRules({
      ...history,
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
      validUntil: cache.get(key) === item ? Math.min(observedAt + 5000, item.until) : 0,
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
