import {
  closedBy,
  demoHistory,
  demoOrderPlan,
  parseHistory,
  reconstructPositions,
  previousOutcomes,
  summarizePositions,
} from './review.js';
import { getPlan } from './storage.js';
import { compareExecution } from './plan-review.js';
import { orderIndex, indexPlanFills, retainOrderLinks, applyOrderLinks, eligiblePlans, confirmPlanOrder } from './plan-link.js';
import { bulkExitMarket, loadExitDay, PHOENIX_USD_ASSUMPTION } from './market.js';
import { replayExit } from './exit-replay.js';
import { reviewSpotWindows, backfillReviewSpot, reviewSpotCache } from './review-spot.js';
import { spotReferenceAsset, reviewMarkets } from './review-markets.js';
import { reviewAmounts, reviewUsd } from './review-money.js';
import { savedSimilar } from './similar-preview.js';
import { historyKey as STORE, reviewHistory, storedHistory } from './review-history.js';
import { accountKey as identity, similarTrades, summarizeTrades } from './similar-trades.js';

const pageSize = 20;
const activeViews = new WeakMap();
const direction = (side) => (side === 'long' ? 'ロング' : 'ショート');
const day = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const sign = (n) => (n < 0 ? 'review-negative' : n > 0 ? 'review-positive' : '');
const market = (p) => JSON.stringify([identity(p), p.symbol]);
const accountName = (p) => (p.subaccount ? `${p.account} / ${p.subaccount}` : p.account);

function el(tag, value, cls) {
  const node = document.createElement(tag);
  if (value != null) node.textContent = value;
  if (cls) node.className = cls;
  return node;
}
function choice(caption, choices, value, update) {
  const label = el('label', caption);
  const select = el('select');
  for (const [v, name] of choices) {
    const opt = el('option', name);
    opt.value = v;
    select.append(opt);
  }
  select.value = value;
  select.addEventListener('change', () => update(select.value));
  label.append(select);
  return label;
}
function table(headers, rows) {
  const region = el('div', null, 'review-scroll');
  const grid = el('table', null, 'review-table');
  const head = el('thead'),
    tr = el('tr');
  for (const h of headers) tr.append(el('th', h));
  head.append(tr);
  const body = el('tbody');
  for (const row of rows) {
    const r = el('tr');
    for (const cell of row) {
      const td = el('td');
      if (cell instanceof Node) td.append(cell);
      else td.textContent = cell;
      r.append(td);
    }
    body.append(r);
  }
  grid.append(head, body);
  region.append(grid);
  return region;
}
function button(caption, action) {
  const b = el('button', caption);
  b.type = 'button';
  b.addEventListener('click', action);
  return b;
}
function reviewIndex(file, plans, mode) {
  const positions = reconstructPositions(file);
  const indexedOrders = orderIndex(positions);
  file.orderLinks = retainOrderLinks(file.orderLinks, indexedOrders);
  applyOrderLinks(file.orderLinks, indexedOrders);
  return { positions, indexedOrders, linkedPlans: indexPlanFills(positions, plans, mode, indexedOrders) };
}

// Re-evaluate the link both when listing plans and when the user opens one.
// An import in another tab can change the order, account, or closing status.
export function planDestinations(plans) {
  const { linkedPlans } = reviewIndex(storedHistory(), plans, 'live');
  const matches = new Map();
  for (const [position, claims] of linkedPlans) {
    for (const [id, claim] of claims) {
      if (claim.plan) matches.set(id, claim.reason ? 'conflict' : position.closedAt == null ? 'open' : 'closed');
    }
  }
  return matches;
}

async function editStore(change, planId) {
  const perform = async () => {
    // Another tab may have removed the selected plan while we waited for the lock.
    const plan = planId ? await getPlan(planId) : null;
    if (planId && !plan) throw Error('保存済み計画が見つかりません。');
    const history = change(storedHistory(), plan);
    if (history.events.length > 30_000) throw new Error('保存済み履歴が30,000件を超えます。');
    history.revision = crypto.randomUUID();
    localStorage.setItem(STORE, JSON.stringify(history));
    return history;
  };
  return navigator.locks ? navigator.locks.request(STORE, perform) : perform();
}

const preciseQuantity = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 30 });
const money = value => reviewUsd(value, false);
const quantity = (value) => value == null || !Number.isFinite(Number(value)) ? '—' : preciseQuantity.format(value);
const difference = (value, format = money) => (Number(value) > 0 ? '+' : '') + format(value);
function linkStatus(claims) {
  if (!claims?.size) return '未照合';
  return [...claims.values()].some((claim) => claim.reason) ? '要確認' : '照合あり';
}

