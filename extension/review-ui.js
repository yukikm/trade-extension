import {
  demoHistory,
  demoOrderPlan,
  parseHistory,
  reconstructPositions,
  previousOutcomes,
  matchesSpotRegime,
  spotContext,
  summarizePositions,
} from './review.js';
import { allPlans } from './storage.js';
import { orderIndex, retainOrderLinks, applyOrderLinks, eligiblePlans, confirmPlanOrder } from './plan-link.js';
import { bulkExitMarket, loadExitDay, PHOENIX_USD_ASSUMPTION } from './market.js';
import { replayExit } from './exit-replay.js';
import { reviewSpotWindows, backfillReviewSpot } from './review-spot.js';
import { spotReferenceAsset, reviewMarkets } from './review-markets.js';

const STORE = 'perp-review.history.v1';
const activeViews = new WeakMap();
const usd = new Intl.NumberFormat('ja-JP', { style: 'currency', currency: 'USD' });
const fmt = new Intl.NumberFormat('ja-JP', { maximumFractionDigits: 8 });
const direction = (side) => (side === 'long' ? 'ロング' : 'ショート');
const day = (t) => new Date(t).toISOString().slice(0, 16).replace('T', ' ');
const money = (n) => (n == null ? '—' : usd.format(n));
const sign = (n) => (n < 0 ? 'review-negative' : n > 0 ? 'review-positive' : '');
const identity = (p) => JSON.stringify([p.venue, p.account, p.subaccount ?? null]);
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
function storedHistory() {
  const raw = localStorage.getItem(STORE);
  if (raw == null) return { version: 1, startsFlat: true, events: [], revision: null };
  const data = JSON.parse(raw);
  return { ...parseHistory(data, { allowSettlements: true }), revision: data.revision ?? null, orderLinks: data.orderLinks ?? [] };
}

async function editStore(change) {
  const perform = () => {
    const history = change(storedHistory());
    if (history.events.length > 30_000) throw new Error('保存済み履歴が30,000件を超えます。');
    history.revision = crypto.randomUUID();
    localStorage.setItem(STORE, JSON.stringify(history));
    return history;
  };
  return navigator.locks ? navigator.locks.request(STORE, perform) : perform();
}

function comparePlans(p, plans, mode) {
  const section = el('section', null, 'review-plan');
  section.append(el('h4', '注文時の計画と約定'));
  const ids = new Set(
    p.events
      .filter((e) => e.action === '新規' || e.action === '増玉')
      .map((e) => e.planId)
      .filter(Boolean)
  );
  let matched = 0;
  for (const id of ids) {
    const plan = plans.find(
      (v) =>
        v.id === id &&
        v.mode === mode &&
        v.venue === p.venue &&
        v.side === p.side &&
        v.symbol === p.symbol.replace(/(?:[-/](?:USD|USDC|USDT|PERP))+$/, '') &&
        (!v.account || (v.account === p.account && (v.subaccount ?? null) === p.subaccount))
    );
    if (!plan) continue;
    const entries = p.events.filter(
      (e) => (e.action === '新規' || e.action === '増玉') && e.planId === id && e.time >= plan.time
    );
    if (!entries.length) continue;
    matched++;
    const qty = entries.reduce((n, e) => n + Number(e.quantity), 0);
    const value = entries.reduce((n, e) => n + e.quantity * e.price, 0);
    const wanted = plan.inputUnit === 'SOL' ? plan.inputValue : plan.entryPrice > 0 ? plan.notional / plan.entryPrice : null;
    if (plan.example)
      section.append(
        el(
          'p',
          'デモ用の注文計画。合成相場の入口前に固定したシナリオと、対応する架空の約定を表示しています。'
        )
      );
    section.append(
      el('p', (entries.some((e) => e.confirmedOrder) ? '本人が照合した注文 ' + entries[0].orderId + ' ／ 計画 ' :
        '明細が指定した計画 ') + id + '　' + day(plan.time) + ' UTC'),
      ...(plan.capture ? [el('p', '取引所の注文ボタン操作時刻 ' + day(plan.time) + ' UTC · ' +
        (plan.status === 'no-estimate' ? '操作時点の試算なし' : '表示中の試算を記録'))] : []),
      ...(plan.usdAssumption ? [el('p', plan.usdAssumption)] : []),
      table(
        ['', '注文時の計画', '対応する実約定'],
        [
          ['想定元本 / 約定代金', money(plan.notional), money(value)],
          ['数量', wanted == null ? '—' : fmt.format(wanted), fmt.format(qty)],
          ['入口価格', money(plan.entryPrice), money(value / qty)],
        ]
      )
    );
    if (
      plan.status !== 'no-estimate' &&
      p.events.filter((e) => e.action === '新規' || e.action === '増玉').every((e) => entries.includes(e))
    ) {
      if (plan.exits) {
        section.append(
          table(
            ['当初の出口シナリオ', '計画価格', '費用控除後の試算'],
            [
              ['利確', money(plan.takeProfitPrice), money(plan.exits.takeProfit)],
              ['損切', money(plan.stopLossPrice), money(plan.exits.stopLoss)],
            ]
          ),
          el(
            'p',
            `計画の保有時間 ${plan.holdMinutes}分、片道手数料 ${plan.feeBps} bp、滑り ${plan.slippageBps} bp、1時間の保有費用 ${plan.carryBpsPerHour} bp。`
          )
        );
      }
      section.append(
        el(
          'p',
          `計画の利確 ${money(plan.takeProfitPrice)}・損切り ${money(plan.stopLossPrice)} ／ 実際の平均出口 ${money(p.avgExit)}。保存時の過去局面の平均 ${money(plan.mean)}、今回の実現純損益 ${money(p.net)}。`
        )
      );
    }
  }
  if (!matched)
    section.append(el('p', '計画未照合。開始・増玉の明細に、保存した計画のIDを planId として指定できます。'));
  return section;
}

