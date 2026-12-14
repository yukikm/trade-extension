import { confirmAction } from './confirm-action.js';
import { enableTradeRows, mountAutoReview, tradeButton } from './auto-review.js';
import { mountFundamentals } from './fundamentals-page.js';
import { positionContexts } from './fundamentals-position.js';
import { isBulkMarket } from './bulk-history.js';
import { updateBulkGaps, bulkGapPanel } from './bulk-gaps.js';
import { costDetails } from './historical-cost-ui.js';
import { fileImportFences, checkFileImport } from './account-erasure.js';
import { tr } from './i18n.js';
import {
  closedBy,
  demoHistory,
  demoOrderPlan,
  parseHistory,
  sourceEventKey,
  reconstructPositions,
  unallocatedReceipts,
  previousOutcomes,
  summarizePositions,
} from './review.js';
import { savedPlanEvidence } from './plan-evidence-ui.js';
import { allPlans, getPlan } from './storage.js';
import { changeBulkLink, orderSummary, reconcileBulkPlans, updateBulkOrders } from './bulk-plan-match.js';
import { receiptTerms } from './cash-terms.js';
import { compareExecution } from './plan-review.js';
import { planGap } from './review-explanations.js';
import { closeReviewChat, mountReviewChat, registerReviewChat } from './review-chat.js';
export { readReviewChat } from './review-chat.js';
import { bindExplanationHistory, mountExplanation } from './explanation-ui.js';
import { createLossReview } from './loss-comparison-ui.js';
import { referenceId, withNativeReferences } from './native-plan-link.js';
import { applyJupiterReceipts, jupiterReceiptConflicts } from './jupiter-match.js';
import { applyVerifiedPlans } from './verified-references.js';
import { orderIndex, orderKey, indexPlanFills, retainOrderLinks, applyOrderLinks, eligiblePlans, confirmPlanOrder } from './plan-link.js';
import { phoenixAssumption } from './market.js';
import { button, choice, el, table } from './review-elements.js';
import { fillTimeline } from './fill-timeline.js';
import { exitBasis } from './exit-reference.js';
import { createExitMarkets, loadExitDays, missingExitDays } from './exit-markets.js';
import { createExitComparison } from './exit-comparison-ui.js';
import { createGmtradeBehavior } from './gmtrade-behavior-ui.js';
import { reviewBreakdown } from './review-breakdown-ui.js';
import { behaviorReview } from './behavior-review.js';
import { createStreakComparison } from './streaks-ui.js';
import { confirmationPlans } from './confirmed-replay.js';
import { createConfirmedReplay } from './confirmed-replay-ui.js';
import { createGuardReplay } from './guard-replay-ui.js';
import { replayExit } from './exit-replay.js';
import { gapLabel, missingTimes } from './market-coverage.js';
import { reviewSpotWindows, backfillReviewSpot, reviewSpotCache } from './review-spot.js';
import { spotReferenceAsset } from './review-markets.js';
import { reviewAmounts, reviewUsd } from './review-money.js';
import { formatVolumeRatio } from './spot-regime.js';
import { savedSimilar } from './similar-preview.js';
import { journalBaseline, historyKey as STORE, localHistoryChanges, loadStoredHistory, reviewHistory, storedHistory, reviewPositions, reviewAccountName as accountName } from './review-history.js';
import { assertCorrectionOrder, verifyPastWithdrawals } from './journal-versions.js';
import { revisionPanel } from './journal-revision-ui.js';
import { withGuardHistoryUpdate } from './guard-history-update.js';
import { mergeNativePositions } from './native-history.js';
import { nativeNote, nativeEvents, gmtradeSummary } from './native-review-ui.js';
import { writeReviewHistory } from './click-history.js';
import { deleteHistoryPages, rpcOwnerTag } from './history-pages.js';
import { nextSyncPoints, sameSource } from './history-sync.js';
import { accountKey as identity, similarTrades, summarizeTrades } from './similar-trades.js';

const pageSize = 20;
const activeViews = new WeakMap();
const direction = (side) => (side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short'));
const day = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const tradeTime = t => t % 60_000 ? new Date(t).toISOString().slice(0, 19).replace('T', ' ') : day(t);
const sign = (n) => (n < 0 ? 'review-negative' : n > 0 ? 'review-positive' : '');
const market = (p) => JSON.stringify([identity(p), p.symbol]);

function reviewIndex(file, plans, mode) {
  const positions = withNativeReferences(reviewPositions(file));
  const indexedOrders = orderIndex(positions);
  file.orderLinks = retainOrderLinks(file.orderLinks, indexedOrders);
  applyOrderLinks(file.orderLinks, indexedOrders);
  if (mode === 'live') {
    const conflicts = jupiterReceiptConflicts(plans);
    applyVerifiedPlans(positions, plans.filter(p=>!conflicts.has(p.id)), file, indexedOrders);
    applyJupiterReceipts(positions, plans, file);
  }
  const tracking = mode === 'live' ? reconcileBulkPlans(file, plans, indexedOrders) : new Map();
  return { positions, indexedOrders, tracking, linkedPlans: indexPlanFills(positions, plans, mode, indexedOrders) };
}

// Re-evaluate the link both when listing plans and when the user opens one.
// An import in another tab can change the order, account, or closing status.
export function planDestinations(plans) {
  const file = storedHistory();
  const { linkedPlans, tracking } = reviewIndex(file, plans, 'live');
  const matches = new Map();
  for (const [position, claims] of linkedPlans) {
    for (const [id, claim] of claims) {
      if (claim.plan) matches.set(id, claim.reason ? 'conflict' : position.closedAt == null ? 'open' : 'closed');
    }
  }
  return { matches, tracking, revision: file.revision };
}

export async function saveBulkLink(planId, orderId, remove, revision, current) {
  await editStore(async (file, plan, discardReceipts) => {
    const plans = await allPlans();
    if (!current() || file.revision !== revision || !plans.some(p => p.id === planId))
      throw Error(tr('履歴または計画が変わりました。再度確認してください。', 'History or plans changed. Review them again.'));
    const { tracking } = reviewIndex(file, plans, 'live');
    const next = changeBulkLink(file, plan, orderId, remove, tracking.get(planId));
    // An explicit manual decision supersedes an earlier response, even after
    // the next lookup or a later manual unlink.
    discardReceipts(plan.account, plan.id);
    return next;
  }, { planId });
}

async function editStore(change, { planId, stillCurrent, source, scan, deletePages, updateScopes, purgeGroup } = {}) {
  const perform = async () => {
    // Another tab may have removed the selected plan while we waited for the lock.
    const plan = planId ? await getPlan(planId) : null;
    if (planId && !plan) throw Error(tr('保存済み計画が見つかりません。', 'Saved plan not found.'));
    const previous = await loadStoredHistory();
    const revision = previous.revision;
    let discardReceipts;
    const publish = async () => {
      const history = await change(previous, plan, (account, planId) => {
        discardReceipts = { account, planId };
      });
      if (history == null) return previous;
      history.revision = crypto.randomUUID();
      const saved = await writeReviewHistory(history, stillCurrent, discardReceipts, { revision, purgeGroup }, { scan, deletePages });
      // The initiating view handles its own result. If it has been replaced
      // while waiting for the lock or the index, notify the newly mounted view.
      if (!source || source.signal.aborted)
        localHistoryChanges.dispatchEvent(new CustomEvent('change', { detail: { history: saved, fromJournal: !!source } }));
      return saved;
    };
    return updateScopes?.length ? withGuardHistoryUpdate(updateScopes, publish) : publish();
  };
  return navigator.locks ? navigator.locks.request(STORE, perform) : perform();
}

const preciseQuantity = new Intl.NumberFormat(tr('ja-JP', 'en-US'), { maximumFractionDigits: 30 });
const money = value => reviewUsd(value, false);
const quantity = (value) => value == null || !Number.isFinite(Number(value)) ? '—' : preciseQuantity.format(value);
const difference = (value, format = money) => (Number(value) > 0 ? '+' : '') + format(value);
// Keep the original event and filter identifiers stable across languages.
const linkNames = { '未照合': 'Unlinked', '照合あり': 'Linked', '要確認': 'Needs review' };
const linkLabel = key => tr(key, linkNames[key]);

function linkStatus(claims) {
  if (!claims?.size) return '未照合';
  return [...claims.values()].some((claim) => claim.reason) ? '要確認' : '照合あり';
}

function renderAttribution(scenarios, replay) {
  const block = el('section', null, 'review-attribution');
  block.append(el('h4', tr('純損益差の内訳', 'Breakdown of net P&L difference')));
  const effects = [
    [tr('数量', 'Quantity'), 'size'], [tr('入口価格', 'Entry price'), 'entry'], [tr('出口価格', 'Exit price'), 'exit'], [tr('費用', 'Costs'), 'cost'],
    [tr('決済集計・丸めの差', 'Settlement and rounding'), 'residual'], [tr('純損益差', 'Net P&L difference'), 'delta'],
  ];
  if (scenarios.some(row => row.attribution)) {
    block.append(
      table(
        [tr('損益への影響', 'P&L impact'), ...scenarios.map(row => row.key === 'takeProfit' ? tr('利確計画比', 'Vs. take-profit plan') : tr('損切計画比', 'Vs. stop-loss plan'))],
        effects.map(([label, key]) => [label, ...scenarios.map(row => {
          const amount = key === 'delta' ? row.net.delta : row.attribution?.[key];
          return el('span', difference(amount), sign(amount));
        })])
      ),
      el('small', tr('計画の値幅で数量差を計算し、成立数量で入口と出口の価格差を計算します。計画価格には滑りを反映しています。費用が予定より少ないと損益にはプラスです。表示は項目ごとに丸めています。', 'Size impact uses the planned price move. Entry and exit impacts use the filled quantity. Planned prices include slippage. Lower costs improve P&L. Each amount is rounded separately.'))
    );
  }
  if (scenarios.some(row => !row.attribution))
    block.append(el('small', tr('保存時の試算条件または決済数量を照合できないシナリオは内訳を保留します。', 'The breakdown is unavailable if the saved assumptions or closed quantity cannot be verified.')));
  for (const [column, row] of scenarios.entries()) {
    const spec = planGap(row);
    mountExplanation(block, {
      ...spec, replay, source: !row.attribution ? tr('内訳保留', 'Breakdown unavailable')
        : replay ? tr('計画と約定', 'Plan and fills') : tr('取込実績', 'Imported results'),
      open(next) {
        const effect = next?.split('_')[1] ?? 'delta';
        const index = effects.findIndex(([, key]) => key === effect);
        const target = block.querySelector('tbody')?.rows[index]?.cells[column + 1] ?? block;
        target.tabIndex = -1;
        target.focus({ preventScroll: true });
        target.scrollIntoView({ block: 'center', inline: 'nearest' });
      },
    });
  }
  return block;
}

function planReceipt(event, position, pending = false) {
  const record = el('details', null, 'plan-fill-receipt');
  const name = event.action ?? ({funding:'資金調達',borrow:'借入料',rebate:'還元',liquidation:'清算料',tradeFee:'手数料'})[event.type] ?? event.type;
  const action = tr(name, ({'新規':'Open','増玉':'Add','部分決済':'Reduce','決済':'Close','最終決済':'Close',
    '担保移動':'Collateral transfer','借入料':'Borrow fee','資金調達':'Funding','清算料':'Liquidation fee',
    '手数料':'Trading fee','還元':'Rebate'})[name] ?? event.type);
  record.append(el('summary', (pending ? tr('配分保留の明細 ', 'Unresolved record ') : tr('元明細 ', 'Source record ')) +
    event.id + ' · ' + action + (event.part ? ' · ' + event.part : '')));
  const utc = Number.isSafeInteger(event.time) ? new Date(event.time).toISOString().replace('Z',(event.subMs ?? '')+'Z') : '—';
  const fields = [[tr('元明細ID', 'Source fill or receipt ID'),[event.idScope,event.id].filter(Boolean).join(' / ')],
    [tr('時刻 UTC', 'Time (UTC)'),utc], [tr('注文ID', 'Order ID'),event.orderId ?? event.order ?? '—']];
  if (event.quantity != null) fields.push([tr('成立数量', 'Filled quantity'),event.quantity+' '+event.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/,'')]);
  if (event.liquidation) fields.push(
    [tr('BULKの清算明細の数量', 'Quantity reported by BULK for liquidation'), event.liquidation.reported],
    [tr('清算前後の資金調達時の建玉数量', 'Funding balances before and after liquidation'),
      event.liquidation.before + ' → ' + event.liquidation.after]);
  if (event.sizeUsd != null) fields.push([tr('建玉の変動額','Change in position size'),event.sizeUsd+' USD']);
  if (event.deltaAtoms != null) fields.push([tr('指数トークン最小単位','Index token atoms'),event.deltaAtoms]);
  if (event.price != null) fields.push([tr('約定価格', 'Fill price'),event.price]);
  if (event.cash || event.fee != null || event.amount != null) {
    const currency = position.native && position.venue==='phoenix' ? 'USDC' :
      receiptTerms(event,event.originalCost ?? event.fee ?? event.amount).currency;
    fields.push([tr('費用・配分済みUSD', 'Cost allocated (USD)'),event.allocation==='account' ? '—' : event.fee ?? event.amount ?? '—'],
      [tr('元明細の金額', 'Source amount'),[event.receiptRaw ?? event.originalCost ?? event.fee ?? event.amount,
        currency,event.receiptField].filter(v=>v!=null).join(' ')]);
  }
  for (const ref of event.entryAllocations ?? []) fields.push([tr('配分先の入口約定', 'Referenced entry fill'),
    [ref.idScope,ref.fillId,ref.quantity==null ? ref.amount : ref.quantity].filter(v=>v!=null).join(' / ')]);
  record.append(table([tr('項目','Field'),tr('元明細','Source record')],fields));
  return record;
}

