import { cashPostings } from './cash-postings.js';
import { tr } from './i18n.js';
import { button, choice, el, pnl, table } from './review-elements.js';
import { costKinds, groupReview, reviewPopulation } from './review-breakdown.js';
import { accountScans, describeScan } from './history-pages.js';
import { syncPoint } from './history-sync.js';

const utc = t => new Date(t).toISOString().replace('T',' ').replace('.000Z','Z');
const names = {
  all:['全体','All'], symbol:['銘柄','Market'], side:['方向','Side'], range:['直前値幅','Prior range'],
  volume:['直前出来高','Prior volume'], previous:['直前の勝敗','Previous outcome'], unknown:['不明','Unknown'],
  long:['ロング','Long'], short:['ショート','Short'], wide:['1%以上','≥ 1%'], quiet:['1%未満','< 1%'],
  high:['中央値の2倍以上','≥ 2× median'], normal:['中央値の2倍未満','< 2× median'],
  win:['勝ち','Win'], loss:['負け','Loss'], flat:['損益ゼロ','Break-even'],
  tradeFee:['取引手数料','Trading fees'], liquidation:['清算手数料','Liquidation fees'],
  rebate:['還元','Rebates'], borrow:['借入','Borrowing'], funding:['資金調達','Funding'],
  unclassified:['費目未照合の差額','Unitemized difference'], spot:['現物足が未照合','Missing spot context'],
  volumeMissing:['入口前の出来高が未確認','Pre-entry volume unavailable'],
  reference:['比較元の現物足・出来高が未確認','Reference market or volume unavailable'],
  conditions:['市況条件が不一致','Market condition did not match'],
  settlement:['純損益が未確定','Net P&L unconfirmed']
};
const label = k => tr(...names[k]);
const span = (positions, start, end) => {
  if (!positions.length) return '—';
  let from = Infinity, to = -Infinity;
  for (const p of positions) {
    from = Math.min(from,start(p));
    to = Math.max(to,end(p));
  }
  return utc(from) + ' – ' + utc(to);
};