function renderAttribution(scenarios) {
  const block = el('section', null, 'review-attribution');
  block.append(el('h4', '純損益差の内訳'));
  const effects = [
    ['数量', 'size'], ['入口価格', 'entry'], ['出口価格', 'exit'], ['費用', 'cost'],
    ['決済集計・丸めの差', 'residual'], ['純損益差', 'delta'],
  ];
  if (scenarios.some(row => row.attribution)) {
    block.append(
      table(
        ['損益への影響', ...scenarios.map(row => row.key === 'takeProfit' ? '利確計画比' : '損切計画比')],
        effects.map(([label, key]) => [label, ...scenarios.map(row => {
          const amount = key === 'delta' ? row.net.delta : row.attribution?.[key];
          return el('span', difference(amount), sign(amount));
        })])
      ),
      el('small', '計画の値幅で数量差を計算し、成立数量で入口と出口の価格差を計算します。計画価格には滑りを反映しています。費用が予定より少ないと損益にはプラスです。表示は項目ごとに丸めています。')
    );
  }
  if (scenarios.some(row => !row.attribution))
    block.append(el('small', '保存時の試算条件または決済数量を照合できないシナリオは内訳を保留します。'));
  return block;
}

function comparePlans(p, claims) {
  const section = el('section', null, 'review-plan review-comparison');
  section.append(el('h4', '注文時の計画と約定'));
  if (!claims?.size)
    section.append(el('p', '計画未照合。入口の注文IDで保存計画を選ぶか、取込明細に planId を指定してください。'));
  for (const [id, claim] of claims ?? []) {
    if (claim.reason) {
      section.append(el('p', '計画 ' + id + ' の照合を保留しました。' + claim.reason));
      continue;
    }
    const { plan, fills } = claim;
    const report = compareExecution(p, plan, fills);
    if (plan.example)
      section.append(el('p', 'デモ用の注文計画。入口前に固定したシナリオと架空の約定を比較します。'));
    const label = fills.some((e) => e.confirmedOrder) ? '本人が照合した注文 ' + fills[0].orderId + ' ／ 計画 ' :
      '明細が指定した計画 ';
    section.append(
      el('p', label + id + '　' + day(plan.time) + ' UTC'),
      ...(plan.capture ? [el('p', '取引所の注文ボタン操作時刻 ' + day(plan.time) + ' UTC · ' +
        (plan.status === 'no-estimate' ? '操作時点の試算なし' : '表示中の試算を記録'))] : []),
      ...(plan.usdAssumption ? [el('p', plan.usdAssumption)] : []),
      table(
        ['入口 · ' + fills.length + '約定', '注文時の計画', '対応する実約定', '実績 − 計画'],
        [
          ['数量（' + plan.symbol + '）', report.quantity, quantity],
          ['元本 / 約定代金', report.value, money],
          ['入口価格 / 加重平均', report.price, money],
        ].map(([title, row, format]) => [title, format(row.planned), format(row.actual), difference(row.delta, format)])
      )
    );
    if (plan.similarSnapshot) section.append(savedSimilar(plan.similarSnapshot));
    const delta = report.quantity.delta;
    let summary = '入口の約定手数料 ' + money(report.fees) + '。';
    if (delta == null && plan.capture?.purpose !== 'reverse')
      summary += 'USD建ての計画は約定代金で比較します。数量の未成立分は判定できません。';
    else if (Number(delta) < 0)
      summary += '計画数量のうち未確認 ' + quantity(delta.slice(1)) + ' ' + plan.symbol + '。残注文や取消の有無は取引所で確認してください。';
    else if (Number(delta) > 0)
      summary += '計画数量を ' + quantity(delta) + ' ' + plan.symbol + ' 超えています。';
    else if (delta === '0') summary += '計画数量と成立数量が一致しました。';
    section.append(el('p', summary));
    if (report.reason) {
      section.append(el('small', report.reason));
      continue;
    }
    section.append(
      el('p', '実際の平均出口 ' + money(p.avgExit) + ' ／ 費用合計 ' + money(p.costExact) +
        ' ／ 実現純損益 ' + money(p.netExact) + '。保存時の過去局面の平均 ' + money(plan.mean) + '。'),
      table(
        ['出口シナリオ', '計画価格', '予定費用', '費用差', '予定純損益', '純損益差'],
        report.scenarios.map((row) => [
          row.key === 'takeProfit' ? '利確' : '損切', money(row.price),
          money(row.cost.planned), difference(row.cost.delta), money(row.net.planned),
          el('span', difference(row.net.delta), sign(row.net.delta)),
        ])
      ),
      el('small', '差は実績から保存時の計画全額を引いた値です。数量差も含みます。費用は支払が正、受取が負で、滑りは価格に反映します。')
    );
    section.append(renderAttribution(report.scenarios));
    if (report.scenarios.some((row) => row.cost.planned == null))
      section.append(el('small', '保存時の費用を再現できないため、該当する費用差は保留しました。'));
    else section.append(el('small', '計画の保有時間 ' + plan.holdMinutes + '分、片道手数料 ' + quantity(plan.feeBps) +
      ' bp、滑り ' + quantity(plan.slippageBps) + ' bp、1時間の保有費用 ' + quantity(plan.carryBpsPerHour) + ' bp。'));
  }
  return section;
}