function allocationEvidence(report, fills, p, accountReceipts) {
  const box = el('div',null,'plan-allocation');
  if (report.reversal) {
    const r = report.reversal;
    box.append(el('p',tr('反転注文の成立内訳。同じ元約定の決済分と反転後の新規分を分けて照合します。',
      'Reversal fills. Closing and newly opened portions of the source execution are reconciled separately.')),
      table([tr('数量','Quantity'),tr('保存時','Saved'),tr('成立','Filled')], [
        [tr('旧建玉の決済','Close previous position'),r.closed], [tr('反転後の新規','Open reversed position'),r.opened],
        [tr('注文全体','Entire order'),r.quantity]].map(([label,row])=>[label,quantity(row.planned),quantity(row.actual)])),
      el('p',tr('旧建玉の決済時損益（建玉台帳・決済手数料控除後）','Previous position at this close (position ledger, after closing fee)') +
        ' · '+tr('計画 ','Planned ')+money(r.plannedClosingNet)+' · '+tr('実績 ','Actual ')+money(r.closingNet)),
      el('p',tr('以下の出口比較は反転後の新規分です。','The exit comparisons below cover the newly opened portion.')));
  }
  const pending = new Set([...(report.allocation?.pending ?? []), ...accountReceipts]);
  if (report.reason && !pending.size) {
    for (const e of p.events) if (!fills.includes(e)) pending.add(e);
    if (!pending.size) for (const e of fills) pending.add(e);
  }
  const rows = new Set([...(report.reversal?.closing ?? []),...(report.allocation?.receipts ?? fills),...pending]);
  if (rows.size) {
    const source = el('details');
    source.append(el('summary',tr('配分の根拠と元明細','Allocation evidence and source records')+
      (pending.size ? tr(' · 保留 ',' · Unresolved ')+pending.size : '')));
    source.addEventListener('toggle',()=>{
      if (!source.open || source.childElementCount !== 1) return;
      if (p.events.some(e=>e.entryAllocations)) source.append(el('p',tr(
        '取込元が指定した入口約定ID・数量と照合しました。ファイル取込の配分はそのファイルの申告です。',
        'Entry fill IDs and quantities are checked against the imported receipts. File allocations are assertions from that file.')));
      for (const e of rows) source.append(planReceipt(e,p,pending.has(e)));
    });
    box.append(source);
  }
  return box;
}

function comparePlans(p, claims, mode, accountReceipts = []) {
  const section = el('section', null, 'review-plan review-comparison');
  section.append(el('h4', tr('注文時の計画と約定', 'Order plan and fills')));
  if (!claims?.size && p.native)
    section.append(el('p', tr('計画未照合。保存計画と新規・増玉の明細を選んで照合できます。', 'No linked plan. Select a saved plan and an opening or add-on fill to link them.')));
  else if (!claims?.size)
    section.append(el('p', tr('計画未照合。入口の注文IDで保存計画を選ぶか、取込明細に planId を指定してください。', 'No linked plan. Select a saved plan using the entry order ID or include planId in the imported fills.')));
  for (const [id, claim] of claims ?? []) {
    if (claim.reason) {
      section.append(el('p', tr('計画 ' + id + ' の照合を保留しました。' + claim.reason, `Cannot link plan ${id}. ${claim.reason}`)));
      const records = p.events.filter(e=>e.planId===id);
      for (const e of records) section.append(planReceipt(e,p,true));
      continue;
    }
    const { plan, fills } = claim;
    const report = compareExecution(p, plan, fills, claim.reversal);
    if (plan.example)
      section.append(el('p', tr('デモ用の注文計画。入口前に固定したシナリオと架空の約定を比較します。', 'Demo plan. Compares scenarios fixed before entry with simulated fills.')));
    const tracked = fills[0].bulkOrder;
    const label = fills[0].jupiterSubmit ? tr('確定した Jupiter 送信取引 ', 'Finalized Jupiter submission ') + fills[0].jupiterSubmit + tr(' ／ 計画 ', ' / Plan ') : fills[0].verifiedReference ? tr('登録IDと取引所の明細が一致 ', 'Registered ID matched exchange history ') + (plan.entryReference ?? plan.gmSubmission?.order) + tr(' ／ 計画 ', ' / Plan ') :
      p.native ? tr('本人が照合した入口明細 ', 'Manually linked entry ') + referenceId(fills[0]) + tr(' ／ 計画 ', ' / Plan ') :
      tracked ? tr('確認済みの注文IDで自動照合 ', 'Matched by confirmed order ID ') + tracked.orderId + tr(' ／ 計画 ', ' / Plan ') :
      fills.some((e) => e.confirmedOrder) ? tr('本人が照合した注文 ', 'Manually linked order ') + fills[0].orderId + tr(' ／ 計画 ', ' / Plan ') :
      tr('明細が指定した計画 ', 'Plan from the imported fills ');
    section.append(
      el('p', label + id + tr('　', ' · ') + day(plan.time) + ' UTC'),
      ...(plan.capture ? [el('p', tr('取引所の注文ボタン操作時刻 ', 'Order button pressed at ') + day(plan.time) + ' UTC · ' +
        (plan.status === 'no-estimate' ? tr('操作時点の試算なし', 'No estimate at the time') : tr('表示中の試算を記録', 'Displayed estimate recorded')))] : []),
      ...(plan.usdAssumption ? [el('p', plan.usdAssumption)] : []),
      table(
        [tr('入口 · ' + fills.length + '約定', `Entry · ${fills.length} ${fills.length === 1 ? 'fill' : 'fills'}`), tr('注文時の計画', 'Order plan'), tr('対応する実約定', 'Matched fills'), tr('実績 − 計画', 'Actual − planned')],
        [
          [tr('数量（' + plan.symbol + '）', `Quantity (${plan.symbol})`), report.quantity, quantity],
          [tr('元本 / 約定代金', 'Notional / fill value'), report.value, money],
          [tr('入口価格 / 加重平均', 'Entry price / weighted avg.'), report.price, money],
        ].map(([title, row, format]) => [title, format(row.planned), format(row.actual), difference(row.delta, format)])
      )
    );
    if (fills[0].verifiedReference) section.append(el('small', tr('自動照合を解除するには「保存した計画」で登録IDを削除してください。', 'To unlink this match, remove the ID in Saved plans.')));
    const archive=savedPlanEvidence(plan);
    section.append(archive);
    if (plan.similarSnapshot) section.append(savedSimilar(plan.similarSnapshot));
    const delta = report.quantity.delta;
    let summary = tr('入口の約定手数料 ' + money(report.fees) + '。', `Entry fees ${money(report.fees)}. `);
    if (tracked) summary += orderSummary(tracked);
    else if (report.quantity.actual == null)
      summary += tr('原資産の数量は推定せず、USDでの建玉の増加額を比較します。', 'The comparison uses the USD increase in position size. Base quantity is unavailable.');
    else if (delta == null && plan.capture?.purpose !== 'reverse')
      summary += tr('USD建ての計画は約定代金で比較します。数量の未成立分は判定できません。', 'USD plans use the fill value for comparison. The unfilled quantity is unknown.');
    else if (Number(delta) < 0)
      summary += tr('計画数量のうち未確認 ' + quantity(delta.slice(1)) + ' ' + plan.symbol + '。残注文や取消の有無は取引所で確認してください。', `${quantity(delta.slice(1))} ${plan.symbol} of the planned size is unconfirmed. Check open and canceled orders on the exchange.`);
    else if (Number(delta) > 0)
      summary += tr('計画数量を ' + quantity(delta) + ' ' + plan.symbol + ' 超えています。', `Exceeds the planned quantity by ${quantity(delta)} ${plan.symbol}.`);
    else if (delta === '0') summary += tr('計画数量と成立数量が一致しました。', 'The filled quantity matches the plan.');
    section.append(el('p', summary),allocationEvidence(report,fills,p,accountReceipts));
    if (report.reason) {
      section.append(el('small', report.reason));
      continue;
    }
    const actualSummary=report.allocation ? el('p', tr('この計画への配分 ', 'Allocated to this plan ') +
        tr('平均出口 ', 'Average exit ') + money(report.allocation.averageExit) + ' · ' +
        tr('費用 ', 'Costs ') + money(report.allocation.cost) + ' · ' +
        tr('実現純損益 ', 'Realized net P&L ') + money(report.allocation.net)) :
      p.native && p.venue === 'gmtrade' ? el('p', tr(
        '取引純損益 ' + money(p.tradeNetExact) + ' ／ 取引の4費目 ' + money(p.tradeCostExact) + '。口座全体の損益は含みません。',
        `Trade net P&L ${money(p.tradeNetExact)} · Four verified trade costs ${money(p.tradeCostExact)}. Account-wide P&L is excluded.`)) :
      el('p', tr('実際の平均出口 ' + money(p.avgExit) + ' ／ 費用合計 ' + money(p.costExact) +
        ' ／ 実現純損益 ' + money(p.netExact) + '。保存時の過去局面の平均 ' + money(plan.mean) + '。', `Avg. exit ${money(p.avgExit)} · Total costs ${money(p.costExact)} · Realized net P&L ${money(p.netExact)}. Historical average when saved ${money(plan.mean)}.`));
    const scenarioTable=table(
        [tr('出口シナリオ', 'Exit scenario'), tr('計画価格', 'Planned price'), tr('予定費用', 'Planned costs'), tr('費用差', 'Cost difference'), tr('予定純損益', 'Planned net P&L'), tr('純損益差', 'Net P&L difference')],
        report.scenarios.map((row) => [
          row.key === 'takeProfit' ? tr('利確', 'Take profit') : tr('損切', 'Stop loss'), money(row.price),
          money(row.cost.planned), difference(row.cost.delta), money(row.net.planned),
          el('span', difference(row.net.delta), sign(row.net.delta)),
        ])
      );
    registerReviewChat(section,plan,report,actualSummary,scenarioTable,archive);
    section.append(actualSummary,scenarioTable,
      el('small', tr('差は実績から保存時の計画全額を引いた値です。数量差も含みます。費用は支払が正、受取が負で、滑りは価格に反映します。', 'Differences equal actual results minus the full saved plan, including changes in quantity. Costs paid are positive and amounts received are negative. Prices include slippage.'))
    );
    section.append(renderAttribution(report.scenarios, mode === 'demo' || !!plan.example));
    if (report.scenarios.some((row) => row.cost.planned == null))
      section.append(el('small', tr('保存時の費用を再現できないため、該当する費用差は保留しました。', 'The saved costs could not be reproduced, so the cost difference is unavailable.')));
    else section.append(el('small', tr('計画の保有時間 ' + plan.holdMinutes + '分、片道手数料 ' + quantity(plan.feeBps) +
      ' bp、滑り ' + quantity(plan.slippageBps) + ' bp、1時間の保有費用 ' + quantity(plan.carryBpsPerHour) + ' bp。', `Planned hold ${plan.holdMinutes} min · Fee per side ${quantity(plan.feeBps)} bp · Slippage ${quantity(plan.slippageBps)} bp · Holding cost ${quantity(plan.carryBpsPerHour)} bp/h.`)));
  }
  return section;
}