export function reviewBreakdown({file, account, stored, history, asset, candidates, matches, contexts, conditions, gapsFor, inspect, state}) {
  const panel = el('details', null, 'review-breakdown');
  const report = reviewPopulation(candidates, matches, contexts, conditions);
  let ledger;
  panel.append(el('summary',tr('集計の母数・費目と除外明細','Review population, costs and exclusions')));
  const content = el('div');
  panel.append(content);
  function render() {
    state.open = panel.open;
    if (!panel.open) return;
    const coverage = table([tr('候補総数','Candidates'),tr('現物足照合','Spot matched'),
      tr('出来高照合','Volume matched'),tr('純損益確定','Net confirmed'),tr('最終評価','Evaluated')],
      [[report.total,report.spot,report.volume,report.confirmed,report.rows.length]]);
    coverage.dataset.population = '';
    content.replaceChildren(coverage,el('p',tr('口座に取り込んだ建玉期間 ','Imported position dates ') +
      span(stored,p=>p.openedAt,p=>p.closedAt ?? p.events.at(-1)?.time ?? p.openedAt)),
      el('p',tr('候補の決済期間 ','Candidate closing dates ') + span(candidates,p=>p.closedAt,p=>p.closedAt)));
    const sync = account.importSource === 'exchange' && !account.native && syncPoint(file,account.venue,account.account);
    if (sync) content.append(el('p',tr('取得元の照合範囲 ','Verified source range ') + (account.venue === 'bulk'
      ? 'slot ' + (sync.verifiedFrom ?? sync.from) + ' – ' + sync.through : utc(sync.from) + ' – ' + utc(sync.through))));
    else content.append(el('p',tr('取得元履歴の連続性・未収録期間は未確認です。','Source history continuity and unrecorded periods are unverified.')));
    if (account.importSource === 'exchange' || account.native) {
      const scans = el('details');
      const scanRows = el('div');
      scans.append(el('summary',tr('取得元のページ範囲と欠損','Source retrieval ranges and gaps')),scanRows);
      scans.addEventListener('toggle',async () => {
        if (!scans.open) return;
        try {
          const records = await accountScans(account,file.nativePositions??stored,asset);
          scanRows.replaceChildren();
          for (const record of records) {
            const scope=record.sharedPda?tr('PDA全体（全サブ口座・全市場）の取得。','PDA-wide retrieval across all subaccounts and markets. '):
              record.positionScope?tr('建玉アドレス単位の取得。元ページの所有者は未確認。','Position-address retrieval; original page ownership unverified. '):'';
            scanRows.append(el('p',scope+record.source+' · '+record.address+' · '+
              tr('最新の取得 · ','Latest retrieval · ')+describeScan(record)));
            for (const gap of record.gaps) {
              const when=gap.prior?tr('過去の取得で残る未解決の欠損','Unresolved gap from an earlier retrieval'):
                tr('今回の取得の欠損','Gap in the latest retrieval');
              const sourceScope=gap.scope==='pda'?tr('PDA全体。選択中のサブ口座・市場への帰属は未確認','PDA-wide; attribution to the selected subaccount and market is unverified'):
                gap.scope==='position'?account.subaccount+' · '+gap.symbol+' · '+gap.position:'';
              const bounds=gap.from!=null?tr('欠損を含む取得ページの明細範囲 ','Rows on incomplete pages ')+utc(gap.from)+' – '+utc(gap.to):
                tr('欠損区間を特定できない取得ページ ','Incomplete pages without dated bounds ')+(gap.count??1);
              const remaining=(gap.remaining??[]).map(r=>r.unit+' '+r.from+' – '+r.to);
              scanRows.append(el('p',[when,sourceScope,gap.stream==='positions'?null:gap.scope==='pda'?null:gap.stream,bounds,
                ...remaining].filter(Boolean).join(' · ')));
            }
          }
          if (!records.length) scanRows.textContent = tr('取得ページの記録がありません。','No retrieval pages recorded.');
        } catch (error) {
          scanRows.textContent = tr('取得記録を読み込めません。','Retrieval records unavailable. ') + error.message;
        }
      });
      content.append(scans);
    }
    const holes = el('details'), entries = new Map();
    for (const p of candidates) {
      if (contexts.get(p)?.volumeRatio != null) continue;
      for (const time of gapsFor(p)) {
        if (!entries.has(p.symbol)) entries.set(p.symbol,new Set());
        entries.get(p.symbol).add(time);
      }
    }
    let intervals = 0;
    for (const [symbol,times] of entries) {
      let first, end;
      function add() {
        if (first == null) return;
        holes.append(el('p',symbol + ' · ' + utc(first) + ' – ' + utc(end)));
        intervals++;
      }
      for (const time of [...times].sort((a,b)=>a-b)) {
        if (time !== end) { add(); first = time; }
        end = time + 300000;
      }
      add();
    }
    holes.prepend(el('summary',tr('入口前に確認できない現物5分足・出来高の区間 ','Unverified pre-entry spot or volume intervals ') + intervals));
    content.append(holes);
    const results = el('div');
    const dimensions = ['all','symbol','side','range','volume','previous'];
    function stats(dimension) {
      state.dimension = dimension;
      if (report.rows.length && !ledger) ledger = cashPostings(stored);
      const groups = groupReview(history,report.rows,contexts,dimension,ledger);
      const showCosts = costKinds.filter(k=>k !== 'unclassified' || groups.some(g=>g.positionsWithGaps.length));
      const grid = table([label(dimension),tr('件数','Count'),tr('純損益合計','Total net P&L'),tr('1回平均','Avg. per trade'),
        tr('最大単一損失','Largest single loss'),tr('下位10%平均（件数）','Worst 10% avg. (count)'),...showCosts.map(label)],
        groups.map(g => [dimension === 'symbol' ? g.key : label(g.key),g.count,pnl(g.total),pnl(g.mean),pnl(g.maxLoss),
          pnl(g.tailMean),...showCosts.map(k=>g.missing[k] ?
            el('span',tr('未確定 '+g.missing[k]+'件 · 確認済み '+g.knownCash[k]+' USD',
              g.missing[k]+' unconfirmed · known '+g.knownCash[k]+' USD')) : pnl(g.cash[k]))]));
      for (const [i,row] of [...grid.querySelectorAll('tbody tr')].entries()) {
        row.dataset.group = groups[i].key;
        row.cells[5].append(' (' + groups[i].tailCount + ')');
      }
      results.replaceChildren(grid);
      for (const g of groups) if (g.positionsWithGaps.length) {
        const gaps=el('details'), unresolved=g.positionsWithGaps;
        gaps.append(el('summary',(dimension==='symbol'?g.key:label(g.key))+' · '+
          tr('費目未確定の建玉 '+unresolved.length+'件','Positions with incomplete itemization: '+unresolved.length)));
        for (const p of unresolved) gaps.append(el('p',utc(p.closedAt)+' · '+p.id+' · '+
          tr('確認済み受払 '+p.known+' USD · 未配賦 '+p.residual+' USD',
             'Known cash '+p.known+' USD · Unitemized '+p.residual+' USD')+' · '+tr('金額未確定の明細 '+p.pendingRows+'件','Receipts with unknown amounts: '+p.pendingRows)+' · '+p.missing.map(label).join(', ')));
        results.append(gaps);
      }
      if (!groups.length) results.append(el('p',tr('評価できる建玉はありません。','No evaluable positions.')));
    }
    content.append(choice(tr('集計区分','Group results by'),dimensions.map(k=>[k,label(k)]),state.dimension,stats),results,
      el('small',tr('下位10%の件数は端数切り上げ。費目の受取は正、支払は負。','Worst 10% rounds the count up. Cash received is positive and paid is negative.')));
    stats(state.dimension);
    for (const [reason,positions] of report.exclusions) {
      const group = el('details'), detail = el('div');
      group.append(el('summary',label(reason) + ' (' + positions.length + ')'));
      let index = 0;
      const pick = choice(tr('除外した建玉','Excluded position'),positions.map((p,i)=>[String(i),utc(p.closedAt)+' · '+p.symbol+' · '+p.id]),
        '0', value=>{ index=Number(value); detail.replaceChildren(); });
      group.append(pick,button(tr('除外明細を開く','Open excluded position'),()=>{detail.replaceChildren(inspect(positions[index]));}),detail);
      content.append(group);
    }
  }
  panel.open = state.open;
  panel.addEventListener('toggle',() => {
    if (panel.isConnected && (panel.open !== state.open || !content.childElementCount)) render();
  });
  if (panel.open) render();
  return panel;
}
