import { tr } from './i18n.js';
import { SOL_POOLS } from './gmtrade-settlement.js';
import { parseMarginArchive, replayMargin } from './venue-margin-replay.js';

const outcomes = {
  normal:['期限まで保有可能','Held to deadline'], liquidatable:['清算条件に到達','Liquidation threshold reached'],
  target:['利確条件が先','Take profit first'], stop:['損切条件が先','Stop loss first'],
  insufficient:['開始時の証拠金不足','Insufficient opening collateral'], ambiguous:['先後不明','Unknown event order'],
  partial:['部分清算のため保留','Partial liquidation withheld'], account:['口座全体の条件が未対応','Account-wide risk unsupported'],
  missing:['時点資料不足','Missing point-in-time evidence'],
};
function make(tag, text) {
  const node = document.createElement(tag);
  if (text !== undefined) node.textContent = text;
  return node;
}
export function mountVenueMargin(panel, recalculate) {
  const summary = make('summary', tr('取引所の証拠金・清算条件で再生','Replay venue margin and liquidation conditions'));
  const label = make('label', tr('GMTrade 建玉・オラクル・費用の時点資料（JSON）','Historical GMTrade position, oracle and fee evidence (JSON)'));
  const file = make('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  label.append(file);
  const note = make('p',tr('固定の逆行幅とは別に、独立建玉の担保と取引所の清算条件を照合します。清算条件への到達は約定価格・実現損失を確定しません。',
    'Tests isolated collateral against venue liquidation conditions. Reaching the threshold does not establish a fill or realized loss.'));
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
        SOL_POOLS.get(archive.market), tr('担保mint ','Collateral mint ') + archive.collateralMint].join(' · ');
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
    const supported = data.mode === 'live' && data.exchange === 'gmtrade' && data.symbol === 'SOL';
    label.hidden = !supported;
    if (!supported) {
      output.textContent = tr('公開市場のGMTrade SOL/USDの3プールに対応しています。この市場の清算判定は保留します。',
        'Verified rule coverage includes three GMTrade SOL/USD pools in Public market. Liquidation checks for this market are withheld.');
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
      if (id !== 'normal' && result.counts.every(c => !c[id])) continue;
      const row = body.insertRow();
      row.append(make('th',tr(...text)),...result.counts.map(c=>make('td',String(c[id] || 0))));
    }
    output.append(make('p',tr('両元本を判定できた局面 ','Both sizes evaluated ')+result.matched+'/'+result.total),table);
    result.examples.forEach((ex,i) => output.append(make('small', [
      new Date(ex.at).toISOString(), (i ? budget.compareNotional : budget.notional)+' USD',
      tr('開始担保 ','Opening collateral ')+ex.collateral+' USD',tr('実効レバレッジ ','Effective leverage ')+(ex.leverage ?? '—')+'×',
      tr('開始時の維持証拠金 ','Opening maintenance ')+ex.maintenance+' USD',tr('清算費用 ','Liquidation fee ')+ex.fee+' USD',
    ].join(' · '))));
  };
}