function detail(p, context, claims, mode, perp, venue, historicalExits, draft, peers, accountReceipts) {
  const section = el('div', null, 'review-detail');
  section.append(
    el('h4', `${p.symbol} · ${direction(p.side)}`),
    el('p', tradeTime(p.openedAt) + ' UTC → ' + (p.closedAt == null ? tr('保有中（取込時点）', 'Open at import') : tradeTime(p.closedAt) + ' UTC') +
      tr('　', ' · ') + accountName(p))
  );
  section.append(fillTimeline(p, { context, perp, venue, demo: mode === 'demo', historicalExits, peers, draft }));
  if (p.native) {
    section.append(nativeEvents(p), comparePlans(p, claims, mode));
    if (p.venue !== 'phoenix') {
      if (p.venue === 'jupiter' || p.tradeNetExact != null)
        section.append(exitScenario(p, mode, perp, venue, historicalExits, draft));
      return section;
    }
  }
  section.append(
    p.closedAt == null
      ? el('p', tr('累計成立数量 ' + quantity(p.entryQtyExact) + ' ／ 決済済み数量 ' + quantity(p.exitQtyExact) +
        ' ／ 保有数量 ' + quantity(p.quantityExact) + '。決済済みの集計には含めません。', `Total filled ${quantity(p.entryQtyExact)} · Closed ${quantity(p.exitQtyExact)} · Open ${quantity(p.quantityExact)}. Excluded from closed-position totals.`))
      : el('p', tr(`純損益 ${difference(p.netExact)} ／ 値動きによる損益 ${money(p.grossExact)} ／ 手数料 ${money(p.feesExact)}・資金調達 ${money(p.fundingExact)}・借入 ${money(p.borrowExact)}`, `Net P&L ${difference(p.netExact)} · Price P&L ${money(p.grossExact)} · Fees ${money(p.feesExact)} · Funding ${money(p.fundingExact)} · Borrow fee ${money(p.borrowExact)}`))
  );
  if (!p.native) section.append(comparePlans(p, claims, mode, accountReceipts));
  if (p.cashHold) section.append(el('p', p.cashHold === 'unallocated'
    ? tr('口座共通費用の建玉への帰属が未確認です。', 'This position’s share of an account payment is unknown.')
    : p.cashHold === 'allocation-precision'
      ? tr('反転約定の手数料は口座に計上済みです。建玉ごとのUSD配分には小数18桁を超える精度が必要です。',
        'The reversal fee is posted to the account. Its per-position USD allocations require more than 18 decimals.')
    : tr('費用のUSD換算が未確認です。', 'A cost lacks a verified USD conversion.')));
  if (p.settlementSource === 'BULK closed positions')
    section.append(el('p', tr('建玉の損益・手数料・資金調達にはBULKの決済集計を使用しています。反転約定の手数料は建玉ごとの配分と元明細の金額が異なる場合があります。', 'P&L, fees and funding use BULK settlement totals. Reversal fees are allocated across positions and may differ from the original fill fee.')));
  for (const e of p.events.filter(e => e.liquidation)) section.append(el('p', tr(
    `部分清算の元の数量 ${e.liquidation.reported} は最小単位に合わないため、前後の資金調達時の建玉数量（${e.liquidation.before} → ${e.liquidation.after}）から照合した ${e.quantity} を使っています。`,
    `The partial liquidation size ${e.liquidation.reported} is off the lot grid. Using ${e.quantity} verified from funding balances (${e.liquidation.before} → ${e.liquidation.after}).`)));
  if (p.closedAt != null) section.append(exitScenario(p, mode, perp, venue, historicalExits, draft));
  return section;
}

function exitScenario(p, mode, perp, venue, historicalExits, draft) {
  // A background refresh can redraw the detail while a day of candles is
  // loading. Reuse this position's controls and the request they own.
  if (draft.exit) {
    draft.exit.refresh(perp);
    return draft.exit.section;
  }
  const replay = el('section', null, 'review-plan');
  const priceBasis = exitBasis(venue, mode === 'demo');
  const oracle = priceBasis === 'oracle';
  replay.append(el('h4', oracle ? tr('参照価格で決済を試算', 'Simulate an exit at a reference price')
    : tr('実際の入口で出口を変える', 'Test a different exit with actual entries')));
  const output = el('div');
  const exchangeName = { jupiter: 'Jupiter', gmtrade: 'GMTrade', phoenix: 'Phoenix', bulk: 'BULK', pacifica: 'Pacifica' }[venue];
  let exitRequest = 0, loading = false;
  const update = (minutes, loadError = '') => {
    loading = false;
    const version = ++exitRequest;
    const asOf = draft.getAsOf();
    const marketFor = createExitMarkets({ venue, demo: mode === 'demo', perp, historicalExits, priceBasis });
    const market = marketFor(p);
    output.replaceChildren();
    if (!market) {
      output.append(el('p', tr('試算保留　この取引所・銘柄の出口に使える先物約定足がありません。', 'Estimate unavailable. No perp trade candles are available for this exchange and market.')));
      return;
    }
    const costs = draft.costs ? draft.costs() : {};
    if (!costs) {
      output.append(el('p', tr('試算保留　保有時間別の比較で費用を確認してください。', 'Estimate unavailable. Check the costs in Compare exits by holding time.')));
      return;
    }
    const { contract, symbol } = market;
    const result = replayExit({ position: p, perp: market.perp, venue, symbol, priceBasis, holdMinutes: Number(minutes), asOf, ...costs });
    if (result.costs) output.append(costDetails(result.costs));
    if (result.status === 'held') {
      output.append(el('p', tr('試算保留　', 'Estimate unavailable. ') + result.reason));
      const days = missingExitDays([{ position: p, results: [result] }], marketFor);
      if (days.length) {
        const load = button(oracle
          ? tr(exchangeName + 'の参照価格の5分足を取得', `Load ${exchangeName} 5-minute reference candles`)
          : tr(exchangeName + 'の出口日の5分足を取得', `Load ${exchangeName} 5-minute candles for the exit date`), async () => {
          loading = load.disabled = true;
          message.textContent = tr(exchangeName + 'の' + contract + '確定足を照会しています。', `Loading closed ${contract} candles from ${exchangeName}…`);
          try {
            const report = await loadExitDays(days, { venue, historicalExits });
            if (historicalExits.signal.aborted) return;
            if (report.completed) historicalExits.onLoad();
            // The background market may have supplied the bar even if this
            // request failed. Recheck before reporting a retryable error.
            if (output.isConnected && version === exitRequest) update(minutes, report.lastError);
          } catch (error) {
            if (!historicalExits.signal.aborted && output.isConnected && version === exitRequest)
              update(minutes, error.message);
          } finally {
            if (version === exitRequest) loading = false;
            load.disabled = false;
          }
        });
        const message = el('p', loadError, 'review-status');
        message.setAttribute('role', 'status');
        output.append(load, message);
      } else if (contract && result.missingExitBarAt != null) {
        output.append(el('small', tr('取得済みの公開履歴に対象の確定足がありません。', 'The loaded public history does not contain the required closed candle.')));
      }
    } else {
      output.append(
        table(
          [tr('仮想の純損益', 'Simulated net P&L'), tr('実際との差', 'Vs. actual'), tr('出口価格', 'Exit price'), tr('出口 UTC', 'Exit (UTC)')],
          [[money(result.netExact), money(result.differenceExact),
            result.costs?.grossCurrency === 'USDC' ? result.exitPriceExact + ' USDC' : money(result.exitPriceExact), day(result.exitTime)]]
        )
      );
      if (oracle) output.append(el('small', tr(
        `出口の出典　${exchangeName} 公開${contract}参照価格 · ${day(result.exitTime)} UTC開始`,
        `Exit source · ${exchangeName} public ${contract} reference candle starting at ${day(result.exitTime)} UTC`)));
      else if (contract && historicalExits.bars.get(contract)?.has(result.exitTime) &&
          !(symbol === historicalExits.sourceSymbol && perp.some(bar => bar.time === result.exitTime)))
        output.append(el('small', tr('出口の出典　' + exchangeName + '公開' + contract + '約定足 · ' + day(result.exitTime) + ' UTC開始', `Exit source · ${exchangeName} public ${contract} trade candle starting at ${day(result.exitTime)} UTC`)));
      output.append(el('small', result.assumptions));
    }
  };
  const fields = el('div', null, 'review-tools');
  fields.append(
    choice(
      tr('出口を試す保有時間', 'Holding time for exit test'),
      [5, 15, 30, 60].map((v) => [String(v), v + tr(' 分', ' min')]),
      String(draft.minutes ?? 15),
      update
    )
  );
  replay.append(fields, output);
  update(draft.minutes ?? 15);
  draft.exit = {
    section: replay,
    refresh(bars) {
      perp = bars;
      if (!loading) update(fields.querySelector('select').value);
    },
  };
  if (venue === 'phoenix') replay.append(el('small', phoenixAssumption()));
  return replay;
}

function previousResults(rows, all) {
  const details = el('details', null, 'review-help');
  details.append(el('summary', tr('直前に決済した取引の勝敗別に比較', 'Compare results by previous trade outcome')));
  const outcomes = previousOutcomes(all);
  const groups = [
    ['win', tr('利益の後', 'After a win')],
    ['loss', tr('損失の後', 'After a loss')],
    ['flat', tr('損益ゼロの後', 'After break-even')],
    ['unknown', tr('初回・順序または純損益が不明', 'First trade or unknown order or P&L')],
  ];
  details.append(
    table(
      [tr('直前の決済', 'Previous close'), tr('件数', 'Count'), tr('純損益合計', 'Total net P&L'), tr('1回平均', 'Avg. per trade'), tr('最も低い損益', 'Lowest P&L'), tr('費用合計', 'Total costs')],
      groups.map(([k, label]) => {
        const s = summarizePositions(rows.filter((p) => outcomes.get(p.id) === k), { exact: true });
        return [label, s.count, money(s.total), money(s.average), money(s.worst), money(s.cost)];
      })
    ),
    el('small', tr('同じ口座で各建玉の開始より前に決済した直近の1件を使用。取込履歴に含まれる取引が対象です。', 'Uses the last position in the imported history that closed on the same account before each entry.'))
  );
  return details;
}

