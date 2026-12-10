import { createPhoenixClock, phoenixStateDigest, digest } from './phoenix-guard-clock.js';
import { guardOrderLot } from './order-lots.js';
import { tr, currentLanguage } from './i18n.js';
import { isOrderAsset } from './markets.js';
import {
  publicKey,
  request,
  loadPacificaHistory,
  loadPhoenixPositions,
  loadJupiterPositionReview,
  phoenixState,
} from './account.js';
import { decimal, textAmount } from './decimal.js';
import { gmtradeOwnerPage, gmtradePositions } from './gmtrade.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { phoenixImport } from './phoenix-import.js';
import { jupiterDailyEvidence } from './jupiter-history.js';
import { bulkMasterState, loadBulkHistory } from './bulk-history.js';
import { sameMasterState } from './bulk-daily.js';
import { dayBounds } from './daily-pnl.js';
import { evaluateRules } from './order-control.js';
import { reconstructPositions } from './review.js';

const pacApi = 'https://api.pacifica.fi/api/v1/';
const amount = (value) =>
  ['number', 'string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value));

async function netPosition(venue, account, fetcher, pdaIndex, subaccount, symbol, clock) {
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
    const unknown = {slot:state.slot,slotIndex:state.slotIndex,position:null,stateDigest:await phoenixStateDigest(state,pdaIndex)};
    if (state.capabilities?.state !== 'active') return unknown;
    const matches = state.subaccounts.filter((p) => p?.subaccountIndex === subaccount);
    if (matches.length !== 1) return unknown;
    const [selected] = matches;
    if (
      (selected.traderPdaIndex != null && selected.traderPdaIndex !== pdaIndex) ||
      !['orders', 'splines', 'triggers'].every((k) => Array.isArray(selected[k]) && !selected[k].length) ||
      !Array.isArray(selected.positions) ||
      selected.positions.some(p => ambiguous(p) ||
        (p.traderPdaIndex != null && p.traderPdaIndex !== pdaIndex) ||
        (p.subaccountIndex != null && p.subaccountIndex !== subaccount))
    )
      return unknown;
    const leg = selected.positions.filter((p) => p.symbol === symbol);
    if (!leg.length) return {...unknown,position:'0'};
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
      return unknown;
    // One exact metadata observation determines both the held base amount and
    // the rounded native order for this snapshot. Never mix two market revisions.
    const lot = await guardOrderLot({venue,symbol,marketId:symbol,fetcher,now:clock(),fresh:true});
    if (!lot || lot.validUntil <= clock()) return unknown;
    const size = BigInt(p.basePositionLots) * decimal(lot.step);
    if (p.basePositionUnits != null && (!amount(p.basePositionUnits) || decimal(p.basePositionUnits) !== size)) return unknown;
    return {...unknown,position:textAmount(size),orderLot:lot};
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
    const now = clock();
    const rows = await loadPhoenixPositions(account, pdaIndex, { fetcher });
    // No cooldown can exceed 24 hours. Check each recent loss against the
    // underlying fills, bounded to avoid unbounded API fan-out on busy accounts.
    // loadPhoenixPositions is newest first, including sub-ms and trade keys.
    const selected = rows.filter(row => row.subaccount === subaccount &&
      row.closed >= Math.min(now - 86400000, dailyStart ?? Infinity));
    const observed = row => row.closed + Number(!!row.closedAfterMs) <= now;
    const losses = selected.filter(row => row.closed >= now - 86400000 && row.complete && observed(row) && decimal(row.net) < 0n);
    // Verify profitable closes too. A missing winner can cause a false stop.
    // Keep the independent cooldown available when a day exceeds the budget.
    const today = dailyStart == null ? [] : selected.filter(row => row.closed >= dailyStart);
    const targets = new Set(losses.slice(0, 20));
    if (today.length <= 20) for (const row of today) if (row.complete && observed(row)) targets.add(row);
    const { positions } = await phoenixImport(account, pdaIndex, [...targets], { fetcher, liveCooldown:true });
    const byId = new Map(positions.map(p => [p.nativeId, p]));
    const verified = row => row.complete && observed(row) && byId.has(row.id) &&
      decimal(row.gross) - decimal(row.totalFees) + decimal(row.funding) === decimal(row.net);
    const dailyComplete = dailyStart != null && today.length <= 20 && today.every(verified);
    return {
      ...unknown,
      dailyComplete,
      cashflows: dailyComplete ? today.toReversed().map((row, i, ordered) => {
        const position = byId.get(row.id), prior = ordered[i - 1];
        // Do not turn identical native coordinates into an arbitrary sequence.
        const tied = prior && prior.closed === row.closed && prior.closedSubMs === row.closedSubMs &&
          byId.get(prior.id).events.at(-1).id === position.events.at(-1).id;
        return { time:row.closed, amount:position.netExact, sequence:tied ? null : i };
      }) : [],
      closes: positions.map(row => ({ time: row.closedAt + Number(!!row.closedAfterMs), pnl: row.netExact })),
      closesComplete: losses.length <= 20 && losses.every(verified) && selected.every(row => row.complete && observed(row) &&
        decimal(row.gross) - decimal(row.totalFees) + decimal(row.funding) === decimal(row.net)),
      coverage: tr('Phoenixの指定サブ口座で過去24時間の損失決済を直近20件まで約定と照合（1 USDC＝1 USDと仮定）。',
        'Checked up to 20 recent losing closes against fills in the selected Phoenix subaccount over 24 hours, assuming 1 USDC = 1 USD.') +
        (dailyStart == null ? '' : tr(' 日次判定は当日決済の全件を照合できる場合のみ（最大20件）。',
          ' The daily rule requires all closes today to match, up to 20.')),
    };
  }
  if (venue === 'gmtrade') {
    const now = clock();
    const { events, next } = await gmtradeOwnerPage(account, { fetcher });
    const positions = gmtradePositions(events);
    const closed = positions.filter(p => p.closed);
    // Use only a contiguous, verified lifecycle from the indexer, never a
    // user-supplied file or partial closing leg. The rule threshold is limited
    // to 18 places. Truncation toward zero preserves the loss >= comparison.
    const verified = p => p.complete && p.user === account && p.lastAt <= now && p.tradeNetExact != null &&
      p.events.every(e => e.recordId);
    const closes = closed.filter(verified).map(p => ({
        time:p.lastAt, pnl:textAmount(decimal(p.tradeNetExact) / 10n ** 12n, 18),
      }));
    const today = dailyStart == null ? [] : closed.filter(p => p.lastAt >= dailyStart);
    // A page boundary is safe only when it precedes the day and every close
    // in the window can be reconstructed from its opening event.
    const coherent = e => e.time <= now && (e.afterAtoms === '0') === (e.afterUsd === '0');
    const lastByPosition = new Map();
    const dailyComplete = dailyStart != null && (!next || events[0]?.time < dailyStart) &&
      events.every((e, i) => {
        if (!coherent(e) || (i && events[i - 1].time > e.time)) return false;
        const prior = lastByPosition.get(e.position);
        lastByPosition.set(e.position, e);
        // Reusing a position address starts a new lifecycle. If its prior
        // balance never went flat, a missing close could belong to today.
        return e.time < dailyStart || !prior ||
          (prior.afterAtoms === e.beforeAtoms && prior.afterUsd === e.beforeUsd);
      }) &&
      today.every(verified) && positions.every(p => p.lastAt < dailyStart || p.complete);
    return {
      ...unknown, closes,
      dailyComplete,
      // gmtradePositions uses descending indexer IDs for same-second closes.
      cashflows: dailyComplete ? today.toReversed().map((p, sequence) =>
        ({ time:p.lastAt, amount:p.tradeNetExact, sequence })) : [],
      closesComplete: !next && closes.length === closed.length && positions.every(p => p.complete) &&
        events.every(coherent),
      coverage: tr('GMTradeインデクサーの直近100イベントで照合したSOL・BTC・ETHの決済 ', 'Verified SOL, BTC and ETH closes in the latest 100 GMTrade indexer events: ') +
        closes.length + tr('件。', '. ') + gmtradeScopeNote(),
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
  throw Error(tr('取引所を確認してください。', 'Check the exchange.'));
}

export const guardObservationMs = 5000;

export function createGuardService({
  fetcher = (url, options) => globalThis.fetch(url, options),
  clock = Date.now,
  session, withPhoenixWrite = (_account, _generation, write) => write(),
  readHistory = historyEvidence,
  readPosition = (...args) => netPosition(...args, clock),
} = {}) {
  const cache = new Map();
  // Keep chain order independent of optional account tracking and history cache
  // expiry. Concurrent reads update the watermark synchronously on completion.
  const phoenixVersions = new Map(), phoenixPdas = new Map();
  const clocks = createPhoenixClock(session);
  const {validCoordinate,chainOrder} = globalThis.PerpAtlasOrderDecision;
  const phoenixKey = (account,pda,sub,symbol) => JSON.stringify([account,pda,sub,symbol]);
  function differentBalance(a,b) { return a.position !== b.position || a.step !== b.step; }
  function observePhoenix(account,pda,sub,symbol,observation,msg,clocksByPda,legDigest) {
    const scope = phoenixKey(account,pda,sub,symbol), pdaKey = JSON.stringify([account,pda]);
    const previous = msg.previousPosition;
    let floor = clocksByPda[pda];
    const publish = () => {
      if (floor) { clocksByPda[pda] = floor; phoenixPdas.set(pdaKey,floor); }
      return floor && {slot:floor.slot,slotIndex:floor.slotIndex,...(floor.conflicted && {conflicted:true})};
    };
    for (const point of [msg.previousPda,previous]) {
      if (validCoordinate(point) && (!floor || chainOrder(point,floor) > 0)) {
        floor = {slot:point.slot,slotIndex:point.slotIndex};
      }
    }
    if (validCoordinate(msg.previousPda) && msg.previousPda.conflicted && !chainOrder(msg.previousPda,floor)) floor.conflicted = true;
    let prior = phoenixVersions.get(scope);
    // An opted-in tab carries its last coordinate across MV3 worker suspension.
    if (validCoordinate(previous)) {
      if (!prior || chainOrder(previous,prior) > 0) prior = previous;
      else if (!chainOrder(previous,prior) && (previous.conflicted ||
          (prior.position != null && previous.position != null && differentBalance(previous,prior)))) {
        prior = {...prior,position:null,step:null,conflicted:true};
      }
      phoenixVersions.set(scope,prior);
    }
    if (!validCoordinate(observation) || (floor && chainOrder(observation,floor) < 0)) return {position:null,floor:publish()};
    const advanced = !floor || chainOrder(observation,floor) > 0;
    if (advanced) {
      floor = {slot:observation.slot,slotIndex:observation.slotIndex};
    }
    const legKey = JSON.stringify([sub,symbol]);
    const storedLeg = floor.legs?.[legKey];
    if (floor.conflicted || (floor.stateDigest && observation.stateDigest && floor.stateDigest !== observation.stateDigest) ||
        (storedLeg && legDigest && storedLeg.digest !== legDigest)) {
      const changed = !floor.conflicted;
      floor.conflicted = true;
      return {position:null,changed,pdaConflicted:true,floor:publish()};
    }
    if (observation.stateDigest) floor.stateDigest = observation.stateDigest;
    const version = {slot:observation.slot,slotIndex:observation.slotIndex,position:observation.position,
      step:observation.orderLot?.step ?? null};
    const changed = prior?.position != null && differentBalance(version,prior);
    if (prior && !chainOrder(version,prior)) {
      if (prior.conflicted || (changed && version.position != null)) {
        Object.assign(version,{position:null,step:null,conflicted:true});
      } else if (version.position == null) {
        // A missing market response cannot replace the last verified state.
        Object.assign(version,{position:prior.position,step:prior.step});
      }
    }
    if (version.position != null) {
      version.witness = storedLeg?.witness ?? (prior?.witness && !chainOrder(version,prior) && !differentBalance(version,prior)
        ? prior.witness : crypto.randomUUID());
      if (legDigest) (floor.legs ??= {})[legKey] = {digest:legDigest,witness:version.witness};
    }
    phoenixVersions.set(scope,version);
    return {position:observation.position == null ? null : version.position,version,changed,floor:publish(),advanced};
  }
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
    const closedDaily = ['gmtrade', 'phoenix'].includes(venue) && !!dailyLimit;
    if (closedDaily ? msg.dailyBasis !== 'closed-positions' : msg.dailyBasis != null)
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
    const [start, end] = venue === 'bulk' || closedDaily ? dayBounds(now, timeZone) : [null, Infinity];
    const key = JSON.stringify([scope, msg.ruleRevision ?? null, currentLanguage(), start, end]);
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    let item = cache.get(key);
    if (!item || item.asOf > now) {
      item = { scope, venue, account, asOf: now, until: Math.min(now + 30000, end),
        reading: readHistory(venue, account, pdaIndex, subaccount, read, clock, start) };
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, item);
    }
    const history = await item.reading;
    const observedAt = clock();
    const observation = dailyOnly ? null : await readPosition(venue, account, read, pdaIndex, subaccount, symbol).catch(() => null);
    const isSnapshot = venue === 'bulk' && observation?.positions instanceof Map;
    let phoenix;
    if (venue === 'phoenix' && typeof observation === 'object') {
      const legDigest = observation?.position == null ? null : await digest([observation.position, observation.orderLot?.step ?? null]);
      phoenix = await withPhoenixWrite(account, msg.accountGeneration, () => clocks.change(account, saved =>
        cache.get(key) === item ? observePhoenix(account,pdaIndex,subaccount,symbol,observation,msg,saved,legDigest) : {position:null}));
    }
    const position = phoenix ? phoenix.position : isSnapshot ? observation.position : observation;
    // A fill on another tab or device can change any market while history
    // is cached. Never pair a changed position with the old daily ledger.
    const positionsChanged = phoenix?.changed || isSnapshot && cache.get(key) === item && history.masterState &&
      !sameMasterState(history.masterState, observation);
    if (positionsChanged) guard.invalidate(venue, msg);
    const decisionAt = clock();
    const fresh = cache.get(key) === item && decisionAt >= observedAt && observedAt >= now && decisionAt < item.until;
    const validUntil = fresh ? Math.min(dailyOnly ? Infinity : observedAt + guardObservationMs, item.until) : 0;
    const verified = fresh && history.dailyComplete && Array.isArray(history.cashflows);
    const daily = venue === 'bulk' ? {
      status: verified ? 'verified' : 'unknown', timeZone, start, end, asOf: item.asOf,
      validUntil: fresh ? item.until : 0,
      net: verified ? textAmount(history.cashflows.reduce((sum, row) => sum + decimal(row.amount), 0n)) : null,
      reason: verified ? null : history.dailyReason || tr('当日損益を再確認しています。', 'Rechecking daily P&L.'),
    } : null;
    const rules = evaluateRules({
      ...history,
      ...((daily || closedDaily) && { dailyComplete: verified }),
      ...(closedDaily && { dailyBasis: 'closed-positions' }),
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
      ...(phoenix?.floor && {pdaCoordinate:phoenix.floor}),
      ...(phoenix?.pdaConflicted && {pdaConflicted:true}),
      ...(phoenix?.advanced && {pdaAdvanced:true}),
      ...(phoenix?.version && {positionVersion:phoenix.version}),
      ...(phoenix?.position != null && observation?.orderLot && {orderLot:observation.orderLot}),
      observedAt,
      validUntil,
      ...(positionsChanged && { positionsChanged: true }),
      ...(daily && { daily }),
      rules,
      coverage: closedDaily && verified ? history.coverage + tr(' 本日決済の合計 ', ' Today’s closed positions: ') +
        textAmount(history.cashflows.reduce((sum, row) => sum + decimal(row.amount), 0n)) +
        tr(' USD（' + history.cashflows.length + '件）。', ' USD (' + history.cashflows.length + ').') : history.coverage,
    };
  }
  guard.positionIsCurrent = evidence => {
    if (!evidence.positionVersion) return true;
    const key = phoenixKey(evidence.account,evidence.pdaIndex,evidence.subaccount,evidence.symbol);
    const floor = phoenixPdas.get(JSON.stringify([evidence.account,evidence.pdaIndex]));
    return floor && !floor.conflicted && !chainOrder(floor,evidence.positionVersion) && phoenixVersions.get(key) === evidence.positionVersion;
  };
  guard.invalidateVenue = venue => {
    for (const [key, item] of cache) if (item.venue === venue) cache.delete(key);
  };
  guard.invalidate = (venue, msg) => {
    const scope = scopeKey(venue, msg);
    for (const [key, item] of cache) if (item.scope === scope) cache.delete(key);
  };
  guard.invalidateAccount = (venue, account, {forgetPosition = true} = {}) => {
    for (const [key, item] of cache) if (item.venue === venue && item.account === account) cache.delete(key);
    if (forgetPosition && venue === 'phoenix') {
      for (const versions of [phoenixVersions,phoenixPdas])
        for (const key of versions.keys()) if (JSON.parse(key)[0] === account) versions.delete(key);
      return clocks.forget(account);
    }
  };
  return guard;
}