function detail(p, context, plans, mode, perp, venue, asOf, historicalExits) {
  const section = el('div', null, 'review-detail');
  section.append(
    el('h4', `${p.symbol} · ${direction(p.side)}`),
    el('p', `${day(p.openedAt)} → ${day(p.closedAt)} UTC　${accountName(p)}`),
    el(
      'p',
      `値動きによる損益 ${money(p.gross)} ／ 手数料 ${money(p.fees)}・資金調達 ${money(p.funding)}・借入 ${money(p.borrow)}`
    ),
    table(
      ['時刻 UTC', '明細', '数量 @ USD / 受払費用', '手数料', '直前の現物値幅', '注文ID', '元明細ID'],
      p.events.map((e) => {
        const c = context({ ...p, openedAt: e.time });
        return [
          day(e.time),
          e.action,
          e.type === 'fill'
            ? `${fmt.format(e.quantity)} @ ${money(Number(e.price))}`
            : money(Number(e.amount)),
          e.type === 'fill' ? money(Number(e.fee)) : '—',
          c ? `${c.rangePct.toFixed(2)}%` : '—',
          e.orderId ?? '—',
          e.id,
        ];
      })
    ),
    comparePlans(p, plans, mode)
  );
  if (p.settlementSource === 'BULK closed positions')
    section.append(el('p', '建玉の損益・手数料・資金調達にはBULKの決済集計を使用しています。反転約定の手数料は建玉ごとの配分と元明細の金額が異なる場合があります。'));
  section.append(exitScenario(p, mode, perp, venue, asOf, historicalExits));
  return section;
}