function importHelp() {
  const help = el('details', null, 'review-help');
  const example = demoHistory(Date.UTC(2026, 11, 1), 'bulk');
  help.append(
    el('summary', tr('取込ファイルの形式', 'Import file format')),
    el(
      'p',
      tr('現物を裏付けとする数量単位とUSD建てに正規化した片建ての履歴を使います。各市場の建玉ゼロから全約定と費用を含めます。費用は支払が正、受取が負です。', 'Use one-way position history with base-asset quantities and USD amounts. Include all fills and costs starting from zero in each market. Costs paid are positive and amounts received are negative.')
    ),
    el(
      'p',
      tr('同じ取引所・口座・サブ口座・銘柄のファイル取込分を置き換えます。サブ口座があれば subaccount を指定してください。USD金額・数量は小数18桁までの文字列でも入力できます。', 'The file replaces previously imported file records for each matching exchange, account, subaccount and market. Set subaccount when applicable. USD amounts and quantities can be strings with up to 18 decimal places.')
    ),
    el('p', tr('再取込で変わった明細とファイルから取り下げた明細は「履歴の版」で確認できます。取引所が識別子を再利用する場合はその有効範囲を idScope に指定してください。',
      'Review corrected and withdrawn file records under History revisions. For reused IDs, supply their source-defined idScope.')),
    el('p', tr('初回取込で同じ取引所・口座・サブ口座・銘柄にミリ秒未満まで同時刻の明細が複数ある場合、全行に出典の執行順を示す sourceOrder が必要です。同じ時刻に明細を追加・並べ替えするときも、その組内で重複しない0〜9007199254740991の整数を指定します。例：新規約定が先なら sourceOrder は10、その直後の部分決済は11。',
      'On first import, if records for one exchange, account, subaccount and symbol share the exact time (including sub-millisecond digits), give every record its sourceOrder from the exchange. Do the same when adding or reordering records at that time. Use unique integers from 0 to 9007199254740991 within the group. For example, use 10 for an opening fill and 11 for a subsequent partial close.')),
    el('p', tr('個別のファイル明細を取り消すには cancelledEvents に venue、account、symbol、type、id と該当する subaccount・idScope を指定します。取消だけなら events は空配列です。',
      'To withdraw individual file events, include their venue, account, symbol, type, id and applicable subaccount and idScope in cancelledEvents. Use an empty events array for withdrawals alone.')),
    el('p', tr('取引所から取得した履歴と正規化済みJSONは別の取込元として扱います。口座欄で選んだ履歴だけを集計・消去します。',
      'Exchange imports and normalized JSON have separate histories. Totals and deletion apply only to the source selected under Account.')),
    el(
      'p',
      tr('注文IDは orderId に文字列で指定します。計画IDを planId に指定する場合は、同じ注文の新規・増玉の全約定に付けてください。決済には付けません。', 'Use a string for orderId. If you supply planId, include it on every opening and add-on fill for that order. Omit it from exit fills.')
    ),
    el(
      'pre',
      JSON.stringify(
        { ...example, events: [example.events[0], example.events[3], { ...example.events[4], quantity: 2 }] },
        null,
        2
      )
    )
  );
  return help;
}

export function disposeReview(container) {
  closeReviewChat(container);
  activeViews.get(container)?.token.abort();
  activeViews.delete(container);
  container.replaceChildren();
}