function detail(p, context, claims, mode, perp, venue, asOf, historicalExits, draft) {
  const section = el('div', null, 'review-detail');
  section.append(
    el('h4', `${p.symbol} · ${direction(p.side)}`),
    el('p', day(p.openedAt) + ' UTC → ' + (p.closedAt == null ? '保有中（取込時点）' : day(p.closedAt) + ' UTC') +
      '　' + accountName(p)),
    p.closedAt == null
      ? el('p', '累計成立数量 ' + quantity(p.entryQtyExact) + ' ／ 決済済み数量 ' + quantity(p.exitQtyExact) +
        ' ／ 保有数量 ' + quantity(p.quantityExact) + '。決済済みの集計には含めません。')
      : el('p', `純損益 ${difference(p.netExact)} ／ 値動きによる損益 ${money(p.grossExact)} ／ 手数料 ${money(p.feesExact)}・資金調達 ${money(p.fundingExact)}・借入 ${money(p.borrowExact)}`),
    table(
      ['時刻 UTC', '明細', '数量 @ USD / 受払費用', '手数料', '直前の現物値幅', '注文ID', '元明細ID'],
      p.events.map((e) => {
        const c = context({ ...p, openedAt: e.time });
        return [
          day(e.time),
          e.action,
          e.type === 'fill'
            ? `${quantity(e.quantity)} @ ${money(e.price)}`
            : money(e.amount),
          e.type === 'fill' ? money(e.fee) : '—',
          c ? `${c.rangePct.toFixed(2)}%` : '—',
          e.orderId ?? '—',
          e.id,
        ];
      })
    ),
    comparePlans(p, claims)
  );
  if (p.settlementSource === 'BULK closed positions')
    section.append(el('p', '建玉の損益・手数料・資金調達にはBULKの決済集計を使用しています。反転約定の手数料は建玉ごとの配分と元明細の金額が異なる場合があります。'));
  if (p.closedAt != null) section.append(exitScenario(p, mode, perp, venue, asOf, historicalExits, draft));
  return section;
}

function exitScenario(p, mode, perp, venue, asOf, historicalExits, draft = {}) {
  // A background refresh can redraw the detail while a day of candles is
  // loading. Reuse this position's controls and the request they own.
  if (draft.exit) {
    draft.exit.refresh(perp, asOf);
    return draft.exit.section;
  }
  const replay = el('section', null, 'review-plan');
  replay.append(el('h4', '実際の入口で出口を変える'));
  const output = el('div');
  const contract = mode === 'live' && venue === 'bulk' ? bulkExitMarket(p.symbol) :
    mode === 'live' && venue === 'phoenix' && p.symbol === 'SOL' ? 'SOL' : null;
  const exchangeName = venue === 'phoenix' ? 'Phoenix' : 'BULK';
  const asset = venue === 'bulk' && contract ? contract.slice(0, -4) : 'SOL';
  let baseBars = asset === 'SOL' ? perp : [];
  const pastBars = historicalExits.bars.get(contract) ?? new Map();
  if (contract) historicalExits.bars.set(contract, pastBars);
  let exitRequest = 0, loading = false;
  const update = (minutes) => {
    loading = false;
    const version = ++exitRequest;
    const result = replayExit({ position: p, perp: [...baseBars, ...pastBars.values()], venue, symbol: asset, holdMinutes: Number(minutes), asOf });
    output.replaceChildren();
    if (result.status === 'held') {
      output.append(el('p', '試算保留　' + result.reason));
      if (contract && result.missingExitBarAt != null) {
        const load = button(exchangeName + 'の出口日の5分足を取得', async () => {
          loading = load.disabled = true;
          const message = el('p', exchangeName + 'の' + contract + '確定足を照会しています。');
          output.append(message);
          try {
            const bars = await loadExitDay(venue, contract, result.missingExitBarAt, { signal: historicalExits.signal });
            if (historicalExits.signal.aborted || !output.isConnected || version !== exitRequest) return;
            if (!bars.some((b) => b.time === result.missingExitBarAt)) throw new Error('この日の履歴に出口の確定5分足がありません。');
            for (const bar of bars) pastBars.set(bar.time, bar);
            update(minutes);
          } catch (error) {
            if (!historicalExits.signal.aborted && version === exitRequest) message.textContent = error.message;
          } finally {
            if (version === exitRequest) loading = false;
            load.disabled = false;
          }
        });
        output.append(load);
      }
    } else {
      output.append(
        table(
          ['仮想の純損益', '実際との差', '出口価格', '出口 UTC'],
          [[money(result.net), money(result.difference), money(result.exitPrice), day(result.exitTime)]]
        )
      );
      if (contract && pastBars.has(result.exitTime))
        output.append(el('small', '出口の出典　' + exchangeName + '公開' + contract + '約定足 · ' + day(result.exitTime) + ' UTC開始'));
      for (const assumption of Array.isArray(result.assumptions) ? result.assumptions : [result.assumptions])
        output.append(el('small', assumption));
    }
  };
  const fields = el('div', null, 'review-tools');
  fields.append(
    choice(
      '出口を試す保有時間',
      [5, 15, 30, 60].map((v) => [String(v), v + ' 分']),
      '15',
      update
    )
  );
  replay.append(fields, output);
  update(15);
  draft.exit = {
    section: replay,
    refresh(bars, time) {
      asOf = time;
      if (asset === 'SOL') baseBars = bars;
      if (!loading) update(fields.querySelector('select').value);
    },
  };
  if (venue === 'phoenix') replay.append(el('small', PHOENIX_USD_ASSUMPTION));
  return replay;
}

