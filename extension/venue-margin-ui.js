import { tr } from './i18n.js';
import { isOrderAsset } from './markets.js';
import { GMTRADE_POOLS } from './gmtrade-settlement.js';
import { crossMarket } from './venue-margin-cross.js';
import { parseMarginArchive, replayMargin } from './venue-margin-replay.js';

const outcomes = {
  normal:['期限まで保有可能','Held to deadline'], liquidatable:['清算条件に到達','Liquidation threshold reached'],
  target:['利確条件が先','Take profit first'], stop:['損切条件が先','Stop loss first'],
  insufficient:['開始時の証拠金不足','Insufficient opening collateral'], ambiguous:['先後不明','Unknown event order'],
  partial:['部分清算のため保留','Partial liquidation withheld'], account:['口座全体の条件が未対応','Account-wide risk unsupported'],
  openingShortfall:['開始時の純資産が当初必要額未満','Opening equity below initial requirement'],
  observed:['期限まで維持額超を観測','Above maintenance through deadline'],
  noThreshold:['期限まで清算条件に未到達','Threshold not reached through deadline'],
  below:['口座純資産が維持額未満','Equity below maintenance'],
  boundary:['必要額と同額のため保留','At required amount, withheld'],
  observedTarget:['利確幅を先に観測','Take-profit level observed first'],
  observedStop:['損切幅を先に観測','Stop-loss level observed first'],
  missing:['時点資料不足','Missing point-in-time evidence'],
};
function make(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
function jupiterDetail(detail,observation) {
  const {opening,event,collateral,margin,initial,entry,leverage} = observation;
  const state = (title,s) => make('p',[title,new Date(s.at).toISOString(),'slot '+s.slot,
    tr('オラクル ','Oracle ')+s.mark+' USD',tr('照合済み清算価格 ','Reconciled liquidation price ')+s.threshold+' USD',
    tr('維持額 ','Maintenance ')+s.maintenance+' USD',tr('決済費用 ','Close fee ')+s.close+' USD',
    tr('借入料 ','Borrow fee ')+s.borrow+' USD',s.rules,s.source].join(' · '));
  detail.replaceChildren(make('p',[tr('建値 ','Entry ')+entry+' USD',tr('純担保 ','Net collateral ')+margin+' USD ('+collateral+')',
    tr('レバレッジ ','Leverage ')+(leverage ?? '—')+'×',tr('当初必要額 ','Initial requirement ')+initial+' USD'].join(' · ')),
    state(tr('開始','Opening'),opening));
  if (opening !== event) detail.append(state(tr('判定時の記録','Decision snapshot'),event));
}
function showObservations(output, result, budget, archive) {
  if (!result.observations.length) return;
  const label = make('label',tr('口座資料を確認する局面','Account observation to inspect'));
  const picker = make('select'), detail = make('div');
  for (const {opening,index,outcome,partials} of result.observations) {
    const amount = index ? budget.compareNotional : budget.notional;
    const labels = [new Date(opening.at).toISOString(),amount+' USD',tr(...outcomes[outcome])];
    if (partials) labels.push(tr('部分清算 ','Partial liquidations ')+partials.length);
    picker.append(make('option',labels.join(' · ')));
  }
  label.append(picker);
  output.append(label,detail);
  const state = (title,s) => make('p',[title,new Date(s.at).toISOString(),s.quantity+' '+archive.symbol,
    tr('マーク ','Mark ')+s.mark+' '+archive.quote,tr('純担保 ','Net collateral ')+s.collateral+' USD',
    tr('純資産 ','Equity ')+s.equity+' USD',tr('口座レバレッジ ','Account leverage ')+(s.leverage ?? '—')+'×',
    tr('当初必要額 ','Initial requirement ')+s.initial+' USD',tr('維持額 ','Maintenance ')+s.maintenance+' USD',
    tr('純資産と維持額の差 ','Equity less maintenance ')+s.gap+' USD',
    tr('他建玉の損益 ','Other positions PnL ')+s.otherPnl+' USD',
    tr('他建玉の維持額 ','Other positions maintenance ')+s.otherMaintenance+' USD'].join(' · '));
  picker.onchange = () => {
    if (archive.version === 3) return jupiterDetail(detail,result.observations[picker.selectedIndex]);
    const {opening,event,partials} = result.observations[picker.selectedIndex];
    detail.replaceChildren(state(tr('開始','Opening'),opening));
    if (opening !== event) detail.append(state(tr('判定時の記録','Decision snapshot'),event));
    for (const {before,after,fee} of partials)
      detail.append(make('strong',tr('部分清算費用 ','Partial liquidation fee ')+fee+' USD'),
        state(tr('部分清算前','Before partial liquidation'),before),state(tr('部分清算後','After partial liquidation'),after));
  };
  picker.onchange();
}
export function mountVenueMargin(panel, recalculate) {
  const summary = make('summary', tr('取引所の証拠金・清算条件で再生','Replay venue margin and liquidation conditions'));
  const label = make('label', tr('建玉・価格・口座の時点資料（JSON）','Historical position, price and account evidence (JSON)'));
  const file = make('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  label.append(file);
  const note = make('p');
  const feedback = make('p'), output = make('div');
  output.setAttribute('role','status');
  panel.append(summary,note,label,feedback,output);
  let current, archive, loading, revision = 0;
  file.onchange = async () => {
    const own = ++revision, item = file.files[0];
    archive = null;
    loading = !!item;
    feedback.textContent = '';
    recalculate();
    if (!item) return;
    try {
      if (item.size > 8*1024*1024) throw Error(tr('8 MiB以下の資料を選んでください。','Choose a file up to 8 MiB.'));
      const text = new TextDecoder('utf-8',{fatal:true}).decode(await item.arrayBuffer());
      if (revision !== own) return;
      archive = parseMarginArchive(text,current.exchange,current.symbol);
      feedback.textContent = [tr('持込資料（取得元は利用者の申告）','Imported evidence (user-supplied source)'), archive.source,
        ...(archive.version === 3 ? ['Jupiter JLP', archive.symbol+'/USD', archive.deployment.source] :
          archive.version === 2 ? [current.exchange, archive.symbol+'/'+archive.quote] :
          [GMTRADE_POOLS.get(archive.market), tr('担保mint ','Collateral mint ') + archive.collateralMint])].join(' · ');
    } catch (error) {
      if (revision === own) feedback.textContent = error.message;
    } finally {
      if (revision === own) { loading = false; recalculate(); }
    }
  };
  panel.addEventListener('toggle',recalculate);
  return (data, calc, asOf, budget) => {
    if (data !== current) {
      revision++; current = data; archive = null; loading = false; file.value = ''; feedback.textContent = '';
    }
    panel.hidden = !data;
    if (!panel.open || !data) return;
    output.replaceChildren();
    const cross = crossMarket(data.exchange,data.symbol);
    const jupiter = data.exchange === 'jupiter';
    const supported = data.mode === 'live' && (cross || ((jupiter || data.exchange === 'gmtrade') && isOrderAsset(data.symbol)));
    note.textContent = !supported ? '' : jupiter ?
      tr('Jupiterの分離建玉資料（版3）で再計算と記録の清算価格が一致した区間を照合します。全清算時の費用は損失・決済費用・借入料を引いた残担保です。約定・実際の費用は推定せず、固定逆行幅の試算と分けます。',
        'Jupiter isolated positions (version 3) require matching recorded and recalculated liquidation prices. A full liquidation takes the remaining collateral after loss, close and borrow fees. No fill or realized fee is inferred. Separate from fixed adverse moves.') :
      cross ?
      tr('クロス口座の資料（版2）で最初に観測した条件を表示します。他建玉を含む純資産と必要額の比較です。清算の発生・約定・通常決済は推定しません。固定逆行幅の試算には含めません。',
        'Cross account evidence (version 2) shows the first observed condition including other positions. Comparing equity to requirements does not infer liquidation, fills or ordinary exits. Separate from the fixed adverse move.') :
      tr('固定の逆行幅とは別に、独立建玉の担保と取引所の清算条件を照合します。清算条件への到達は約定価格・実現損失を確定しません。',
        'Tests isolated collateral against venue liquidation conditions. Reaching the threshold does not establish a fill or realized loss.');
    label.hidden = !supported;
    if (!supported) {
      output.textContent = tr('公開市場のJupiter・GMTrade独立建玉、BULK・Pacifica・Phoenixのクロス口座資料に対応しています。この市場の判定は保留します。',
        'Use Public market for isolated Jupiter and GMTrade positions or BULK, Pacifica and Phoenix cross account records. Checks for this market are withheld.');
      return;
    }
    if (!archive || !calc) {
      output.textContent = loading ? tr('資料を照合中…','Checking evidence…') :
        tr('同じ市場・方向・各元本の建玉資料と選択期間の注文条件が必要です。','Select the order settings and load evidence for each notional, side and holding interval.');
      return;
    }
    const result = replayMargin(archive,calc.sim.orderSignals.map(signal => signal.entryTime),{...calc.draft,...budget},asOf);
    if (!result) { output.textContent = tr('金額の異なる2つの元本と有効な判定時刻を指定してください。','Choose two distinct notionals and a valid cutoff.'); return; }
    const table = make('table'), head = table.createTHead().insertRow(), body = table.createTBody();
    head.append(make('th',tr('判定','Outcome')),make('th',budget.notional+' USD'),make('th',budget.compareNotional+' USD'));
    for (const [id,text] of Object.entries(outcomes)) {
      if ((cross || jupiter || id !== 'normal') && result.counts.every(c => !c[id])) continue;
      const row = body.insertRow();
      row.append(make('th',tr(...text)),...result.counts.map(c=>make('td',String(c[id] || 0))));
    }
    if (cross || jupiter) {
      output.append(make('p',tr('両元本に観測資料のある局面 ','Both sizes observed ')+result.paired+'/'+result.total),table);
      showObservations(output,result,budget,archive);
      return;
    }
    output.append(make('p',tr('両元本を判定できた局面 ','Both sizes evaluated ')+result.matched+'/'+result.total),table);
    result.examples.forEach((ex,i) => output.append(make('small', [
      new Date(ex.at).toISOString(), (i ? budget.compareNotional : budget.notional)+' USD',
      tr('開始担保 ','Opening collateral ')+ex.collateral+' USD',tr('実効レバレッジ ','Effective leverage ')+(ex.leverage ?? '—')+'×',
      tr('開始時の維持証拠金 ','Opening maintenance ')+ex.maintenance+' USD',tr('清算費用 ','Liquidation fee ')+ex.fee+' USD',
    ].join(' · '))));
  };
}