export function renderReview(
  container,
  { plans = [], spot = [], perp = [], venue = '', demo = false, selection = null, focusPlan = null, focusTrade = null,
    sourceSymbol = 'SOL', activitySymbol = sourceSymbol, spotCache = reviewSpotCache(sourceSymbol), preserveView = false, previewChat } = {}
) {
  // A delayed market or plan read should preserve what is open now, including
  // a manual close or a switch to a different account after following a plan.
  const previous = preserveView && activeViews.get(container);
  if (previous && previous.demo === demo && previous.sourceSymbol === sourceSymbol &&
      previous.activitySymbol === activitySymbol && !focusPlan && !focusTrade && previous.venue === venue &&
      previous.selection === selection && (!demo || previous.perp === perp)) {
    previous.refresh(plans, spot, perp);
    return;
  }
  disposeReview(container);
  const token = new AbortController();
  const current = () => activeViews.get(container)?.token === token && container.isConnected;
  const asOf = spot.at(-1)?.time ?? Date.now();
  let file, positions, indexedOrders, linkedPlans;
  const cutoff = selection?.cutoff ?? null;
  const focusDetail = Boolean(selection?.positionId || focusTrade);
  let similar = Number.isFinite(cutoff), range = selection?.range === 'all' ? 'all' : '100', group = selection?.group, asset = '',
    side = selection?.side ?? '', regime = '', planFilter = '', page = 0, selected = selection?.positionId ?? '';
  const breakdownState = {open:false, dimension:'all'};
  let detailDraft, updateAccountSpot, updateGmtradeSpot;
  activeViews.set(container, { token, venue, demo, selection, refresh, perp, sourceSymbol, activitySymbol });
  const groupName = demo ? tr('デモ口座 · 架空の約定', 'Demo account · simulated fills') : tr('端末に保存した口座履歴', 'Account history on this device');
  const source = el('p', groupName, 'review-source');
  const status = el('p', null, 'review-status');
  status.setAttribute('role', 'status');
  const toolbar = el('div', null, 'review-tools'),
    account = el('div'),
    controls = el('div', null, 'review-tools'),
    listing = el('div');
  spotCache.setSource(spot);
  let context = spotCache.context(spot);
  function refreshSpotContext() {
    context = spotCache.context(spot);
    if (current() && !token.signal.aborted) {
      updateAccountSpot?.(spot);
      updateGmtradeSpot?.(spot);
    }
  }
  function onSpotChange() {
    if (!current() || token.signal.aborted || !positions) return;
    context = spotCache.context(spot);
    draw();
  }
  let spotRun, lastSpotRead, spotStatus = '';
  function cancelSpot() {
    if (spotRun) {
      spotRun.abort();
      refreshSpotContext();
    }
    spotRun = null;
    spotStatus = '';
  }
  token.signal.addEventListener('abort', cancelSpot, { once: true });
  const historicalExits = { sourceSymbol, bars: new Map(), signal: token.signal };
  const exitTime = () => similar ? cutoff : demo ? asOf + 300_000 : Date.now();
  const newDetail = (positionId, minutes) => ({ positionId, minutes, costs: comparisonPanel.costs, getAsOf: exitTime });
  function focusSection(section, block) {
    if (!section) return;
    section.tabIndex = -1;
    section.focus({ preventScroll: true });
    if (block) section.scrollIntoView({ block });
  }
  function onInspect(position, minutes) {
    selected = position.id;
    detailDraft = newDetail(selected, minutes);
    draw();
    focusSection(listing.querySelector('.review-detail'), 'start');
  }
  let gmtradeBehaviorPanel;
  const streakPanel = createStreakComparison({ onInspect, demo });
  const confirmedPanel = createConfirmedReplay(p => {group=identity(p);onInspect(p);});
  const guardPanel = createGuardReplay({ onInspect, demo });
  const lossPanel = createLossReview({ demo });
  const comparisonPanel = createExitComparison({
    venue, demo, historicalExits, getAsOf: exitTime, onInspect,
    onDetailChange: () => { detailDraft?.exit?.refresh(perp); refreshNativeExits(); },
  });
  const nativeExits = new WeakMap();
  // A UTC day can supply several holds and multiple open details. Re-evaluate
  // the mounted controls, even when the original selection has changed.
  function refreshNativeExits() {
    for (const section of account.querySelectorAll('section.review-plan'))
      nativeExits.get(section)?.(perp);
  }
  historicalExits.onLoad = () => {
    detailDraft?.refreshTimeline?.();
    comparisonPanel.render();
    detailDraft?.exit?.refresh(perp);
    refreshNativeExits();
  };
  function renderNativeExit(position) {
    const draft = { getAsOf: () => cutoff ?? Date.now(), costs: comparisonPanel.costs };
    const section = exitScenario(position, 'live', perp, venue, historicalExits, draft);
    nativeExits.set(section, draft.exit.refresh);
    return section;
  }
  let reviewPlans = demo ? [demoOrderPlan(venue, sourceSymbol), ...plans] : plans;
  // Keep the mounted form, pending account requests and backfilled history.
  // The plan list and market data finish independently of user interactions.
  function refresh(nextPlans, nextSpot, nextPerp) {
    reviewPlans = demo ? [demoOrderPlan(venue, sourceSymbol), ...nextPlans] : nextPlans;
    const changed = perp !== nextPerp;
    perp = nextPerp;
    if (spot !== nextSpot && (spot.length || nextSpot.length)) {
      spot = nextSpot;
      spotCache.setSource(spot);
      refreshSpotContext();
    }
    if (changed) refreshNativeExits();
    if (!positions) return;
    ({ positions, indexedOrders, linkedPlans } = reviewIndex(file, reviewPlans, demo ? 'demo' : 'live'));
    // Replacing the linked detail when market data or plans arrive would
    // return keyboard users to the top of the page. Never steal focus back
    // once they have moved to a different control.
    const focused = document.activeElement === listing.querySelector('.review-detail');
    draw();
    if (focused) focusSection(listing.querySelector('.review-detail'));
  }
  const redraw = (callback) => (value) => {
    cancelSpot();
    callback(value);
    page = 0;
    selected = '';
    draw();
  };
  let importVersion = 0;

  function apply(next) {
    const selectedScope = group && JSON.parse(group);
    const retainGroup = next.revision?.startsWith('erased/') && selectedScope &&
      journalBaseline(file,...selectedScope) != null && journalBaseline(file,...selectedScope) === journalBaseline(next,...selectedScope);
    if (!retainGroup) {
      cancelSpot();
      detailDraft = null;
    }
    file = next;
    if (!demo) bindExplanationHistory(container, file, () => group);
    ({ positions, indexedOrders, linkedPlans } = reviewIndex(file, reviewPlans, demo ? 'demo' : 'live'));
    if (retainGroup) {
      // Existing account-scoped previews remain valid. Only fundamentals
      // also binds the journal revision, so reset its search in place.
      fundamentals?.rebind();
      for (const option of controls.querySelectorAll('select[data-review-accounts] option')) {
        if (option.value && !journalBaseline(file,...JSON.parse(option.value))) option.remove();
      }
      return;
    }
    if (focusTrade) {
      const target = focusTrade;
      focusTrade = null;
      const match = !demo && target.revision === file.revision && positions.closed.find(p =>
        p.id === target.positionId && p.venue === venue && identity(p) === target.group && p.symbol === target.asset);
      if (match) {
        group = target.group;
        range = 'all';
        asset = target.asset;
        selected = target.positionId;
      } else {
        group = selected = '';
        status.textContent = tr('取引リンクが期限切れか、取込履歴が変わりました。取引所で選び直してください。',
          'This trade link expired or the imported history changed. Select the trade again on the exchange.');
      }
    }
    if (focusPlan && !selection && !demo) {
      const match = [...linkedPlans].find(([, claims]) => {
        const claim = claims.get(focusPlan);
        return claim && !claim.reason;
      });
      focusPlan = null;
      if (match) {
        const [p] = match;
        group = identity(p);
        range = p.closedAt == null ? 'open' : 'all';
        selected = p.id;
      } else status.textContent = tr('この計画に対応する約定を確認できません。履歴と注文IDをご確認ください。', 'No fills match this plan. Check the history and order ID.');
    }
    draw();
  }
  function unchangedAfterErasure(before, after, records) {
    return after?.revision?.startsWith('erased/') && records.every(({venue, account}) =>
      journalBaseline(before, venue, account) === journalBaseline(after, venue, account));
  }

  async function accept(input, version = importVersion, { keepExisting, allowSettlements = false, bulk, source, fileFences } = {}) {
    const imported = parseHistory(input, { allowSettlements });
    for (const event of imported.events) event.importSource = source ? 'exchange' : 'file';
    const withdrawals = (imported.cancelledEvents ?? []).map(row => ({ ...row, importSource: 'file' }));
    const removed = new Set(withdrawals.map(sourceEventKey));
    if (!imported.events.length && !removed.size && !bulk?.plans?.length && !bulk?.partial && !bulk?.gaps?.length) throw new Error(tr('取込ファイルに明細がありません。', 'The file contains no events.'));
    const touched = new Set(imported.events.map(market));
    const before = file;
    const fileRecords = [...imported.events, ...withdrawals];
    const expectedRevision = source ? source.revision : before?.revision ?? null;
    const sameSource = target => target?.revision === expectedRevision ||
      (fileFences && unchangedAfterErasure(before, target, fileRecords)) || (source?.owner &&
      target?.revision?.startsWith('erased/') && journalBaseline(target,venue,source.owner) === source.baseline);
    const valid = () => current() && version === importVersion && (!source || (source.current() && sameSource(file)));
    let appliedWithdrawals = 0;
    const next = await editStore(async (old) => {
      if (fileFences) await checkFileImport(fileFences, fileRecords);
      if (!valid() || !sameSource(old))
        throw new Error(tr('表示または保存対象が切り替わりました。', 'The view or save destination changed.'));
      if (bulk?.partial) return { ...old, bulkOrders: updateBulkOrders(old.bulkOrders, bulk.account, null, null) };
      reconstructPositions(imported);
      if (!source) assertCorrectionOrder(old.events, imported.events);
      if (withdrawals.length) {
        const present = new Set(old.events.map(sourceEventKey));
        const absent = withdrawals.filter(row => !present.has(sourceEventKey(row)));
        await verifyPastWithdrawals(absent, old.ledgerVersion);
        appliedWithdrawals = withdrawals.length - absent.length;
        if (!appliedWithdrawals && !imported.events.length) return null;
      }
      const kept = keepExisting
        ? [...old.events.filter(e => e.importSource === 'file'),
          ...keepExisting({ ...old, events: old.events.filter(e => e.importSource !== 'file') }, imported)]
        : old.events.filter(e => !touched.has(market(e)) && !removed.has(sourceEventKey(e)));
      const combined = parseHistory({ ...old, events: [...kept, ...imported.events] }, { allowSettlements: true, stored: true });
      const orderLinks = retainOrderLinks(old.orderLinks,
        orderIndex(withNativeReferences(reviewPositions({ ...combined, nativePositions: old.nativePositions }))));
      let bulkOrders = old.bulkOrders ?? [];
      if (bulk) {
        bulkOrders = updateBulkOrders(bulkOrders, bulk.account, bulk.orders, bulk.plans, imported, bulk.orderFills, orderLinks);
      }
      const syncPoints = nextSyncPoints(old, combined, imported, source?.point, source?.scan?.kind);
      const bulkGaps = updateBulkGaps(old.bulkGaps, bulk?.account, bulk?.gaps, imported.events);
      return { ...combined, nativePositions: old.nativePositions, orderLinks, bulkOrders, syncPoints, bulkGaps };
    }, { source: token, stillCurrent: source && valid, scan: source?.scan, updateScopes: [...imported.events, ...withdrawals, ...(bulk?.account ? [{ venue: 'bulk', account: bulk.account }] : [])] });
    if (current()) {
      const target = bulk?.plans?.length || bulk?.gaps?.length ? { venue:'bulk', account:bulk.account } :
        imported.events.find((e) => !venue || e.venue === venue);
      if (target) group = identity(target);
      page = 0;
      selected = '';
      apply(next);
      status.textContent = !imported.events.length && withdrawals.length
        ? appliedWithdrawals ? tr(`ファイル取込分の取下げを反映しました（${appliedWithdrawals}件）。`, `Applied ${appliedWithdrawals} file withdrawal(s).`)
          : tr('指定した取下げは反映済みです。', 'These withdrawals were already applied.')
        : !imported.events.length ? '' : target
        ? tr(`${imported.events.length}件の明細を保存しました。`, `Saved ${imported.events.length} ${imported.events.length === 1 ? "event" : "events"}.`)
        : tr(`${imported.events.length}件の明細を保存しました。該当する取引所に切り替えてください。`, `Saved ${imported.events.length} ${imported.events.length === 1 ? "event" : "events"}. Switch to the corresponding exchange.`);
    }
  }

  async function acceptNative({ positions: incoming, excluded }, isCurrent, version, scan, fileFences) {
    const initial = file;
    const sameTargets = target => target?.revision === initial?.revision || unchangedAfterErasure(initial, target, incoming);
    const valid = () => current() && version === importVersion && isCurrent() && sameTargets(file);
    if (!incoming.length || !valid()) throw Error(tr('取込対象が変わりました。再取得してください。', 'Import selection changed. Reload the history.'));
    const next = await editStore(async old => {
      if (fileFences) await checkFileImport(fileFences, incoming);
      if (!valid() || !sameTargets(old))
        throw Error(tr('口座または履歴が変わりました。再取得してください。', 'The account or history changed. Reload the history.'));
      const nativePositions = mergeNativePositions(old.nativePositions ?? [], incoming, venue);
      const orderLinks = retainOrderLinks(old.orderLinks,
        orderIndex(withNativeReferences(reviewPositions({ ...old, nativePositions }))));
      return { ...old, nativePositions, orderLinks };
    }, { source: token, stillCurrent: valid, scan, updateScopes: incoming });
    if (current()) {
      if (valid()) {
        group = identity(incoming[0]);
        range = '100';
        selected = asset = regime = planFilter = '';
        if (!similar) side = '';
        page = 0;
      }
      apply(next);
      const accounts = new Set(incoming.map(identity)).size;
      status.textContent = tr(
        `取引所履歴を保存しました。決済済み建玉${incoming.length}件、照合保留・対象外${excluded}件。`,
        `Exchange history saved. Closed positions · ${incoming.length}. Excluded · ${excluded}. `) +
        (accounts > 1 ? tr(`「口座」で${accounts}件のサブ口座を切り替えられます。`,
          `Use Account to switch between ${accounts} subaccounts.`) : '');
      // The lookup may show hundreds of records above the shared filters.
      // Return a shortcut beside the action that initiated this import.
      return button(tr('保存した履歴を見る', 'View saved history'), () => {
        if (current()) focusSection(controls, 'start');
      });
    }
  }

  function planLinkControls(p, draft) {
    const section = el('div', null, 'review-plan');
    draft.form = section;
    const tracked = (file.bulkOrders ?? []).flatMap(book => book.links
      .filter(l => reviewPlans.some(v => v.id === l.planId)).map(l => ({ ...l, account: book.account })));
    const rows = [...indexedOrders.values()].map(o=>o.reverse ?? o).filter((o) => o.position === p && o.fills.every((f) => !f.planId) &&
      !(p.venue === 'bulk' && isBulkMarket(p.symbol) && p.subaccount == null &&
        tracked.some(l => l.account === p.account && l.orderId === o.fills[0].orderId)));
    const existing = file.orderLinks.filter((link) => link.positionId === p.id);
    const version = file.revision;
    async function saveChange(orderId, plan, remove) {
      try {
        const next = await editStore((old, storedPlan, discardReceipts) => {
          if (!current() || version !== old.revision || selected !== p.id || draft !== detailDraft ||
              !draft.form.isConnected || (!remove && (draft.orderId !== orderId || draft.planId !== plan.id)))
            throw Error(tr('履歴または表示中の建玉が変わりました。選び直してください。', 'The history or selected position changed. Select it again.'));
          const links = file.orderLinks;
          const target = links.find(l => l.positionId === p.id && referenceId(l) === orderId);
          let orderLinks;
          if (remove) orderLinks = links.filter(l => l !== target);
          else {
            // A plan refresh can rebuild the positions while waiting for the
            // history lock. Recheck the original position ID in the new index.
            const order = indexedOrders.get(orderKey(p, orderId));
            const position = (order?.reverse ?? order)?.position;
            if (position?.id !== p.id)
              throw Error(tr('建玉が変わりました。選び直してください。', 'The position changed. Select it again.'));
            orderLinks = [...links, confirmPlanOrder(storedPlan, position, orderId, indexedOrders, old, links)];
          }
          // A journal decision overrides pending responses just like the
          // saved-plan controls. Also cover links from an older installation.
          const planId = remove ? target?.planId : storedPlan.id;
          // User-provided history can name the same SOL market SOL or SOL-PERP.
          if (planId && p.venue === 'bulk' && p.subaccount == null)
            discardReceipts(p.account, planId);
          return { ...old, orderLinks };
        }, { source: token, planId: plan?.id });
        if (current()) {
          planFilter = '';
          apply(next);
          status.textContent = remove ? tr('本人による注文と計画の照合を解除しました。', 'Removed the manual order link.') : tr('選択した注文と計画の照合を保存しました。', 'Linked the selected order and plan.');
        }
      } catch (error) { if (current()) status.textContent = error.message; }
    }
    for (const link of existing)
      section.append(button(p.native ?
        tr('明細 ' + referenceId(link) + ' と計画の照合を解除', `Unlink entry ${referenceId(link)} from the plan`) :
        tr('注文 ' + link.orderId + ' と計画の照合を解除', `Unlink order ${link.orderId} from the plan`),
      () => saveChange(referenceId(link), null, true)));
    if (!rows.length || !reviewPlans.length) {
      draft.planId = '';
      return section;
    }
    const fields = el('div', null, 'review-tools'), planField = el('div');
    const orders = new Map(rows.map((o) => [referenceId(o.fills[0]), o]));
    function selectOrder(id) {
      if (draft.orderId !== id) draft.planId = '';
      draft.orderId = id;
      planField.replaceChildren();
      if (!orders.has(id)) return;
      const order = orders.get(id);
      const candidates = eligiblePlans(reviewPlans, p, order.fills, file, [...file.orderLinks, ...tracked], order.closing);
      if (!candidates.length) {
        draft.planId = '';
        planField.append(el('p', tr('この入口までに保存した同じ市場・方向の未照合計画はありません。', 'No unlinked plans for this market and side were saved by the entry time.')));
        return;
      }
      let chosen = candidates.find(v => v.id === draft.planId);
      if (!chosen) draft.planId = '';
      const confirmButton = button(p.native ? tr('この明細と計画を照合して保存', 'Link entry and plan') :
        tr('この注文と計画を照合して保存', 'Link order and plan'), () => { if (chosen) saveChange(id, chosen, false); });
      confirmButton.disabled = !chosen;
      planField.append(choice(tr('保存済みの計画', 'Saved plans'), [['', tr('選択してください', 'Select an option')], ...candidates.map((v) =>
        [v.id, day(v.time) + tr(' UTC ／ ', ' UTC / ') + money(v.notional) + tr(' ／ ', ' / ') + v.id])], draft.planId, (planId) => {
        draft.planId = planId;
        chosen = candidates.find((v) => v.id === planId);
        confirmButton.disabled = !chosen;
      }), confirmButton);
    }
    const orderInput = choice(p.native ? tr('入口の明細ID', 'Entry event ID') :
      tr('入口の注文ID', 'Entry order ID'), [['', tr('選択してください', 'Select an option')], ...[...orders].map(([id, {fills}]) =>
      [id, id + tr(' ／ ', ' / ') + day(fills[0].time) + tr(' UTC ／ ', ' UTC / ') + tr(fills.length + '約定', `${fills.length} ${fills.length === 1 ? 'fill' : 'fills'}`)])], draft.orderId ?? '', selectOrder);
    if (orders.has(draft.orderId)) selectOrder(draft.orderId);
    fields.append(orderInput, planField);
    if (p.native) section.append(el('h4', tr('入口の明細で計画を照合', 'Link a plan by entry event')),
      el('small', tr('取引所の明細と保存計画を確認して選んでください。口座未指定の計画は、この口座の取引かご自身で確認してください。複数の入口がある場合は、建玉全体の損益差を保留します。',
        'Check the exchange event and saved plan. For plans without an account, verify the account yourself. P&L differences are withheld for positions with multiple entries.')), fields);
    else section.append(el('h4', tr('注文IDで計画を照合', 'Link a plan by order ID')), fields);
    return section;
  }

  function draw() {
    // Empty and open-position views must also stop pending comparisons.
    const focused = document.activeElement;
    drawListing();
    if (fundamentals && !fundamentals.node.isConnected) {
      fundamentals.dispose();
      fundamentals = null;
    } else if (fundamentals?.node.contains(focused)) focused.focus({preventScroll:true});
    if (trends && !trends.node.isConnected) trends.dispose();
    else if (trends?.node.contains(focused)) focused.focus({preventScroll:true});
    toolbar.hidden = !group || demo;
    if (!listing.contains(comparisonPanel.panel)) comparisonPanel.update([], []);
    if (gmtradeBehaviorPanel && !listing.contains(gmtradeBehaviorPanel.panel)) gmtradeBehaviorPanel.update([],[]);
    if (!listing.contains(streakPanel.panel)) streakPanel.update([], []);
    if (!listing.contains(guardPanel.panel)) guardPanel.update([], []);
    if (!listing.contains(lossPanel.panel)) lossPanel.update([], []);
  }

  let fundamentals, trends, reviewRequested = focusDetail;
  token.signal.addEventListener('abort', () => { fundamentals?.dispose(); trends?.dispose(); }, { once: true });
  function drawListing() {
    closeReviewChat(container);
    source.textContent = groupName;
    if (similar) source.append(tr(' ／ 選択足 ' + day(selection.start) + ' UTC開始、決済締切 ' + day(cutoff) +
      ' UTC。' + (side ? direction(side) : '両方向') + 'の取引を、入口直前の確定' + sourceSymbol + '現物5分足で照合します。', ` · Selected candle opened at ${day(selection.start)} UTC · Close cutoff ${day(cutoff)} UTC. Matching ${side ? direction(side).toLowerCase() : 'long and short'} trades using the last closed 5-minute ${sourceSymbol} spot candle before entry.`));
    if (detailDraft?.positionId !== selected) detailDraft = newDetail(selected);
    controls.replaceChildren();
    listing.replaceChildren();
    const groups = new Map(
      [...file.events, ...(file.nativePositions ?? [])].filter((e) => !venue || e.venue === venue).map((e) => [identity(e), e])
    );
    for (const record of Object.values(file.ledgerGroups ?? {})) {
      if ((!venue || record.venue === venue) && !groups.has(identity(record))) groups.set(identity(record), record);
    }
    if (venue === 'bulk') for (const book of [...file.bulkOrders ?? [], ...file.bulkGaps ?? []]) {
      const account = { venue, account: book.account, subaccount:book.subaccount ?? null };
      if (!groups.has(identity(account))) groups.set(identity(account), account);
    }
    if (!demo) for (const plan of reviewPlans) {
      if (plan.mode !== 'live' || plan.dataMode !== 'live-order' || !plan.capture || (venue && plan.venue !== venue)) continue;
      const scope = {venue:plan.venue,account:plan.account,subaccount:plan.subaccount,
        ...(['phoenix','jupiter','gmtrade'].includes(plan.venue) && {native:true})};
      if (!groups.has(identity(scope))) groups.set(identity(scope),scope);
    }
    // Only a first visit may choose the default. If a prior account was
    // removed, never show or delete another account's trades in its place.
    if (group === undefined) group = groups.keys().next().value;
    if (!groups.size) {
      if (group !== undefined) group = '';
      listing.append(el('p', tr('この取引所の履歴はまだありません。', 'No history for this exchange yet.'), 'review-empty'));
      return;
    }
    if (!groups.has(group)) group = '';
    const accounts = [...groups].map(([id, p]) => [id, accountName(p)]);
    if (!group) accounts.unshift(['', tr('口座を選択', 'Select account')]);
    const accountChoice = choice(tr('口座', 'Account'), accounts, group, redraw((v) => {
      group = v;
      asset = '';
    }));
    accountChoice.querySelector('select').dataset.reviewAccounts = '';
    controls.append(accountChoice);
    if (!group) {
      listing.append(el('p', tr('参照していた口座の履歴が変更されました。口座を選んでください。', 'The account history changed. Select an account.')));
      return;
    }
    const sourceAccount = groups.get(group);
    if (!demo) {
      controls.append(revisionPanel(sourceAccount, group, file));
      const timeLimit=similar ? cutoff : Infinity;
      const confirmed=confirmationPlans(reviewPlans,sourceAccount,timeLimit).sort((a,b)=>b.time-a.time);
      const sourcePositions=[...positions.open,...positions.closed].filter(p=>identity(p)===group);
      if (confirmed.length || sourcePositions.length) {
        confirmedPanel.update(confirmed,linkedPlans,timeLimit,sourcePositions);
        listing.append(confirmedPanel.panel);
      }
    }
    const gaps = file.bulkGaps?.filter(g => identity(g) === group);
    if (gaps?.length) listing.append(bulkGapPanel(gaps));
    const native = sourceAccount.native === true;
    const gmtradeNative = native && sourceAccount.venue === 'gmtrade';
    if (native) listing.append(nativeNote(sourceAccount.venue));
    const active = positions.open.filter((p) => identity(p) === group).sort((a, b) => b.openedAt - a.openedAt);
    const all = positions.closed.filter((p) => identity(p) === group);
    const limitedCoverage = new Set();
    for (const p of positions.closed) {
      if (p.venue === 'bulk' && p.events.at(-1)?.settlement?.coverageLimited) limitedCoverage.add(identity(p));
    }
    if (limitedCoverage.has(group)) listing.append(el('p', tr(
      'BULKの決済集計と照合できた建玉を表示しています。取得期間の網羅性は未確認です。',
      'Showing positions verified against BULK settlements. Coverage of the requested period is unconfirmed.'
    )));
    const allowOpen = !similar && active.length > 0;
    if (!allowOpen && range === 'open') range = '100';
    if (allowOpen && !all.length) range = 'open';
    const showingOpen = range === 'open';
    controls.append(
      choice(
        tr('期間', 'Period'),
        [
          ...(all.length || !allowOpen ? [['100', tr('直近100件', 'Last 100 closes')], ['all', tr('取得済み全期間', 'All imported history')]] : []),
          ...(allowOpen ? [['open', tr('保有中（取込時点）', 'Open at import')]] : []),
        ],
        range,
        redraw((v) => {
          range = v;
        })
      )
    );
    const opened = p => p.openedAt < cutoff || (p.openedAt === cutoff && !p.openedAfterMs);
    const open = active.filter((p) => !similar || opened(p)).length +
      (similar ? all.filter((p) => opened(p) && !closedBy(p, cutoff)).length : 0);
    const historical = similar ? all.filter((p) => closedBy(p, cutoff)) : all;
    const scoped = showingOpen ? active : range === '100' ? historical.slice(0, 100) : historical;
    const symbols = [...new Set(scoped.map((p) => p.symbol))];
    if (!symbols.includes(asset)) asset = '';
    controls.append(
      choice(
        tr('銘柄', 'Market'),
        [['', tr('すべて', 'All')], ...symbols.map((s) => [s, s])],
        asset,
        redraw((v) => {
          asset = v;
        })
      ),
      choice(
        tr('方向', 'Direction'),
        [
          ['', tr('すべて', 'All')],
          ['long', tr('ロング', 'Long')],
          ['short', tr('ショート', 'Short')],
        ],
        side,
        redraw((v) => {
          side = v;
        })
      ),
      choice(
        tr('注文計画', 'Order plan'),
        [['', tr('すべて', 'All')], ...['照合あり', '未照合', '要確認'].map(key => [key, linkLabel(key)])],
        planFilter,
        redraw((v) => { planFilter = v; })
      ),
      choice(
        tr('開始直前の現物', 'Spot before entry'),
        [
          ['', tr('すべて', 'All')],
          ['wide', tr('値幅 1%以上', 'Range ≥ 1%')],
          ['quiet', tr('値幅 1%未満', 'Range < 1%')],
          ['volume', tr('出来高 2倍以上', 'Volume ≥ 2×')],
          ['missing', tr('未照合', 'Unmatched')],
        ],
        regime,
        redraw((v) => {
          regime = v;
        })
      )
    );
    const contexts = new Map(scoped.map((p) => [p, context(p)]));
    const decision = similar ? { symbol: sourceSymbol, openedAt: cutoff } : null;
    const reference = decision && context(decision);
    if (!demo) {
      const lookups = decision ? [decision, ...scoped] : scoped;
      const assets = [...new Set(lookups.map(spotReferenceAsset).filter(Boolean))];
      const windows = assets.flatMap(key => reviewSpotWindows(lookups, context, Date.now(), key, selected)
        .map(([until,times]) => [until,times,key]));
      if (windows.length && !spotRun) {
        const previouslyChecked = windows.some(([, times, asset]) =>
          [...times].some(time => spotCache.checked.get(asset)?.has(time)));
        const title = previouslyChecked ? tr('未照合期間の現物足を再取得', 'Retry unmatched spot periods') : assets.length === 1 && assets[0] === 'SOL' ? tr('過去のSOL現物足を取得', 'Load historical SOL spot candles') : tr('銘柄別の過去の現物足を取得', 'Load spot candles by market');
        controls.append(button(title, async () => {
          if (spotRun || !current()) return;
          const run = new AbortController();
          spotRun = run;
          spotStatus = tr('CoinGeckoの銘柄別の現物足を照会しています。', 'Loading spot candles by market from CoinGecko…');
          draw();
          let completed = 0;
          function progress(text) {
            spotStatus = text;
            const line = listing.querySelector('[data-spot-progress]');
            if (line) line.textContent = text;
          }
          const gaps = new Set();
          const result = await backfillReviewSpot(windows, {
            signal: run.signal,
            onRateLimit(ms, count) {
              progress(tr('公開現物APIの利用制限　' + count + ' / ' + windows.length + '期間を取得しました。' +
                Math.ceil(ms / 1000) + '秒後に残りの照会を再開します。', `Spot API rate limit reached. Loaded ${count} of ${windows.length} periods. Resuming in ${Math.ceil(ms / 1000)} s.`));
            },
            shareWindow:!demo,
            onWindow(bars, key, times,windowBars) {
              spotCache.add(windowBars, key, times);
              lastSpotRead = Date.now();
              const wanted = new Set();
              for (const time of times) {
                for (let i = 0; i <= 12; i++) wanted.add(time - i * 300_000);
              }
              const label = gapLabel(missingTimes(bars, [...wanted].sort((a,b) => a-b), 300_000));
              if (label) gaps.add(key + ' ' + label);
              completed++;
              progress(tr('公開現物足を照会中　' + completed + ' / ' + windows.length + '期間', `Loading spot candles ${completed} / ${windows.length}`));
            },
          });
          if (!current() || spotRun !== run) return;
          spotRun = null;
          refreshSpotContext();
          spotStatus = tr('現物足の照会 ' + result.completed + '/' + windows.length + '期間', `Spot candles loaded for ${result.completed} of ${windows.length} periods`) +
            (result.lastError ? ' · ' + result.lastError.replace(/[。.]$/, '') : '') + tr('。公開履歴にない足は未照合です。', '. Candles missing from public history remain unmatched.') +
            (lastSpotRead ? tr('　最終取得 ', ' · Last retrieved ') + new Date(lastSpotRead).toISOString() : '') +
            (gaps.size ? tr('　欠損 ', ' · Missing ') + [...gaps].slice(0, 3).join(' / ') : '');
          draw();
        }));
      }
      if (spotRun) controls.append(button(tr('現物足の照会を中断', 'Stop loading spot candles'), () => {
        cancelSpot();
        spotStatus = tr('照会を中断しました。取得できた期間を表示しています。', 'Loading stopped. Showing the periods already loaded.');
        draw();
      }));
      if (assets.length) listing.append(el('small',
        tr('CoinGecko（GeckoTerminal）参照プール　' + assets.map(spotCache.label).join('、') +
        '。開始前に閉じたUSD換算の5分足を照合し、足の確定時に利用可能と仮定します。', `CoinGecko (GeckoTerminal) pools · ${assets.map(spotCache.label).join(', ')}. Uses USD 5-minute candles closed before entry, assumed available at candle close.`)));
      const withoutSource = [...new Set(scoped.filter(p => !spotReferenceAsset(p)).map(p => p.symbol))];
      if (withoutSource.length) listing.append(el('p',
        tr('対応する現物参照系列が未登録の銘柄　' + withoutSource.slice(0, 10).join('、') +
        (withoutSource.length > 10 ? ' ほか' + (withoutSource.length - 10) + '銘柄' : '') + '。', `No spot data source for ${withoutSource.slice(0, 10).join(', ')}${withoutSource.length > 10 ? ' and ' + (withoutSource.length - 10) + ' more' : ''}.`)));
      if (spotStatus) {
        const progress = el('p', spotStatus, 'review-status');
        progress.dataset.spotProgress = '';
        listing.append(progress);
      }
    }
    if (cutoff != null)
      controls.append(
        choice(
          tr('選択足との比較', 'Selected candle'),
          [
            ['on', tr('似た局面のみ', 'Similar conditions only')],
            ['off', tr('絞り込みを解除', 'Clear filter')],
          ],
          similar ? 'on' : 'off',
          redraw((v) => {
            similar = v === 'on';
          })
        )
      );
    if (similar) {
      const ref =
        reference?.volumeRatio == null
          ? tr('現物足・出来高の不足で照合保留', 'Missing spot candles or volume')
          : tr(`${reference.move > 0 ? '上昇' : reference.move < 0 ? '下落' : '横ばい'}・出来高が直前中央値の1倍${reference.volumeRatio >= 1 ? '以上' : '未満'}`, `${reference.move > 0 ? 'up' : reference.move < 0 ? 'down' : 'flat'} · volume ${reference.volumeRatio >= 1 ? 'at or above' : 'below'} the previous median`);
      listing.append(
        el(
          'p',
          tr(`決済締切 ${day(cutoff)} UTC。直前の確定現物5分足（${ref}）と、各取引の開始直前の5分足で騰落方向と出来高区分を比較します。`, `Close cutoff ${day(cutoff)} UTC. Compares price direction and volume on the last closed 5-minute spot candle (${ref}) with the candle before each entry.`)
        )
      );
    }
    const comparison = similar
      ? similarTrades({ closed: all, group, selection: { cutoff, side, reference, symbol: sourceSymbol }, range, context: p => contexts.get(p) })
      : null;
    const candidates = comparison?.rows ?? scoped;
    const matchesSelection = p => (!planFilter || linkStatus(linkedPlans.get(p)) === planFilter) &&
      (!asset || p.symbol === asset) && (!side || p.side === side);
    const rows = candidates.filter((p) => {
      const c = contexts.get(p);
      return (
        matchesSelection(p) &&
        (!regime ||
          (regime === 'missing'
            ? !c
            : c &&
              (regime === 'volume'
                ? c.volumeRatio >= 2
                : regime === 'wide'
                  ? c.rangePct >= 1
                  : c.rangePct < 1)))
      );
    });
    if (showingOpen) {
      listing.append(el('p', tr('取込時点で保有中 ' + active.length + '件 ／ 該当 ' + rows.length +
        '件。最新の状態を確認するには履歴を再取得してください。', `Open at import ${active.length} · Matching ${rows.length}. Reload the history to check the latest status.`)));
    } else {
      const stats = gmtradeNative ? null : !comparison ? summarizePositions(rows, { exact: true })
        : reviewAmounts(rows.length === candidates.length ? comparison.stats : summarizeTrades(rows));
      const selectedCandidates=(comparison?.eligibleRows ?? scoped).filter(matchesSelection);
      const matched=selectedCandidates.filter(p=>contexts.get(p)).length;
      const withVolume=selectedCandidates.filter(p=>contexts.get(p)?.volumeRatio!=null).length;
      const average = similar ? stats?.mean : stats?.average;
      const totals = gmtradeNative ? gmtradeSummary(rows) : table(
        [tr('該当', 'Matches'), tr('純損益合計', 'Total net P&L'), tr('1回平均', 'Avg. per trade'), tr('最も低い損益', 'Lowest P&L'), tr('費用合計', 'Total costs')],
        [
          [
            tr(`${stats.count}件`, String(stats.count)),
            el('span', money(stats.total), sign(stats.total)),
            el('span', money(average), sign(average)),
            el('span', money(stats.worst), sign(stats.worst)),
            money(stats.cost),
          ],
        ]
      );
      if (!gmtradeNative) totals.classList.add('review-totals');
      listing.append(
        el(
          'p',
          tr(`決済済み ${historical.length}件 ／ 対象期間 ${selectedCandidates.length}件 ／ 現物足照合 ${matched}件 ／ 出来高比較 ${withVolume}件`,
            `Closed ${historical.length} · In scope ${selectedCandidates.length} · Spot matched ${matched} · Volume compared ${withVolume}`) +
            (native ? tr(' ／ 取込済みの決済のみ', ' · Imported closes only') : tr(` ／ 保有中 ${open}件`, ` · Open ${open}`))
        ),
        totals
      );
      listing.append(reviewBreakdown({file, account:sourceAccount, stored:[...all,...active], history:historical,asset,
        candidates:selectedCandidates, matches:rows, contexts,
        conditions:{similar, regime, reference}, state:breakdownState, gapsFor:context.missingTimes,
        inspect:p => detail(p,context,linkedPlans.get(p),demo ? 'demo' : 'live',perp,venue,historicalExits,newDetail(p.id),[...all,...active])}));
      if (similar && rows.length && !gmtradeNative) {
        listing.append(el('p',
          tr('勝ち ' + stats.wins + '件（平均 ' + difference(stats.winMean) + '） ／ 負け ' + stats.losses +
          '件（平均 ' + difference(stats.lossMean) + '） ／ 損益ゼロ ' + stats.flat + '件 ／ 下位10%平均 ' +
          difference(stats.tailMean) + '（' + stats.tailCount + '件）', `Wins ${stats.wins} (avg. ${difference(stats.winMean)}) · Losses ${stats.losses} (avg. ${difference(stats.lossMean)}) · Break-even ${stats.flat} · Worst 10% avg. ${difference(stats.tailMean)} (${stats.tailCount})`), 'review-similar'));
      }
    }
    if (!rows.length) {
      listing.append(el('p', tr('条件に合う建玉はありません。', 'No positions match these filters.')));
      return;
    }
    if (!showingOpen && (!gmtradeNative || rows.some(p => p.tradeNetExact != null))) {
      comparisonPanel.update(rows, perp, [...all, ...active]);
      listing.append(comparisonPanel.panel);
      // Earlier partial closes and costs on positions still open at the
      // selected cutoff can change a historical day's realized balance.
      guardPanel.update([...all, ...active], rows, linkedPlans, file.events.filter(e => e.allocation === 'account' && identity(e) === group));
      listing.append(guardPanel.panel);
    }
    if (!showingOpen) listing.append(behaviorReview({positions:historical,sample:rows,selected,demo,
      revision:demo ? null : journalBaseline(file,sourceAccount.venue,sourceAccount.account),
      feedbackPositions:()=>{
        const incomplete=new Set((file.bulkGaps ?? []).map(identity));
        return positions.closed.filter(p=>p.venue===sourceAccount.venue && p.account===sourceAccount.account &&
          (!similar || closedBy(p,cutoff)) && !incomplete.has(identity(p)) && !limitedCoverage.has(identity(p)));
      },
      planned:p=>!!linkedPlans.get(p)?.size,missing:limitedCoverage.has(group) || !!gaps?.length}));
    if (!showingOpen && gmtradeNative) {
      gmtradeBehaviorPanel ??= createGmtradeBehavior();
      gmtradeBehaviorPanel.update(historical,rows);
      listing.append(gmtradeBehaviorPanel.panel);
    } else if (!showingOpen) {
      streakPanel.update(historical, rows);
      listing.append(streakPanel.panel, previousResults(rows, historical));
    }
    if (!showingOpen && (!gmtradeNative || rows.some(p => p.tradeNetExact != null))) {
      lossPanel.update(historical, rows);
      listing.append(lossPanel.panel);
    }
    if (selected) {
      const index = rows.findIndex((p) => p.id === selected);
      if (index >= 0) page = Math.floor(index / pageSize);
    }
    page = Math.min(page, Math.floor((rows.length - 1) / pageSize));
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const tradeNet = gmtradeNative && rows.some(p => p.tradeNetExact != null);
    const live = !demo && !!globalThis.chrome?.runtime?.id;
    const history = el('section', null, 'trade-history');
    // Show actionable history before diagnostics and secondary analyses.
    // A comparison or replay still starts with its aggregate results.
    if (live && !similar) listing.prepend(history);
    else listing.append(history);
    history.append(el('h3', showingOpen ? tr('保有中の取引', 'Open positions') : tr('決済済みの取引', 'Closed positions')));
    if (live && visible.some(p => positionContexts(p, file))) history.append(el('p', showingOpen ? tr(
      '取引を選ぶと、新規時のAI講評と約定前後の市況・関連記事を確認できます。',
      'Select a trade for an AI review at entry, with market data and news before and after the fill.') : tr(
      '取引を選ぶと決済時のAI講評が開きます。新規時の講評にも切り替えられます。',
      'Select a trade for an AI review at close. Switch to At open to review the entry.'), 'trade-guide'));
    if (live && !showingOpen && !similar) {
      // Analyze the filtered account history before pagination, independently
      // of the live exchange preview and the selected individual position.
      trends ??= globalThis.PerpAtlasTrendUI.create({valid:current});
      trends.update({rows, source:'import', scope:[group, file.revision]});
      history.append(trends.node);
    }
    const grid = table(
      [showingOpen ? tr('開始 UTC', 'Opened (UTC)') : tr('決済 UTC', 'Closed (UTC)'), tr('銘柄・方向', 'Market and side'), showingOpen ? tr('保有数量', 'Open quantity') : gmtradeNative ? tr('費用前損益', 'Gross P&L') : tr('純損益', 'Net P&L'), ...(tradeNet ? [tr('取引純損益', 'Trade net P&L')] : []), ...(native ? [tr('明細数', 'Events')] : []), tr('注文計画', 'Order plan'), tr('直前値幅', 'Prior range'), tr('出来高¹', 'Volume¹')],
      visible.map((p) => {
        const c = contexts.get(p);
        const action = tradeButton(tradeTime(showingOpen ? p.openedAt : p.closedAt), selected === p.id,
          live && !!positionContexts(p, file));
        const linked = demo && p.events.some((e) => e.planId === reviewPlans[0].id);
        return [
          action,
          `${p.marketName ?? p.symbol} ${direction(p.side)}${linked ? tr(' · 計画例付き', ' · Sample plan') : ''}`,
          showingOpen ? quantity(p.quantityExact) : gmtradeNative ? el('span', money(p.grossExact), sign(p.gross))
            : el('span', money(p.netExact), sign(p.net)),
          ...(tradeNet ? [el('span', money(p.tradeNetExact), sign(p.tradeNetExact))] : []),
          ...(native ? [p.events.length] : []), linkLabel(linkStatus(linkedPlans.get(p))),
          c ? `${c.rangePct.toFixed(2)}%` : '—',
          c?.volumeRatio != null ? tr(`${formatVolumeRatio(c.volumeRatio)}倍`, `${formatVolumeRatio(c.volumeRatio)}×`) : '—',
        ];
      })
    );
    function toggleTrade(i) {
      const p = visible[i];
      selected = selected === p.id ? '' : p.id;
      reviewRequested = !!selected;
      draw();
      reviewRequested = false;
      if (selected) focusSection(listing.querySelector('.trade-history > .review-detail'), 'start');
      else listing.querySelectorAll('.trade-rows tbody button')[i]?.focus();
    }
    enableTradeRows(grid, toggleTrade);
    history.append(
      grid,
      el('small', tr('¹ 開始前の確定5分足の出来高 ÷ 直前12本の中央値。', '¹ Volume of the last closed 5-minute candle before entry divided by the median of the previous 12.'))
    );
    if (rows.length > pageSize) {
      const pager = el('div', null, 'review-tools');
      const prev = button(tr('前へ', 'Previous'), () => {
        page--;
        selected = '';
        draw();
      });
      const next = button(tr('次へ', 'Next'), () => {
        page++;
        selected = '';
        draw();
      });
      prev.disabled = page === 0;
      next.disabled = (page + 1) * pageSize >= rows.length;
      pager.append(prev, el('span', `${page + 1} / ${Math.ceil(rows.length / pageSize)}`), next);
      history.append(pager);
    }
    if (!showingOpen && !gmtradeNative) {
      const behavior = el('div');
      listing.append(behavior);
      import('./behavior.js')
        .then(({ renderBehavior }) => {
          if (current() && behavior.isConnected)
            renderBehavior(behavior, { positions: historical, sample: rows, demo });
        })
        .catch((error) => {
          behavior.textContent = tr(`再注文の振り返りを読み込めません。 ${error.message}`, `Cannot load the re-entry review. ${error.message}`);
        });
    }
    const pos = visible.find((p) => p.id === selected);
    if (pos) {
      const host = detail(pos, context, linkedPlans.get(pos), demo ? 'demo' : 'live', perp, venue,
        historicalExits, detailDraft, [...all, ...active], unallocatedReceipts(pos,file.events));
      history.append(host);
      const targets = positionContexts(pos, file);
      const scope = group;
      const heading = host.firstElementChild;
      heading.classList.add('trade-heading');
      heading.append(button(tr('取引履歴に戻る', 'Back to history'), event => {
        if (event.isTrusted && heading.isConnected) toggleTrade(visible.indexOf(pos));
      }));
      if (targets) {
        // A delayed plan or market response redraws the journal. Keep the
        // selection and its single review session only for the same ledger.
        const key = () => JSON.stringify([scope, pos.id, file.revision, pos.side, pos.openedAt, pos.closedAt]);
        if (!demo && fundamentals?.key === key()) host.children[1].after(fundamentals.node);
        else {
          fundamentals?.dispose();
          const widget = mountFundamentals(host, {
            ...targets, demo, side:pos.side, selectedByUser:reviewRequested,
            valid: target => current() && group === scope && selected === pos.id &&
              (demo || file.revision === target.owner.history) && identity(pos) === group,
          });
          fundamentals = { key:key(), node:host.querySelector('.fund-host'), dispose:widget.dispose,
            rebind() {
              this.key = key();
              widget.rebind(positionContexts(pos, file));
            } };
        }
        reviewRequested = false;
      }
      if (!demo) {
        host.append(planLinkControls(pos, detailDraft));
        mountReviewChat(container,{detail:host,position:pos,file,asOf:exitTime(),preview:previewChat,
          current:()=>current() && group===scope && identity(pos)===group && selected===pos.id});
      }
    }
  }

  if (!demo && !selection && !focusTrade && !focusPlan) mountAutoReview(container, venue, activitySymbol, token.signal);
  const stored = el('div', null, 'review-stored');
  stored.append(source, toolbar);
  const imports = el('div', null, 'review-imports');
  imports.append(account);
  toolbar.hidden = true;
  container.append(stored, status, controls, listing);
  if (!demo) {
    stored.after(imports);
    const input = el('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.setAttribute('aria-label', tr('正規化済みの履歴JSON', 'Normalized history JSON'));
    input.addEventListener('change', async () => {
      const version = ++importVersion;
      mountAccount();
      try {
        const chosen = input.files[0];
        if (!chosen) return;
        if (chosen.size > 5_000_000) throw new Error(tr('5 MB以下のJSONファイルを選択してください。', 'Choose a JSON file no larger than 5 MB.'));
        const [fences, contents] = await Promise.all([fileImportFences(),chosen.text()]);
        await accept(contents, version, {fileFences:fences});
      } catch (err) {
        status.textContent = tr(`取込を完了できませんでした。 ${err.message}`, `Import failed. ${err.message}`);
      }
      input.value = '';
    });
    const label = el('label', tr('履歴JSONを取り込む', 'Import history JSON'));
    label.append(input);
    const fileOptions = el('details', null, 'review-file-source');
    fileOptions.append(el('summary', tr('ファイルから取り込む', 'Import from file')), label, importHelp());
    imports.append(fileOptions);
    toolbar.append(
      button(tr('表示口座の履歴を消去', 'Delete this account’s history'), async () => {
        const target = group;
        if (!target || !await confirmAction(tr('表示中の口座の取込履歴をこの端末から削除しますか？', 'Delete the selected account’s imported history from this device?')) || target !== group || token.signal.aborted) return;
        const [selectedVenue, account, subaccount, ...lanes] = JSON.parse(target);
        const positions = new Set(file.nativePositions?.filter(p => identity(p) === target).map(p => p.position));
        const deleteRpc = selectedVenue === 'gmtrade' && !lanes.includes('file');
        importVersion++;
        mountAccount();
        try {
          const expectedRevision = file.revision;
          const rpcOwner = deleteRpc ? await rpcOwnerTag(account) : undefined;
          const deletePages = lanes.includes('file') ? undefined :
            tx => deleteHistoryPages(tx, { venue: selectedVenue, account, subaccount, positions, rpcOwner });
          const next = await editStore((old, _plan, discardReceipts) => {
            if (old.revision !== expectedRevision)
              throw new Error(tr('別の画面で履歴が更新されました。再度確認してください。', 'The history changed in another tab. Review it again.'));
            const removed = old.events.find(e => identity(e) === target);
            const book = old.bulkOrders?.find(b => identity({ venue:'bulk', account:b.account }) === target);
            if (book || (removed?.venue === 'bulk' && removed.subaccount == null && removed.importSource !== 'file'))
              discardReceipts(book?.account ?? removed.account);
            return { ...old, events: old.events.filter((e) => identity(e) !== target),
              syncPoints: (old.syncPoints ?? []).filter(point => !removed || !sameSource(point, removed)),
              nativePositions: (old.nativePositions ?? []).filter(p => identity(p) !== target),
              bulkGaps: (old.bulkGaps ?? []).filter(gap => identity(gap) !== target),
              bulkOrders: (old.bulkOrders ?? []).filter(book => identity({ venue:'bulk', account:book.account }) !== target),
              orderLinks: (old.orderLinks ?? []).filter((link) => identity(link) !== target) };
          }, { source: token, deletePages, purgeGroup: target, updateScopes: [{ venue: selectedVenue, account }] });
          if (current()) {
            apply(next);
            status.textContent = tr('口座の取込履歴を削除しました。', 'Deleted the imported account history.');
          }
        } catch (e) {
          status.textContent = tr(`削除を完了できませんでした。 ${e.message}`, `Could not delete the history. ${e.message}`);
        }
      })
    );
    let accountInquiry;
    function mountAccount() {
      accountInquiry?.abort();
      accountInquiry = new AbortController();
      const signal = AbortSignal.any([token.signal, accountInquiry.signal]);
      updateAccountSpot = null;
      const panel = venue === 'gmtrade' ? el('details', null, 'gmtrade-history') : el('div');
      account.replaceChildren(panel);
      const accountVersion = importVersion;
      if (venue === 'gmtrade') {
        import('./gmtrade.js').then(({ renderGmtrade }) => {
          if (current() && panel.isConnected)
            updateGmtradeSpot = renderGmtrade(panel, { spot, selection, spotCache, onSpotChange, signal, getHistory: () => file,
              onNativeImport: (batch, valid, scan, fences) => acceptNative(batch, valid, accountVersion, scan, fences) });
        }).catch(error => {
          panel.textContent = tr(`GMTrade履歴を読み込めません。 ${error.message}`, `Cannot load GMTrade history. ${error.message}`);
        });
        return;
      }
      import('./account.js')
        .then(({ renderAccount }) => {
          if (current() && panel.isConnected)
            updateAccountSpot = renderAccount(panel, { venue, spot, selection, spotCache, onSpotChange, signal,
              renderExit: renderNativeExit,
              onNativeImport: (batch, valid, scan) => acceptNative(batch, valid, accountVersion, scan),
              getHistory: () => file,
              onHistory: (input, keepExisting, bulk, source) => accept(input, accountVersion, { keepExisting, bulk, source, allowSettlements: venue === 'bulk' }) });
        })
        .catch((error) => {
          panel.textContent = tr(`口座の照会を開始できませんでした。 ${error.message}`, `Could not start the account lookup. ${error.message}`);
        });
    }
    mountAccount();
    localHistoryChanges.addEventListener('change', ({ detail: { history, fromJournal } }) => {
      if (!current() || history.revision === file?.revision) return;
      // Erasure already cancels the matching account form through its scoped
      // notification. Other wallets can finish a lookup against the new journal.
      if (fromJournal && !history.revision?.startsWith('erased/')) {
        importVersion++;
        mountAccount();
        selected = '';
        page = 0;
      }
      apply(history);
    }, { signal: token.signal });

  }
  try {
    apply(reviewHistory({ demo, venue, spot, perp, sourceSymbol }));
    if (selected) {
      const section = listing.querySelector(focusDetail ? '.review-detail' : '.review-comparison');
      if (section) focusSection(section, focusDetail ? 'start' : 'nearest');
      else if (focusDetail) {
        selected = '';
        status.textContent = tr('選択した取引を現在の履歴と照合できません。口座と絞り込み条件をご確認ください。', 'The selected trade is no longer in this view. Check the account and filters.');
      }
    }
  } catch (e) {
    status.textContent = tr(`履歴を開けませんでした。 ${e.message}`, `Cannot open history. ${e.message}`);
  }
}