function previousResults(rows, all) {
  const details = el('details', null, 'review-help');
  details.append(el('summary', '直前に決済した取引の勝敗別に比較'));
  const outcomes = previousOutcomes(all);
  const groups = [
    ['win', '利益の後'],
    ['loss', '損失の後'],
    ['flat', '損益ゼロの後'],
    ['unknown', '初回・順序不明'],
  ];
  details.append(
    table(
      ['直前の決済', '件数', '純損益合計', '1回平均', '最も低い損益', '費用合計'],
      groups.map(([k, label]) => {
        const s = summarizePositions(rows.filter((p) => outcomes.get(p.id) === k), { exact: true });
        return [label, s.count, money(s.total), money(s.average), money(s.worst), money(s.cost)];
      })
    ),
    el('small', '同じ口座で各建玉の開始より前に決済した直近の1件を使用。取込履歴に含まれる取引が対象です。')
  );
  return details;
}

function importHelp() {
  const help = el('details', null, 'review-help');
  const example = demoHistory(Date.UTC(2026, 11, 1), 'bulk');
  help.append(
    el('summary', '取込ファイルの形式'),
    el(
      'p',
      '現物を裏付けとする数量単位とUSD建てに正規化した片建ての履歴を使います。各市場の建玉ゼロから全約定と費用を含め、同時刻は執行順に並べてください。費用は支払が正、受取が負です。'
    ),
    el(
      'p',
      '同じ取引所・口座・サブ口座・銘柄の既存履歴をファイルの全期間で置き換えます。サブ口座があれば subaccount を指定してください。USD金額・数量は小数18桁までの文字列でも入力できます。'
    ),
    el(
      'p',
      '注文IDは orderId に文字列で指定します。計画IDを planId に指定する場合は、同じ注文の新規・増玉の全約定に付けてください。決済には付けません。'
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
  activeViews.get(container)?.token.abort();
  activeViews.delete(container);
  container.replaceChildren();
}

export function renderReview(
  container,
  { plans = [], spot = [], perp = [], venue = '', demo = false, selection = null, focusPlan = null, spotCache = reviewSpotCache(), preserveView = false } = {}
) {
  // A delayed market or plan read should preserve what is open now, including
  // a manual close or a switch to a different account after following a plan.
  const previous = preserveView && activeViews.get(container);
  if (previous && previous.demo === demo && !focusPlan && previous.venue === venue &&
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
  let similar = Number.isFinite(cutoff), range = selection?.range === 'all' ? 'all' : '100', group = selection?.group, asset = '',
    side = selection?.side ?? '', regime = '', planFilter = '', page = 0, selected = selection?.positionId ?? '';
  let detailDraft, updateAccountSpot, updateGmtradeSpot;
  activeViews.set(container, { token, venue, demo, selection, refresh, perp });
  const groupName = demo ? 'デモ口座 · 架空の約定' : '端末に保存した口座履歴';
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
  let spotRun, spotStatus = '';
  function cancelSpot() {
    if (spotRun) {
      spotRun.abort();
      refreshSpotContext();
    }
    spotRun = null;
    spotStatus = '';
  }
  token.signal.addEventListener('abort', cancelSpot, { once: true });
  const historicalExits = { bars: new Map(), signal: token.signal };
  const nativeExits = new WeakMap();
  function renderNativeExit(position) {
    const draft = {};
    const section = exitScenario(position, 'live', perp, venue, cutoff ?? Date.now(), historicalExits, draft);
    nativeExits.set(section, draft.exit.refresh);
    return section;
  }
  let reviewPlans = demo ? [demoOrderPlan(venue), ...plans] : plans;
  // Keep the mounted form, pending account requests and backfilled history.
  // The plan list and market data finish independently of user interactions.
  function refresh(nextPlans, nextSpot, nextPerp) {
    reviewPlans = demo ? [demoOrderPlan(venue), ...nextPlans] : nextPlans;
    const changed = perp !== nextPerp;
    perp = nextPerp;
    if (spot !== nextSpot && (spot.length || nextSpot.length)) {
      spot = nextSpot;
      spotCache.setSource(spot);
      refreshSpotContext();
    }
    if (changed) {
      for (const section of account.querySelectorAll('section.review-plan'))
        nativeExits.get(section)?.(perp, cutoff ?? Date.now());
    }
    if (!positions) return;
    linkedPlans = indexPlanFills(positions, reviewPlans, demo ? 'demo' : 'live', indexedOrders);
    draw();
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
    cancelSpot();
    detailDraft = null;
    file = next;
    ({ positions, indexedOrders, linkedPlans } = reviewIndex(file, reviewPlans, demo ? 'demo' : 'live'));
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
      } else status.textContent = 'この計画に対応する約定を確認できません。履歴と注文IDをご確認ください。';
    }
    draw();
  }
  async function accept(input, version = importVersion, { keepExisting, allowSettlements = false } = {}) {
    const imported = parseHistory(input, { allowSettlements });
    if (!imported.events.length) throw new Error('取込ファイルに明細がありません。');
    reconstructPositions(imported);
    const touched = new Set(imported.events.map(market));
    const expectedRevision = file?.revision ?? null;
    const next = await editStore((old) => {
      if (!current() || version !== importVersion || expectedRevision !== old.revision)
        throw new Error('表示または保存対象が切り替わりました。');
      const kept = keepExisting ? keepExisting(old, imported) : old.events.filter((e) => !touched.has(market(e)));
      const combined = parseHistory({ ...old, events: [...kept, ...imported.events] }, { allowSettlements: true });
      const orderLinks = retainOrderLinks(old.orderLinks, orderIndex(reconstructPositions(combined)));
      return { ...combined, orderLinks };
    });
    if (current()) {
      const target = imported.events.find((e) => !venue || e.venue === venue);
      if (target) group = identity(target);
      page = 0;
      selected = '';
      apply(next);
      status.textContent = target
        ? `${imported.events.length}件の明細を保存しました。`
        : `${imported.events.length}件の明細を保存しました。該当する取引所に切り替えてください。`;
    }
  }

  function planLinkControls(p, draft) {
    const section = el('div', null, 'review-plan');
    draft.form = section;
    const rows = [...indexedOrders.values()].filter((o) => o.position === p && o.fills.every((f) => !f.planId));
    const existing = file.orderLinks.filter((link) => link.positionId === p.id);
    const version = file.revision;
    async function saveChange(orderId, plan, remove) {
      try {
        const next = await editStore((old, storedPlan) => {
          if (!current() || version !== old.revision || selected !== p.id || draft !== detailDraft ||
              !draft.form.isConnected || (!remove && (draft.orderId !== orderId || draft.planId !== plan.id)))
            throw Error('履歴または表示中の建玉が変わりました。選び直してください。');
          const links = file.orderLinks;
          if (remove) return { ...old, orderLinks: links.filter((l) => l.positionId !== p.id || l.orderId !== orderId) };
          return { ...old, orderLinks: [...links, confirmPlanOrder(storedPlan, p, orderId, indexedOrders, old, links)] };
        }, plan?.id);
        if (current()) {
          planFilter = '';
          apply(next);
          status.textContent = remove ? '本人による注文と計画の照合を解除しました。' : '選択した注文と計画の照合を保存しました。';
        }
      } catch (error) { if (current()) status.textContent = error.message; }
    }
    for (const link of existing)
      section.append(button('注文 ' + link.orderId + ' と計画の照合を解除', () => saveChange(link.orderId, null, true)));
    if (!rows.length || !reviewPlans.length) {
      draft.planId = '';
      return section;
    }
    const fields = el('div', null, 'review-tools'), planField = el('div');
    const orders = new Map(rows.map((o) => [o.fills[0].orderId, o.fills]));
    function selectOrder(id) {
      if (draft.orderId !== id) draft.planId = '';
      draft.orderId = id;
      planField.replaceChildren();
      if (!orders.has(id)) return;
      const candidates = eligiblePlans(reviewPlans, p, orders.get(id), file, file.orderLinks);
      if (!candidates.length) {
        draft.planId = '';
        planField.append(el('p', 'この入口までに保存した同じ市場・方向の未照合計画はありません。'));
        return;
      }
      let chosen = candidates.find(v => v.id === draft.planId);
      if (!chosen) draft.planId = '';
      const confirmButton = button('この注文と計画を照合して保存', () => { if (chosen) saveChange(id, chosen, false); });
      confirmButton.disabled = !chosen;
      planField.append(choice('保存済みの計画', [['', '選択してください'], ...candidates.map((v) =>
        [v.id, day(v.time) + ' UTC ／ ' + money(v.notional) + ' ／ ' + v.id])], draft.planId, (planId) => {
        draft.planId = planId;
        chosen = candidates.find((v) => v.id === planId);
        confirmButton.disabled = !chosen;
      }), confirmButton);
    }
    const orderInput = choice('入口の注文ID', [['', '選択してください'], ...[...orders].map(([id, fills]) =>
      [id, id + ' ／ ' + day(fills[0].time) + ' UTC ／ ' + fills.length + '約定'])], draft.orderId ?? '', selectOrder);
    if (orders.has(draft.orderId)) selectOrder(draft.orderId);
    fields.append(orderInput, planField);
    section.append(el('h4', '注文IDで計画を照合'), fields);
    return section;
  }

  function draw() {
    source.textContent = groupName;
    if (similar) source.append(' ／ 選択足 ' + day(selection.start) + ' UTC開始、決済締切 ' + day(cutoff) +
      ' UTC。' + (side ? direction(side) : '両方向') + 'の取引を、入口直前の確定SOL現物5分足で照合します。');
    if (detailDraft?.positionId !== selected) detailDraft = { positionId: selected };
    controls.replaceChildren();
    listing.replaceChildren();
    const groups = new Map(
      file.events.filter((e) => !venue || e.venue === venue).map((e) => [identity(e), e])
    );
    // Only a first visit may choose the default. If a prior account was
    // removed, never show or delete another account's trades in its place.
    if (group === undefined) group = groups.keys().next().value;
    if (!groups.size) {
      if (group !== undefined) group = '';
      listing.append(el('p', 'この取引所の履歴はまだありません。'));
      return;
    }
    if (!groups.has(group)) group = '';
    const accounts = [...groups].map(([id, p]) => [id, accountName(p)]);
    if (!group) accounts.unshift(['', '口座を選択']);
    controls.append(choice('口座', accounts, group, redraw((v) => {
      group = v;
      asset = '';
    })));
    if (!group) {
      listing.append(el('p', '参照していた口座の履歴が変更されました。口座を選んでください。'));
      return;
    }
    const active = positions.open.filter((p) => identity(p) === group).sort((a, b) => b.openedAt - a.openedAt);
    const all = positions.closed.filter((p) => identity(p) === group);
    const allowOpen = !similar && active.length > 0;
    if (!allowOpen && range === 'open') range = '100';
    if (allowOpen && !all.length) range = 'open';
    const showingOpen = range === 'open';
    controls.append(
      choice(
        '期間',
        [
          ...(all.length || !allowOpen ? [['100', '直近100件'], ['all', '取得済み全期間']] : []),
          ...(allowOpen ? [['open', '保有中（取込時点）']] : []),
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
        '銘柄',
        [['', 'すべて'], ...symbols.map((s) => [s, s])],
        asset,
        redraw((v) => {
          asset = v;
        })
      ),
      choice(
        '方向',
        [
          ['', 'すべて'],
          ['long', 'ロング'],
          ['short', 'ショート'],
        ],
        side,
        redraw((v) => {
          side = v;
        })
      ),
      choice(
        '注文計画',
        [['', 'すべて'], ['照合あり', '照合あり'], ['未照合', '未照合'], ['要確認', '要確認']],
        planFilter,
        redraw((v) => { planFilter = v; })
      ),
      choice(
        '開始直前の現物',
        [
          ['', 'すべて'],
          ['wide', '値幅 1%以上'],
          ['quiet', '値幅 1%未満'],
          ['volume', '出来高 2倍以上'],
          ['missing', '未照合'],
        ],
        regime,
        redraw((v) => {
          regime = v;
        })
      )
    );
    const contexts = new Map(scoped.map((p) => [p, context(p)]));
    const decision = similar ? { symbol: 'SOL', openedAt: cutoff } : null;
    const reference = decision && context(decision);
    if (!demo) {
      const lookups = decision ? [decision, ...scoped] : scoped;
      const assets = [...new Set(lookups.map(spotReferenceAsset).filter(Boolean))];
      const windows = assets.flatMap(key => reviewSpotWindows(lookups, context, Date.now(), key, selected, spotCache.checked.get(key))
        .map(([until,times]) => [until,times,key]));
      if (windows.length && !spotRun) {
        const title = assets.length === 1 && assets[0] === 'SOL' ? '過去のSOL現物足を取得' : '銘柄別の過去の現物足を取得';
        controls.append(button(title, async () => {
          if (spotRun || !current()) return;
          const run = new AbortController();
          spotRun = run;
          spotStatus = 'CoinGeckoの銘柄別の現物足を照会しています。';
          draw();
          let completed = 0;
          function progress(text) {
            spotStatus = text;
            const line = listing.querySelector('[data-spot-progress]');
            if (line) line.textContent = text;
          }
          const result = await backfillReviewSpot(windows, {
            signal: run.signal,
            onRateLimit(ms, count) {
              progress('公開現物APIの利用制限　' + count + ' / ' + windows.length + '期間を取得しました。' +
                Math.ceil(ms / 1000) + '秒後に残りの照会を再開します。');
            },
            onWindow(bars, key, times) {
              spotCache.add(bars, key, times);
              progress('公開現物足を照会中　' + (++completed) + ' / ' + windows.length + '期間');
            },
          });
          if (!current() || spotRun !== run) return;
          spotRun = null;
          refreshSpotContext();
          spotStatus = '現物足の照会 ' + result.completed + '/' + windows.length + '期間' +
            (result.lastError ? ' · ' + result.lastError.replace(/。$/, '') : '') + '。公開履歴にない足は未照合です。';
          draw();
        }));
      }
      if (spotRun) controls.append(button('現物足の照会を中断', () => {
        cancelSpot();
        spotStatus = '照会を中断しました。取得できた期間を表示しています。';
        draw();
      }));
      if (assets.length) listing.append(el('small',
        'CoinGecko（GeckoTerminal）参照プール　' + assets.map(k => reviewMarkets[k].label).join('、') +
        '。開始前に閉じたUSD換算の5分足を照合し、足の確定時に利用可能と仮定します。'));
      const withoutSource = [...new Set(scoped.filter(p => !spotReferenceAsset(p)).map(p => p.symbol))];
      if (withoutSource.length) listing.append(el('p',
        '対応する現物参照系列が未登録の銘柄　' + withoutSource.slice(0, 10).join('、') +
        (withoutSource.length > 10 ? ' ほか' + (withoutSource.length - 10) + '銘柄' : '') + '。'));
      if (spotStatus) {
        const progress = el('p', spotStatus, 'review-status');
        progress.dataset.spotProgress = '';
        listing.append(progress);
      }
    }
    if (cutoff != null)
      controls.append(
        choice(
          '選択足との比較',
          [
            ['on', '似た局面のみ'],
            ['off', '絞り込みを解除'],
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
          ? '現物足・出来高の不足で照合保留'
          : `${reference.move > 0 ? '上昇' : reference.move < 0 ? '下落' : '横ばい'}・出来高が直前中央値の1倍${reference.volumeRatio >= 1 ? '以上' : '未満'}`;
      listing.append(
        el(
          'p',
          `決済締切 ${day(cutoff)} UTC。直前の確定現物5分足（${ref}）と、各取引の開始直前の5分足で騰落方向と出来高区分を比較します。`
        )
      );
    }
    const comparison = similar
      ? similarTrades({ closed: all, group, selection: { cutoff, side, reference }, range, context: p => contexts.get(p) })
      : null;
    const candidates = comparison?.rows ?? scoped;
    const rows = candidates.filter((p) => {
      const c = contexts.get(p);
      return (
        (!planFilter || linkStatus(linkedPlans.get(p)) === planFilter) &&
        (!asset || p.symbol === asset) &&
        (!side || p.side === side) &&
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
      listing.append(el('p', '取込時点で保有中 ' + active.length + '件 ／ 該当 ' + rows.length +
        '件。最新の状態を確認するには履歴を再取得してください。'));
    } else {
      const stats = !comparison ? summarizePositions(rows, { exact: true })
        : reviewAmounts(rows.length === candidates.length ? comparison.stats : summarizeTrades(rows));
      listing.append(
        el(
          'p',
          `決済済み ${historical.length}件 ／ 対象期間 ${scoped.length}件 ／ 現物足照合 ${[...contexts.values()].filter(Boolean).length}件 ／ 出来高比較 ${[...contexts.values()].filter(c => c?.volumeRatio != null).length}件 ／ 保有中 ${open}件`
        ),
        table(
          ['該当', '純損益合計', '1回平均', '最も低い損益', '費用合計'],
          [
            [
              `${stats.count}件`,
              el('span', money(stats.total), sign(stats.total)),
              money(similar ? stats.mean : stats.average),
              money(stats.worst),
              money(stats.cost),
            ],
          ]
        )
      );
      if (similar && rows.length) {
        listing.append(el('p',
          '勝ち ' + stats.wins + '件（平均 ' + difference(stats.winMean) + '） ／ 負け ' + stats.losses +
          '件（平均 ' + difference(stats.lossMean) + '） ／ 損益ゼロ ' + stats.flat + '件 ／ 下位10%平均 ' +
          difference(stats.tailMean) + '（' + stats.tailCount + '件）', 'review-similar'));
      }
    }
    if (!rows.length) {
      listing.append(el('p', '条件に合う建玉はありません。'));
      return;
    }
    if (!showingOpen) listing.append(previousResults(rows, historical));
    if (selected) {
      const index = rows.findIndex((p) => p.id === selected);
      if (index >= 0) page = Math.floor(index / pageSize);
    }
    page = Math.min(page, Math.floor((rows.length - 1) / pageSize));
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const grid = table(
      [showingOpen ? '開始 UTC' : '決済 UTC', '銘柄・方向', showingOpen ? '保有数量' : '純損益', '注文計画', '直前値幅', '出来高¹'],
      visible.map((p) => {
        const c = contexts.get(p);
        const action = button(day(showingOpen ? p.openedAt : p.closedAt), () => {
          selected = selected === p.id ? '' : p.id;
          draw();
          if (selected) listing.querySelector('.review-detail')?.scrollIntoView({ block: 'nearest' });
        });
        action.setAttribute('aria-expanded', String(selected === p.id));
        const linked = demo && p.events.some((e) => e.planId === reviewPlans[0].id);
        return [
          action,
          `${p.symbol} ${direction(p.side)}${linked ? ' · 計画例付き' : ''}`,
          showingOpen ? quantity(p.quantityExact) : el('span', money(p.netExact), sign(p.net)),
          linkStatus(linkedPlans.get(p)),
          c ? `${c.rangePct.toFixed(2)}%` : '—',
          c?.volumeRatio != null ? `${c.volumeRatio.toFixed(2)}倍` : '—',
        ];
      })
    );
    listing.append(
      grid,
      el('small', '¹ 開始前の確定5分足の出来高 ÷ 直前12本の中央値。日時を選ぶと実約定と費用が開きます。')
    );
    if (rows.length > pageSize) {
      const pager = el('div', null, 'review-tools');
      const prev = button('前へ', () => {
        page--;
        selected = '';
        draw();
      });
      const next = button('次へ', () => {
        page++;
        selected = '';
        draw();
      });
      prev.disabled = page === 0;
      next.disabled = (page + 1) * pageSize >= rows.length;
      pager.append(prev, el('span', `${page + 1} / ${Math.ceil(rows.length / pageSize)}`), next);
      listing.append(pager);
    }
    if (!showingOpen) {
      const behavior = el('div');
      listing.append(behavior);
      import('./behavior.js')
        .then(({ renderBehavior }) => {
          if (current() && behavior.isConnected)
            renderBehavior(behavior, { positions: historical, sample: rows, demo });
        })
        .catch((error) => {
          behavior.textContent = `再注文の振り返りを読み込めません。 ${error.message}`;
        });
    }
    const pos = visible.find((p) => p.id === selected);
    if (pos)
      listing.append(
        detail(
          pos,
          context,
          linkedPlans.get(pos),
          demo ? 'demo' : 'live',
          perp,
          venue,
          similar ? cutoff : demo ? asOf + 300_000 : Date.now(),
          historicalExits,
          detailDraft
        )
      );
    if (pos && !demo) listing.querySelector('.review-detail')?.append(planLinkControls(pos, detailDraft));
  }

  container.append(source, toolbar, status, account, controls, listing);
  if (!demo) {
    const input = el('input');
    input.type = 'file';
    input.accept = '.json,application/json';
    input.setAttribute('aria-label', '正規化済みの履歴JSON');
    input.addEventListener('change', async () => {
      const version = ++importVersion;
      mountAccount();
      try {
        const chosen = input.files[0];
        if (!chosen) return;
        if (chosen.size > 5_000_000) throw new Error('5 MB以下のJSONファイルを選択してください。');
        await accept(await chosen.text(), version);
      } catch (err) {
        status.textContent = `取込を完了できませんでした。 ${err.message}`;
      }
      input.value = '';
    });
    const label = el('label', '履歴JSONを取り込む');
    label.append(input);
    toolbar.append(
      label,
      button('表示口座の履歴を消去', async () => {
        if (!group || !confirm('表示中の口座の取込履歴をこの端末から削除しますか？')) return;
        const target = group;
        importVersion++;
        mountAccount();
        try {
          const expectedRevision = file.revision;
          const next = await editStore((old) => {
            if (old.revision !== expectedRevision)
              throw new Error('別の画面で履歴が更新されました。再度確認してください。');
            return { ...old, events: old.events.filter((e) => identity(e) !== target),
              orderLinks: (old.orderLinks ?? []).filter((link) => identity(link) !== target) };
          });
          if (current()) {
            apply(next);
            status.textContent = '口座の取込履歴を削除しました。';
          }
        } catch (e) {
          status.textContent = `削除を完了できませんでした。 ${e.message}`;
        }
      })
    );
    container.append(importHelp());
    function mountAccount() {
      updateAccountSpot = null;
      const panel = el('div');
      account.replaceChildren(panel);
      const accountVersion = importVersion;
      import('./account.js')
        .then(({ renderAccount }) => {
          if (current() && panel.isConnected)
            updateAccountSpot = renderAccount(panel, { venue, spot, selection, spotCache, onSpotChange, signal: token.signal,
              renderExit: renderNativeExit,
              onHistory: (input, keepExisting) => accept(input, accountVersion, { keepExisting, allowSettlements: venue === 'bulk' }) });
        })
        .catch((error) => {
          panel.textContent = `口座の照会を開始できませんでした。 ${error.message}`;
        });
    }
    mountAccount();
    if (venue === 'gmtrade') {
      const panel = el('div');
      controls.before(panel);
      import('./gmtrade.js')
        .then(({ renderGmtrade }) => {
          if (current() && panel.isConnected)
            updateGmtradeSpot = renderGmtrade(panel, { spot, selection, spotCache, onSpotChange, signal: token.signal });
        })
        .catch((error) => {
          panel.textContent = `GMTrade履歴を読み込めません。 ${error.message}`;
        });
    }
    window.addEventListener(
      'storage',
      (event) => {
        if ((event.key !== STORE && event.key !== null) || !current()) return;
        importVersion++;
        mountAccount();
        selected = '';
        page = 0;
        try {
          apply(storedHistory());
          status.textContent = '別の画面で更新された口座履歴を読み込みました。';
        } catch (error) {
          cancelSpot();
          positions = file = null;
          group = '';
          controls.replaceChildren();
          listing.replaceChildren();
          status.textContent = error.message;
        }
      },
      { signal: token.signal }
    );
  }
  try {
    apply(reviewHistory({ demo, venue, spot, perp }));
    if (selected) {
      const section = listing.querySelector(selection?.positionId ? '.review-detail' : '.review-comparison');
      if (section) {
        section.tabIndex = -1;
        section.focus({ preventScroll: true });
        section.scrollIntoView({ block: selection?.positionId ? 'start' : 'nearest' });
      } else if (selection?.positionId) {
        selected = '';
        status.textContent = '選択した取引を現在の履歴と照合できません。口座と絞り込み条件をご確認ください。';
      }
    }
  } catch (e) {
    status.textContent = `履歴を開けませんでした。 ${e.message}`;
  }
}
