import { assessGuardFreshness, calibratedGuardTtl, guardObservationMs, guardRoutePolicies, latestReceipt } from './guard-freshness.js';
export { guardObservationMs } from './guard-freshness.js';
import { createPhoenixClock, phoenixStateDigest, digest } from './phoenix-guard-clock.js';
import { scopedMarketFetch, subscribe } from './public-market-reads.js';
import { guardOrderLot } from './order-lots.js';
import { tr, currentLanguage } from './i18n.js';
import { snapshotMarketId } from './account-snapshot.js';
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
import { confirmationLedger } from './confirmation-ledger.js';
import { evaluateRules } from './order-control.js';
import { reconstructPositions } from './review.js';

const pacApi = 'https://api.pacifica.fi/api/v1/';
const amount = (value) =>
  ['number', 'string'].includes(typeof value) && /^-?\d{1,32}(\.\d{1,18})?$/.test(String(value));

// The order set is account-wide. Bind the ordinary open-order fields that
// change on placement, partial execution, amendment and cancellation. Keep the
// fingerprint in this worker only; the tabs need just an invalidation notice.
function orderWitness(rows, fields) {
  if (!Array.isArray(rows) || rows.some(row => !row || typeof row !== 'object')) return null;
  return JSON.stringify(rows.map(row => JSON.stringify(fields.map(k => row[k] ?? null))).sort());
}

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
    return { position, positions, margin: state.margin, orderWitness: orderWitness(openOrders,
      ['orderId','symbol','side','price','originalSize','filledSize','size','status','reduceOnly','timestamp']) };
  }
  if (venue === 'pacifica') {
    // Keep numeric tokens exact on both reads. Rounding the position down
    // can make an exact close look like a reversal.
    const snapshot = path => request(fetcher, pacApi + path + '?account=' + account, {}, new Set(['amount','price','initial_amount','filled_amount','cancelled_amount']));
    const complete = page => page?.success === true && !page.error && !page.code && (page.account == null || page.account === account) &&
      Array.isArray(page.data) && page.data.every(r => r && (r.account == null || r.account === account)) &&
      (page.has_more == null || page.has_more === false) && page.next_cursor == null;
    const [positions, orders] = await Promise.all([snapshot('positions'), snapshot('orders')]);
    if (!complete(positions) || !complete(orders) || positions.data.some(ambiguous)) return null;
    const ordersSeen = orderWitness(orders.data,
      ['order_id','symbol','side','price','initial_amount','filled_amount','cancelled_amount','reduce_only','updated_at']);
    // Positions and resting orders have distinct snapshot endpoints. Sample
    // the selected leg again to catch a change while the order query was running.
    const after = await snapshot('positions');
    if (!complete(after) || after.data.some(ambiguous)) return null;
    const leg = after.data.filter(p => p.symbol === symbol);
    // The shared nonce identifies one account-wide position and order set.
    // Compare every market, including markets that this tab did not request.
    const nonce = page => (typeof page.last_order_id === 'string' || Number.isSafeInteger(page.last_order_id)) &&
      /^\d{1,20}$/.test(page.last_order_id) ? BigInt(page.last_order_id).toString() : null;
    const sequence = nonce(after);
    const joined = sequence != null && sequence === nonce(positions) && sequence === nonce(orders);
    const canonical = rows => rows.map(p => ({...p,amount:amount(p.amount) ? textAmount(decimal(p.amount)) : null}));
    const balances = canonical(after.data);
    const fields = ['symbol','side','amount','updated_at'];
    const full = orderWitness(balances,fields);
    const consistent = full === orderWitness(canonical(positions.data),fields) &&
      new Set(balances.map(p => p.symbol)).size === balances.length &&
      balances.every(p => ['bid','ask'].includes(p.side) && p.amount != null && decimal(p.amount)>0n);
    const row = latestReceipt(after.data, p => p.updated_at, () => sequence);
    const accountVersion = joined ? { sequence, sourceAt:row?.sourceAt ?? null, conflicted:!consistent,
      fingerprint:JSON.stringify([full,ordersSeen]) } : null;
    const stateSource = { sourceAt: row?.sourceAt ?? null, sequence, verified: !!row && joined && consistent &&
      after.data.every(p => Number.isSafeInteger(p.updated_at) && p.updated_at>0) };
    const position = consistent && !orders.data.length
      ? (leg.length ? (leg[0].side === 'ask' ? '-' : '') + leg[0].amount : '0') : null;
    return { position, accountVersion, stateSource, orderWitness:ordersSeen };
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

async function historyEvidence(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart, dailyBasis) {
  const posted = dailyBasis === 'posted-cashflows';
  const asOf = clock(), scan = posted ? guardPages : undefined;
  const unknown = { closes: [], cashflows: [], dailyComplete: false, closesComplete: false };
  if (venue === 'bulk') {
    const r = await loadBulkHistory(account, { fetcher, clock, dailyStart, scan });
    return {
      ...unknown,
      ...r.dailyEvidence,
      historySource: latestReceipt(r.confirmedHistory.events, e => e.time, e => e.id),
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
    const payments = history.events.filter(e => e.allocation === 'account');
    const evidence = posted ? postingDayEvidence(cashPostings([...closed, ...open], payments), dailyStart, asOf,{valuations:true}) :
      { cashflows, dailyComplete: true };
    return {
      ...evidence,
      historySource: latestReceipt(history.events, e => e.time, e => e.type + '/' + e.id),
      closes: closed.map(p => ({ time: p.closedAt, pnl: p.netExact })),
      closesComplete: true,
      coverage: tr('Pacificaの全先物市場の約定と資金調達を全ページ取得し、残数量を現在建玉と照合（1 USDC＝1 USDの仮定）。',
        'All Pacifica perp markets, fills and funding pages reconciled against current positions, assuming 1 USDC = 1 USD.'),
    };
  }
  if (venue === 'phoenix' || venue === 'gmtrade')
    return nativeGuardHistory(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart, dailyBasis);
  if (venue === 'jupiter') {
    const r = await loadJupiterPositionReview(account, { fetcher, now: asOf, scan });
    const rows = r.positions.filter((p) => p.verified && !r.warning);
    const evidence = jupiterDailyEvidence(r, dailyStart, posted, asOf);
    return {
      ...unknown,
      ...evidence,
      stateSource: r.stateSource,
      historySource: !r.warning && (r.scopeComplete || (posted && evidence.dailyComplete))
        ? latestReceipt(r.rows, e => e.time, () => null) : null,
      closes: rows.map((p) => ({ time: p.closedAt, pnl: p.net })),
      closesComplete:
        r.scopeComplete === true &&
        !r.warning &&
        !r.unmatched &&
        rows.length === r.positions.length &&
        rows.every((p) => p.net != null),
      coverage:
        tr('Jupiter JLPのトークン照合済み市場を対象に、公開履歴の損益から取引・借入・清算料を控除。ネットワーク費用と外部スワップ費用は対象外。照合済み決済 ', 'Jupiter JLP P&L for verified tokens after trading, borrowing and liquidation fees. Excludes network and external swap fees. Verified closes: ') +
        rows.length +
        tr('件。', '.'),
    };
  }
  throw Error(tr('取引所を確認してください。', 'Check the exchange.'));
}

export function createGuardService({
  fetcher = (url, options) => globalThis.fetch(url, options),
  clock = Date.now,
  session, withPhoenixWrite = (_account, _generation, write) => write(),
  readHistory = historyEvidence,
  readPosition = (...args) => netPosition(...args, clock),
  freshnessPolicies = guardRoutePolicies,
} = {}) {
  const cache = new Map();
  const invalidations = new Map(), latestRead = new Map(), sourceFloors = new Map();
  const deliveries = new WeakMap(), ordersByAccount = new Map(), pacificaVersions = new Map();
  let serial = 0;
  const accountKey = (venue, account) => JSON.stringify([venue, account]);
  const bootAt = clock();
  // Keep chain order independent of optional account tracking and history cache
  // expiry. Concurrent reads update the watermark synchronously on completion.
  const phoenixVersions = new Map(), phoenixPdas = new Map();
  const clocks = createPhoenixClock(session);
  const {validCoordinate,chainOrder} = globalThis.PerpAtlasOrderDecision;
  const phoenixKey = (account,pda,sub,symbol) => JSON.stringify([account,pda,sub,symbol]);
  function differentBalance(a,b) { return a.position !== b.position || a.step !== b.step; }
  function observePhoenix(account,pda,sub,symbol,observation,msg,clocksByPda,legDigest,historyState) {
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
    // History and the order-side read use the same native PDA snapshot.
    // Bind both to the shared clock so another tab cannot reuse a conflict.
    let historyAdvanced = false, historyConflict = false;
    if (validCoordinate(historyState)) {
      const order = floor ? chainOrder(historyState,floor) : 1;
      if (order > 0) {
        floor = {...historyState};
        historyAdvanced = true;
        historyConflict = Boolean(floor.conflicted);
      } else if (!order) {
        if (historyState.conflicted || (floor.stateDigest && floor.stateDigest !== historyState.stateDigest)) {
          historyConflict = !floor.conflicted;
          floor.conflicted = true;
        }
        floor.stateDigest ??= historyState.stateDigest;
      }
    }
    if (!validCoordinate(observation) || (floor && chainOrder(observation,floor) < 0))
      return {position:null,floor:publish(),advanced:historyAdvanced,changed:historyConflict,pdaConflicted:floor?.conflicted};
    const advanced = !floor || chainOrder(observation,floor) > 0;
    if (advanced) {
      floor = {slot:observation.slot,slotIndex:observation.slotIndex};
    }
    const legKey = JSON.stringify([sub,symbol]);
    const storedLeg = floor.legs?.[legKey];
    if (floor.conflicted || (floor.stateDigest && observation.stateDigest && floor.stateDigest !== observation.stateDigest) ||
        (storedLeg && legDigest && storedLeg.digest !== legDigest)) {
      const changed = historyConflict || !floor.conflicted;
      floor.conflicted = true;
      return {position:null,changed,pdaConflicted:true,floor:publish(),advanced:historyAdvanced};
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
    return {position:observation.position == null ? null : version.position,version,changed,floor:publish(),advanced:advanced || historyAdvanced};
  }
  // A partial state response can omit the selected market even though it still parses as a
  // valid snapshot. Never infer a flat position from that response.
  const read = async (url, options) => {
    const response = await fetcher(url, options);
    if (response.status === 206 || response.headers?.has('content-range')) throw Error('Incomplete exchange response');
    return response;
  };
  const scopeKey = (venue, msg) => JSON.stringify([venue, publicKey(msg.account), msg.pdaIndex ?? 0, msg.subaccount ?? 0]);
  async function guard(venue, msg, signal) {
    signal?.throwIfAborted();
    const account = publicKey(msg.account);
    const pdaIndex = msg.pdaIndex ?? 0,
      subaccount = msg.subaccount ?? 0;
    if (![pdaIndex, subaccount].every((n) => Number.isInteger(n) && n >= 0 && n <= 255))
      throw Error(tr('サブ口座の番号を確認してください。', 'Check the subaccount number.'));
    const { dailyLimit, lossThreshold, cooldownMs, timeZone, symbol = 'SOL' } = msg;
    if (!snapshotMarketId(venue, symbol))
      throw Error(tr('休止対象の銘柄を確認してください。', 'Check the market for safeguards.'));
    const dailyOnly = msg.dailyOnly === true && !dailyLimit && !lossThreshold;
    const basis = dailyOnly ? 'posted-cashflows' : msg.dailyBasis;
    const posted = basis === 'posted-cashflows' && (dailyOnly || !!dailyLimit);
    const closedDaily = !posted && ['gmtrade', 'phoenix'].includes(venue) && !!dailyLimit;
    if (!posted && (closedDaily ? msg.dailyBasis !== 'closed-positions' : msg.dailyBasis != null))
      throw Error(tr('日次上限の集計対象を確認してください。', 'Check the basis for the daily limit.'));
    for (const n of [dailyLimit, lossThreshold]) {
      if (n != null && n !== '' && (!amount(n) || Number(n) <= 0))
        throw Error(tr('損失額には正のUSD額を指定してください。', 'Enter a positive loss amount in USD.'));
    }
    if (venue !== 'phoenix' && (pdaIndex || subaccount))
      throw Error(tr('サブ口座の番号を確認してください。', 'Check the subaccount number.'));
    if (msg.dailyOnly && (!dailyOnly || msg.dailyBasis != null && msg.dailyBasis !== basis))
      throw Error(tr('当日損益の照会条件を確認してください。', 'Check the daily P&L lookup settings.'));
    if (!dailyOnly && !dailyLimit && !lossThreshold) throw Error(tr('使用する休止条件を設定してください。', 'Set a condition for pausing orders.'));
    if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs < 60000 || cooldownMs > 86400000))
      throw Error(tr('待機時間は1〜1440分です。', 'Choose a cooldown of 1 to 1,440 minutes.'));
    if (typeof timeZone !== 'string' || timeZone.length > 100)
      throw Error(tr('タイムゾーンを指定してください。', 'Specify a time zone.'));
    new Intl.DateTimeFormat('en', { timeZone });
    const scope = scopeKey(venue, msg);
    const now = clock();
    const legScope = JSON.stringify([scope,symbol]);
    const readToken = dailyOnly ? null : ++serial;
    if (!dailyOnly) latestRead.set(legScope, readToken);
    const [start, end] = venue === 'bulk' || closedDaily || posted ? dayBounds(now, timeZone) : [null, Infinity];
    const key = JSON.stringify([scope, msg.ruleRevision ?? null, basis ?? null, currentLanguage(), start, end]);
    for (const [k, v] of cache) if (v.until <= now) cache.delete(k);
    let item = cache.get(key);
    const sourceTtl = dailyOnly ? Infinity : calibratedGuardTtl(freshnessPolicies[venue]) ?? Infinity;
    if (!item || item.asOf > now || now >= Math.min(item.asOf,item.sourceAt ?? Infinity) + sourceTtl) {
      // History can be shared by different markets. Cancel its transport only
      // when its last reader leaves, then let a new poll start independently.
      const controller = new AbortController();
      const captured = { revision:crypto.randomUUID(), scope, venue, account, asOf:now, until:Math.min(now + 30000, end),
        controller, users:0 };
      const discard = () => { if (cache.get(key) === captured) cache.delete(key); };
      controller.signal.addEventListener('abort', discard, { once:true });
      captured.promise = readHistory(venue, account, pdaIndex, subaccount, scopedMarketFetch(read, controller.signal), clock, start, basis)
        .then(value => {
          controller.signal.throwIfAborted();
          captured.receivedAt = clock();
          captured.sourceAt = value.historySource?.sourceAt;
          return value;
        }).catch(error => { discard(); throw error; })
        .finally(() => controller.signal.removeEventListener('abort', discard));
      if (cache.size >= 32) cache.delete(cache.keys().next().value);
      cache.set(key, item = captured);
    }
    const history = await subscribe(item, signal);
    signal?.throwIfAborted();
    const observedAt = clock();
    const observation = dailyOnly ? null : await readPosition(venue, account, scopedMarketFetch(read, signal), pdaIndex, subaccount, symbol).catch(() => null);
    signal?.throwIfAborted();
    const stateReceivedAt = clock();
    const isSnapshot = venue === 'bulk' && observation?.positions instanceof Map;
    let phoenix;
    if (venue === 'phoenix' && !dailyOnly && typeof observation === 'object') {
      const legDigest = observation?.position == null ? null : await digest([observation.position, observation.orderLot?.step ?? null]);
      signal?.throwIfAborted();
      phoenix = await withPhoenixWrite(account, msg.accountGeneration, () => clocks.change(account, saved => {
        signal?.throwIfAborted();
        return cache.get(key) === item ? observePhoenix(account,pdaIndex,subaccount,symbol,observation,msg,saved,legDigest,history.balanceSnapshot) : {position:null};
      }));
      signal?.throwIfAborted();
    }
    const position = phoenix ? phoenix.position : observation && typeof observation === 'object' ? observation.position : observation;
    // A fill on another tab or device can change any market while history
    // is cached. Never pair a changed position with the old daily ledger.
    const decisionAt = clock();
    let pacificaVersion, regressed = false, contradiction = false, generationChanged = false;
    if (venue === 'pacifica' && observation?.accountVersion && cache.get(key) === item &&
        (observation.accountVersion.sourceAt ?? 0) <= stateReceivedAt) {
      const next = observation.accountVersion;
      const prior = pacificaVersions.get(scope);
      const order = prior ? BigInt(next.sequence) - BigInt(prior.sequence) : 1n;
      if (order < 0n) regressed = true;
      else if (next.conflicted || order === 0n && (prior.conflicted || prior.fingerprint !== next.fingerprint) ||
          prior?.sourceAt != null && next.sourceAt != null && next.sourceAt < prior.sourceAt) {
        // Poison this generation across every tab until the exchange supplies
        // a strictly newer consistent account state.
        contradiction = order > 0n || !prior.conflicted;
        pacificaVersions.set(scope,{...next,conflicted:true,sourceAt:Math.max(next.sourceAt ?? 0,prior?.sourceAt ?? 0)});
        regressed = true;
      } else {
        generationChanged = !!prior && order > 0n;
        pacificaVersion = order === 0n ? prior : {...next,sourceAt:next.sourceAt ?? prior?.sourceAt ?? null};
        pacificaVersions.set(scope,pacificaVersion);
      }
    }
    let ordersChanged = false;
    const previousOrders = ordersByAccount.get(scope);
    if (!regressed && typeof observation?.orderWitness === 'string' && cache.get(key) === item &&
        (!previousOrders || readToken > previousOrders.token)) {
      ordersChanged = !!previousOrders && observation.orderWitness !== previousOrders.witness;
      ordersByAccount.set(scope, { token: readToken, witness: observation.orderWitness });
    }
    const holdingsChanged = ordersChanged || phoenix?.changed ||
      (isSnapshot && cache.get(key) === item && history.masterState && !sameMasterState(history.masterState,observation));
    const positionsChanged = holdingsChanged || contradiction || generationChanged;
    // Even unchanged final quantities can conceal fills from an intervening
    // generation. Bind cached history to the generation that first verified it.
    const changedSinceHistory = (pacificaVersion && item.pacificaVersion && item.pacificaVersion !== pacificaVersion) ||
      (generationChanged && item.asOf < observation.accountVersion.sourceAt);
    if (pacificaVersion) item.pacificaVersion = pacificaVersion;
    if (holdingsChanged || contradiction || changedSinceHistory) guard.invalidate(venue,msg);
    const fresh = cache.get(key) === item && decisionAt >= observedAt && observedAt >= now && decisionAt < item.until;
    const historySource = history.historySource ? { verified: true, ...history.historySource } : null;
    let state = observation?.stateSource ?? null;
    if (venue === 'phoenix' && phoenix?.position != null && phoenix.version) {
      const coordinate = phoenix.version;
      const [slotText, indexText] = String(historySource?.sequence ?? '').split('/');
      const slot=Number(slotText), index=Number(indexText);
      const coversHistory = history.stateCoverageKnown !== false &&
        [history.latestCloseKey,history.balanceSnapshot].every(point => !point || chainOrder(coordinate,point)>=0);
      const linked = coversHistory && /^\d+$/.test(slotText) && Number.isSafeInteger(slot) && slot>0 &&
        (indexText==='*' ? coordinate.slot>slot :
          /^\d+$/.test(indexText) && Number.isSafeInteger(index) &&
          (coordinate.slot>slot || coordinate.slot===slot && coordinate.slotIndex>=index));
      state = { sequence: coordinate.slot + '/' + coordinate.slotIndex,
        sourceAt: linked ? historySource.sourceAt : null, verified: linked };
    }
    // These hedge tickets independently identify a native increase. Their
    // guard needs the proven account trigger, not a signed net-size guess.
    if (venue === 'gmtrade' || venue === 'jupiter') state = history.stateSource ?? null;
    const invalidatedAt = Math.max(bootAt, invalidations.get(scope) ?? 0, invalidations.get(accountKey(venue,account)) ?? 0,
      invalidations.get(venue) ?? 0);
    const freshness = assessGuardFreshness({ policy: freshnessPolicies[venue], ruleRevision: msg.ruleRevision,
      ruleVersion: msg.ruleVersion, history: historySource, state, startedAt: now, historyStartedAt: item.asOf,
      historyReceivedAt: item.receivedAt, stateStartedAt: observedAt, stateReceivedAt, receivedAt: decisionAt, invalidatedAt, localUntil: item.until });
    if (!fresh || !dailyOnly && (latestRead.get(legScope) !== readToken || readToken < (previousOrders?.token ?? 0))) Object.assign(freshness, { validUntil: 0, reason: 'invalidated' });
    if (regressed) Object.assign(freshness,{validUntil:0,reason:'source_regressed'});
    if (!regressed && state?.verified && Number.isSafeInteger(state.sourceAt) && state.sourceAt <= stateReceivedAt && fresh && latestRead.get(legScope) === readToken) {
      const floor = sourceFloors.get(legScope);
      const olderNonce = venue === 'pacifica' && /^\d{1,20}$/.test(state.sequence) && /^\d{1,20}$/.test(floor?.sequence) &&
        BigInt(state.sequence) < BigInt(floor.sequence);
      if (floor && (state.sourceAt < floor.sourceAt || olderNonce)) Object.assign(freshness, { validUntil: 0, reason: 'source_regressed' });
      else sourceFloors.set(legScope,state);
    }
    const validUntil = dailyOnly ? (fresh ? item.until : 0) : freshness.validUntil;
    // A current local observation describes the ticket without authorizing a stop.
    const observationValidUntil = !dailyOnly && freshness.reason === 'unmeasured_policy' && !positionsChanged
      ? Math.min(now + guardObservationMs, item.until) : 0;
    const verified = fresh && history.dailyComplete && Array.isArray(history.cashflows);
    const currentFlows = (history.cashflows ?? []).filter(r => r.time >= start && r.time <= item.asOf &&
      (r.time !== item.asOf || !r.subMs));
    const knownTotal = verified && currentFlows.every(r => ['number','string'].includes(typeof r.amount) && /^-?\d{1,38}(?:\.\d{1,30})?$/.test(r.amount));
    const daily = venue === 'bulk' || posted ? {
      status: knownTotal ? 'verified' : 'unknown', ...(knownTotal && {currency:'USD',valuations:history.valuations ?? []}), timeZone, start, end, asOf: item.asOf,
      ...((posted || venue === 'bulk') && { basis:'posted-cashflows' }), venue, account, pdaIndex, subaccount, source:history.coverage ?? venue + ' · ' + tr('当日全市場の受払', 'account-wide posted cash flows'), validUntil: fresh ? item.until : 0,
      net: knownTotal ? textAmount(currentFlows.reduce((sum, row) => sum + decimal(row.amount), 0n)) : null,
      reason: knownTotal ? null : history.dailyReason || uncertainCash(),
    } : null;
    const rules = dailyOnly ? [] : evaluateRules({
      ...history,
      ...((daily || closedDaily) && { dailyComplete: verified }),
      dailyBasis: msg.dailyBasis,
      now: decisionAt,
      dailyLimit,
      lossThreshold,
      cooldownMs,
      timeZone,
    });
    const result = {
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
      observationValidUntil,
      freshness,
      validUntil,
      ...(fresh && !dailyOnly && {guardLedger:confirmationLedger({
        revision:item.revision,venue,account,pdaIndex,subaccount,symbol,
        history:{...history,...((daily || closedDaily) && {dailyComplete:verified})},
        settings:{dailyLimit,lossThreshold,cooldownMs,timeZone,
          ...(msg.dailyBasis && {dailyBasis:msg.dailyBasis}),ruleRevision:msg.ruleRevision ?? null},
        readAt:item.asOf,checkedAt:decisionAt,validUntil,
      })}),
      ...(positionsChanged && { positionsChanged: true }),
      ...(daily && { daily }),
      rules,
      coverage: posted ? [history.coverage, history.dailyReason ?? (!verified ? uncertainCash() :
        rules[0]?.status === 'unknown' ? tr('同時刻の受払順またはUSD額を確認できません。', 'The order or USD amount of simultaneous receipts is unverified.') : '')]
        .filter(Boolean).join(' ') : closedDaily && knownTotal ? history.coverage + tr(' 本日決済の合計 ', ' Today’s closed positions: ') +
        textAmount(history.cashflows.reduce((sum, row) => sum + decimal(row.amount), 0n)) +
        tr(' USD（' + history.cashflows.length + '件）。', ' USD (' + history.cashflows.length + ').') : history.coverage,
    };
    deliveries.set(result, { legScope, readToken, key, item, scope, pacificaVersion, signal });
    return result;
  }
  guard.deliveryIsCurrent = result => {
    const x = deliveries.get(result);
    return !!x && !x.signal?.aborted && (x.readToken == null || latestRead.get(x.legScope) === x.readToken) && cache.get(x.key) === x.item &&
      (!x.pacificaVersion || !x.pacificaVersion.conflicted && pacificaVersions.get(x.scope)===x.pacificaVersion);
  };
  guard.positionIsCurrent = evidence => {
    if (!evidence.positionVersion) return true;
    const key = phoenixKey(evidence.account,evidence.pdaIndex,evidence.subaccount,evidence.symbol);
    const floor = phoenixPdas.get(JSON.stringify([evidence.account,evidence.pdaIndex]));
    return floor && !floor.conflicted && !chainOrder(floor,evidence.positionVersion) && phoenixVersions.get(key) === evidence.positionVersion;
  };
  guard.invalidateVenue = venue => {
    invalidations.set(venue, clock());
    for (const [key, item] of cache) if (item.venue === venue) cache.delete(key);
  };
  guard.invalidate = (venue, msg) => {
    const scope = scopeKey(venue, msg);
    invalidations.set(scope, clock());
    for (const [key, item] of cache) if (item.scope === scope) cache.delete(key);
  };
  guard.invalidateAccount = (venue, account, {forgetPosition = true} = {}) => {
    invalidations.set(accountKey(venue,account), clock());
    for (const [key, item] of cache) if (item.venue === venue && item.account === account) {
      invalidations.set(item.scope, clock());
      cache.delete(key);
    }
    if (forgetPosition) {
      for (const k of pacificaVersions.keys()) {
        const [v,a]=JSON.parse(k);
        if (v===venue && a===account) pacificaVersions.delete(k);
      }
      for (const k of ordersByAccount.keys()) {
        const [v, a] = JSON.parse(k);
        if (v === venue && a === account) ordersByAccount.delete(k);
      }
      for (const k of sourceFloors.keys()) {
        const [v, a] = JSON.parse(JSON.parse(k)[0]);
        if (v === venue && a === account) sourceFloors.delete(k);
      }
    }
    if (forgetPosition && venue === 'phoenix') {
      for (const versions of [phoenixVersions,phoenixPdas])
        for (const key of versions.keys()) if (JSON.parse(key)[0] === account) versions.delete(key);
      return clocks.forget(account);
    }
  };
  return guard;
}