function exitScenario(p, mode, perp, venue, asOf, historicalExits) {
  const replay = el('section', null, 'review-plan');
  replay.append(el('h4', '実際の入口で出口を変える'));
  const output = el('div');
  const contract = mode === 'live' && venue === 'bulk' ? bulkExitMarket(p.symbol) :
    mode === 'live' && venue === 'phoenix' && p.symbol === 'SOL' ? 'SOL' : null;
  const exchangeName = venue === 'phoenix' ? 'Phoenix' : 'BULK';
  const asset = venue === 'bulk' && contract ? contract.slice(0, -4) : 'SOL';
  const baseBars = asset === 'SOL' ? perp : [];
  const pastBars = historicalExits.bars.get(contract) ?? new Map();
  if (contract) historicalExits.bars.set(contract, pastBars);
  let exitRequest = 0;
  const update = (minutes) => {
    const version = ++exitRequest;
    const result = replayExit({ position: p, perp: [...baseBars, ...pastBars.values()], venue, symbol: asset, holdMinutes: Number(minutes), asOf });
    output.replaceChildren();
    if (result.status === 'held') {
      output.append(el('p', '試算保留　' + result.reason));
      if (contract && result.missingExitBarAt != null) {
        const load = button(exchangeName + 'の出口日の5分足を取得', async () => {
          load.disabled = true;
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
        const s = summarizePositions(rows.filter((p) => outcomes.get(p.id) === k));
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
  activeViews.get(container)?.abort();
  activeViews.delete(container);
  container.replaceChildren();
}

export function renderReview(
  container,
  { plans = [], spot = [], perp = [], venue = '', demo = false, selection = null } = {}
) {
  disposeReview(container);
  const token = new AbortController();
  const current = () => activeViews.get(container) === token && container.isConnected;
  activeViews.set(container, token);
  const asOf = spot.at(-1)?.time ?? Date.now();
  let file, positions, indexedOrders;
  const cutoff = selection?.cutoff ?? null;
  let similar = Number.isFinite(cutoff);
  let range = '100',
    group = '',
    asset = '',
    side = selection?.side ?? '',
    regime = '',
    page = 0,
    selected = '';
  const groupName = demo ? 'デモ口座 · 架空の約定' : '端末に保存した口座履歴';
  const source = el('p', groupName, 'review-source');
  const status = el('p', null, 'review-status');
  status.setAttribute('role', 'status');
  const toolbar = el('div', null, 'review-tools'),
    account = el('div'),
    controls = el('div', null, 'review-tools'),
    listing = el('div');
  let context = spotContext(spot);
  const additional = new Map();
  const checkedSpotTimes = new Map();
  const initialTimes = new Set(spot.map((bar) => bar.time));
  function refreshSpotContext() {
    const lookups = new Map([['SOL',spotContext([...(additional.get('SOL')?.values() ?? []), ...spot])]]);
    for (const [asset, bars] of additional) {
      if (asset !== 'SOL') lookups.set(asset, spotContext([...bars.values()], asset));
    }
    context = p => lookups.get(spotReferenceAsset(p))?.(p) ?? null;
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
  if (selection) source.append(' ／ 選択足 ' + day(selection.start) + ' UTC開始、決済締切 ' + day(cutoff) +
    ' UTC。' + direction(selection.side) + 'の取引を、入口直前の確定SOL現物5分足で照合します。');
  const reviewPlans = demo ? [demoOrderPlan(venue), ...plans] : plans;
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
    file = next;
    positions = reconstructPositions(file);
    indexedOrders = orderIndex(positions);
    file.orderLinks = retainOrderLinks(file.orderLinks, indexedOrders, file);
    applyOrderLinks(file.orderLinks, indexedOrders);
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
      const orderLinks = retainOrderLinks(old.orderLinks, orderIndex(reconstructPositions(combined)), combined);
      return { ...combined, orderLinks };
    });
    if (current()) {
      const target = imported.events.find((e) => !venue || e.venue === venue);
      group = target ? identity(target) : '';
      page = 0;
      selected = '';
      apply(next);
      status.textContent = target
        ? `${imported.events.length}件の明細を保存しました。`
        : `${imported.events.length}件の明細を保存しました。該当する取引所に切り替えてください。`;
    }
  }

  function planLinkControls(p) {
    const section = el('div', null, 'review-plan');
    const rows = [...indexedOrders.values()].filter((o) => o.position === p && o.fills.every((f) => !f.planId));
    const existing = file.orderLinks.filter((link) => link.positionId === p.id);
    const version = file.revision;
    async function saveChange(orderId, plan, remove) {
      try {
        const storedPlan = remove ? null : (await allPlans()).find((v) => v.id === plan?.id);
        if (!remove && !storedPlan) throw Error('保存済み計画が見つかりません。');
        const next = await editStore((old) => {
          if (!current() || version !== old.revision || selected !== p.id || !section.isConnected)
            throw Error('履歴または表示中の建玉が変わりました。選び直してください。');
          const links = file.orderLinks;
          if (remove) return { ...old, orderLinks: links.filter((l) => l.positionId !== p.id || l.orderId !== orderId) };
          return { ...old, orderLinks: [...links, confirmPlanOrder(storedPlan, p, orderId, indexedOrders, old, links)] };
        });
        if (current()) {
          apply(next);
          status.textContent = remove ? '本人による注文と計画の照合を解除しました。' : '選択した注文と計画の照合を保存しました。';
        }
      } catch (error) { if (current()) status.textContent = error.message; }
    }
    for (const link of existing)
      section.append(button('注文 ' + link.orderId + ' と計画の照合を解除', () => saveChange(link.orderId, null, true)));
    if (!rows.length || !reviewPlans.length) return section;
    const fields = el('div', null, 'review-tools'), planField = el('div');
    const orders = new Map(rows.map((o) => [o.fills[0].orderId, o.fills]));
    const orderInput = choice('入口の注文ID', [['', '選択してください'], ...[...orders].map(([id, fills]) =>
      [id, id + ' ／ ' + day(fills[0].time) + ' UTC ／ ' + fills.length + '約定'])], '', (id) => {
      planField.replaceChildren();
      if (!orders.has(id)) return;
      const candidates = eligiblePlans(reviewPlans, p, orders.get(id), file, file.orderLinks);
      if (!candidates.length) {
        planField.append(el('p', 'この入口までに保存した同じ市場・方向の未照合計画はありません。'));
        return;
      }
      let chosen;
      const confirmButton = button('この注文と計画を照合して保存', () => { if (chosen) saveChange(id, chosen, false); });
      confirmButton.disabled = true;
      planField.append(choice('保存済みの計画', [['', '選択してください'], ...candidates.map((v) =>
        [v.id, day(v.time) + ' UTC ／ ' + money(v.notional) + ' ／ ' + v.id])], '', (planId) => {
        chosen = candidates.find((v) => v.id === planId);
        confirmButton.disabled = !chosen;
      }), confirmButton);
    });
    fields.append(orderInput, planField);
    section.append(el('h4', '注文IDで計画を照合'), fields);
    return section;
  }

  function draw() {
    controls.replaceChildren();
    listing.replaceChildren();
    const groups = new Map(
      file.events.filter((e) => !venue || e.venue === venue).map((e) => [identity(e), e])
    );
    if (!groups.has(group)) group = groups.keys().next().value ?? '';
    if (!group) {
      listing.append(el('p', 'この取引所の履歴はまだありません。'));
      return;
    }
    controls.append(
      choice(
        '口座',
        [...groups].map(([id, p]) => [id, accountName(p)]),
        group,
        redraw((v) => {
          group = v;
          asset = '';
        })
      ),
      choice(
        '期間',
        [
          ['100', '直近100件'],
          ['all', '取得済み全期間'],
        ],
        range,
        redraw((v) => {
          range = v;
        })
      )
    );
    const all = positions.closed.filter((p) => identity(p) === group);
    const open = positions.open.filter((p) => identity(p) === group && (!similar || p.openedAt <= cutoff)).length +
      (similar ? all.filter((p) => p.openedAt <= cutoff && p.closedAt > cutoff).length : 0);
    const historical = similar ? all.filter((p) => p.closedAt <= cutoff) : all;
    const scoped = range === '100' ? historical.slice(0, 100) : historical;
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
    if (!demo) {
      const assets = [...new Set(scoped.map(spotReferenceAsset).filter(Boolean))];
      const windows = assets.flatMap(key => reviewSpotWindows(scoped, context, Date.now(), key, selected, checkedSpotTimes.get(key))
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
              // Preserve observed or published revisions, including when the
              // original feed places their availability after the user's entry.
              if (!additional.has(key)) additional.set(key,new Map());
              for (const bar of bars) if (key !== 'SOL' || !initialTimes.has(bar.time)) additional.get(key).set(bar.time,bar);
              if (!checkedSpotTimes.has(key)) checkedSpotTimes.set(key,new Set());
              for (const time of times) checkedSpotTimes.get(key).add(time);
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
    const reference = selection?.reference;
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
    const rows = scoped.filter((p) => {
      const c = contexts.get(p);
      const matches = !similar || (spotReferenceAsset(p) === 'SOL' && matchesSpotRegime(reference, c));
      return (
        matches &&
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
    const stats = summarizePositions(rows);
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
            money(stats.average),
            money(stats.worst),
            money(stats.cost),
          ],
        ]
      )
    );
    if (!rows.length) return;
    listing.append(previousResults(rows, historical));
    const pageSize = 20;
    page = Math.min(page, Math.floor((rows.length - 1) / pageSize));
    const visible = rows.slice(page * pageSize, (page + 1) * pageSize);
    const grid = table(
      ['決済 UTC', '銘柄・方向', '純損益', '直前値幅', '出来高¹'],
      visible.map((p) => {
        const c = contexts.get(p);
        const action = button(day(p.closedAt), () => {
          selected = selected === p.id ? '' : p.id;
          draw();
          if (selected) listing.querySelector('.review-detail')?.scrollIntoView({ block: 'nearest' });
        });
        action.setAttribute('aria-expanded', String(selected === p.id));
        const linked = demo && p.events.some((e) => e.planId === reviewPlans[0].id);
        return [
          action,
          `${p.symbol} ${direction(p.side)}${linked ? ' · 計画例付き' : ''}`,
          el('span', money(p.net), sign(p.net)),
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
    const pos = visible.find((p) => p.id === selected);
    if (pos)
      listing.append(
        detail(
          pos,
          context,
          reviewPlans,
          demo ? 'demo' : 'live',
          perp,
          venue,
          similar ? cutoff : demo ? asOf + 300_000 : Date.now(),
          historicalExits
        )
      );
    if (pos && !demo) listing.querySelector('.review-detail')?.append(planLinkControls(pos));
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
      const panel = el('div');
      account.replaceChildren(panel);
      const accountVersion = importVersion;
      import('./account.js')
        .then(({ renderAccount }) => {
          if (current() && panel.isConnected)
            renderAccount(panel, { venue, spot, selection, signal: token.signal,
              renderExit: (position) => exitScenario(position, 'live', perp, venue, cutoff ?? Date.now(), historicalExits),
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
          if (current() && panel.isConnected) renderGmtrade(panel, { spot, selection });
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
          status.textContent = error.message;
        }
      },
      { signal: token.signal }
    );
  }
  try {
    apply(demo ? parseHistory(demoHistory(asOf, venue || 'bulk', perp)) : storedHistory());
  } catch (e) {
    status.textContent = `履歴を開けませんでした。 ${e.message}`;
  }
}
