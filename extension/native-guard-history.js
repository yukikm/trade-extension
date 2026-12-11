import { latestReceipt } from './guard-freshness.js';
import { gmtradeOwnerPage, gmtradePositions } from './gmtrade.js';
import { gmtradeCashPostings } from './native-cash-postings.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { postingDayEvidence } from './guard-postings.js';
import { decimal, textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { phoenixGuardHistory } from './phoenix-guard-history.js';

async function gmtradeGuardHistory(account, fetcher, now, start, basis) {
  const pages = [];
  const checkFunding = globalThis.chrome?.permissions?.contains ?
    await chrome.permissions.contains({origins:['https://api.mainnet-beta.solana.com/*']}) : false;
  let before = null, pageError;
  do {
    try {
      const page = await gmtradeOwnerPage(account, { before, fetcher, checkFunding });
      pages.push(page.events);
      before = page.next;
    } catch (error) {
      if (!pages.length) throw error;
      pageError = error;
      break;
    }
  } while (before);
  // The indexer uses exclusive id_lt pagination, newest page first. Recheck
  // timestamps across page boundaries as well as the per-position trade IDs.
  const events = pages.reverse().flat();
  const positions = gmtradePositions(events);
  const closed = positions.filter(p => p.closed);
  const verified = p => p.complete && p.user === account && p.lastAt <= now && p.tradeNetExact != null &&
    p.events.every(e => e.recordId);
  const closes = closed.filter(verified).map(p => ({
    time: p.lastAt, pnl: textAmount(decimal(p.tradeNetExact) / 10n ** 12n, 18),
  }));
  let continuous = !pageError;
  const prior = new Map(), sequence = new Map();
  for (const [i, e] of events.entries()) {
    const prev = prior.get(e.position);
    if (e.time > now || (i && events[i - 1].time > e.time) || (e.afterAtoms === '0') !== (e.afterUsd === '0') ||
        (e.time >= start && prev && (prev.afterAtoms !== e.beforeAtoms || prev.afterUsd !== e.beforeUsd)))
      continuous = false;
    sequence.set(e.recordId, i);
    prior.set(e.position, e);
  }
  const coverage = tr('GMTradeの全市場の取引イベントを照合。', 'Checked GMTrade trade events across all markets. ') + gmtradeScopeNote();
  const dailyReason = tr('GMTradeの履歴に未取得ページ、未確認の建玉、または順序不整合があります。',
    'GMTrade history contains a missing page, an unverified lifecycle or inconsistent execution order.');
  const historySource = continuous ? latestReceipt(events, e => e.time, e => e.recordId) : null;
  const stateSource = historySource && { ...historySource, verified: positions.every(p => p.complete), kind: 'indexed_trade_update' };
  const result = { closes, historySource, stateSource, closesComplete: !pageError && closed.every(verified) && positions.every(p => p.complete) &&
    events.every(e => e.time <= now && (e.afterAtoms === '0') === (e.afterUsd === '0')),
    cashflows: [], dailyComplete: false, coverage, dailyReason };
  if (start == null || !continuous || positions.some(p => p.lastAt >= start && !p.complete)) return result;
  if (basis !== 'posted-cashflows') {
    const today = closed.filter(p => p.lastAt >= start);
    if (!today.every(verified)) return result;
    return { ...result, dailyComplete: true, dailyReason: undefined, cashflows: today.toReversed().map(p => ({
      time: p.lastAt, amount: p.tradeNetExact, sequence: sequence.get(p.events.at(-1).recordId),
    })) };
  }
  const receipts = [];
  for (const p of positions) {
    const native = { ...p, venue: 'gmtrade', historySource: 'indexer', events: p.events.map(e => ({ ...e, id: e.recordId })) };
    for (const row of gmtradeCashPostings(native, { allowOpen: !p.closed })) {
      receipts.push({ ...row, symbol: p.market, accountSequence: sequence.get(row.sourceId),
        ...(row.postedAt == null && { intervalStart: row.observedAt ?? p.openedAt }) });
    }
  }
  return { ...result, dailyReason: undefined, ...postingDayEvidence(receipts, start, now, {valuations:true}) };
}

export function nativeGuardHistory(venue, account, pdaIndex, subaccount, fetcher, clock, dailyStart, dailyBasis) {
  const now = clock();
  return venue === 'phoenix' ? phoenixGuardHistory(account, pdaIndex, subaccount, fetcher, now, dailyStart, dailyBasis)
    : gmtradeGuardHistory(account, fetcher, now, dailyStart, dailyBasis);
}
