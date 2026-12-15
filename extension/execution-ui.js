import { checkFileImport, fileImportFences } from './account-erasure.js';
import { packEvidence } from './plan-evidence.js';
import { tr } from './i18n.js';
import { mountBookArchive } from './public-book-archive-ui.js';
import { decimal, numeric } from './decimal.js';
import { executionAmount } from './review-money.js';
import { quoteCurrency } from './historical-costs.js';
import { replayCostDetails } from './historical-cost-ui.js';
import { orderCaseDetails } from './execution-order-ui.js';
import { defaultScreen, executionEstimate } from './execution-estimate.js';
import { demoExecutionEvidence, maxExecutionEvidenceBytes, parseExecutionEvidence } from './execution-evidence.js';

function node(tag, text) {
  const el = document.createElement(tag);
  if (text != null) el.textContent = text;
  return el;
}

function summaryText(result) {
  const {screen, count, universe, earlier, later, synthetic, source} = result;
  const missing = universe - count;
  const rate = universe ? (100 * missing / universe).toFixed(2) + '%' : '—';
  return [
    synthetic ? tr('合成データ', 'Synthetic data') :
      (result.automatic ? tr('公開APIの記録 · ', 'Recorded public API · ') : tr('持込資料 · ', 'Imported source · ')) + source,
    result.costBasis === 'schedule' ? tr('時点別費用資料 ', 'Historical cost schedule ') + result.costSource + ' · ' + result.costScope :
      (result.orderCases || result.basis==='order-receipts') ? tr('注文資料の費用受払（入口・保有・出口の合計）', 'Order evidence cash flow (entry, holding and exit combined)') :
        tr('手入力の固定手数料・保有費用', 'Manually specified fees and carry'),
    ...(result.notional ? [tr('元本（今回／比較）', 'Notionals (current / comparison) ') +
      result.notional + ' / ' + result.compareNotional + ' ' + (result.automatic ? result.quote : 'USD')] : []),
    tr('共通 ', 'Matched ') + count + '/' + universe,
    tr('前半 ', 'Earlier ') + earlier + tr('件、後半 ', ' · Later ') + later + tr('件', ''),
    tr('欠損率 ', 'Missing rate ') + rate + ' (' + missing + '/' + universe + ')',
    tr('未確定・除外・判定不能 ', 'Pending, excluded or unknown ') + (missing - (result.excluded ?? (result.depth + result.missing + (result.unknownCost ?? 0) + (result.missingCosts ?? 0)))),
    ...(result.basis==='order-receipts' ? [
      tr('成立（今回／比較） ', 'Filled (current / comparison) ') + result.states.map(s=>s.filled).join(' / '),
      tr('一部成立（今回／比較） ', 'Partial (current / comparison) ') + result.states.map(s=>s.partial).join(' / '),
      tr('未約定（今回／比較） ', 'Unfilled (current / comparison) ') + result.states.map(s=>s.unfilled).join(' / '),
      tr('費用不明 ', 'Unknown cost ') + result.unknownCost,
      ...(result.unverifiedFx ? [tr('時点別USDC/USD換算が未確認 ', 'Unverified USDC/USD fixing ') + result.unverifiedFx] : []),
      tr('注文記録の不足 ', 'Missing order records ') + result.missing,
      ...(result.volumeConflict ? [tr('出来高ゼロの足と矛盾する約定 ', 'Fills conflicting with zero trade volume ') + result.volumeConflict] : []),
    ] : result.orderCases ? [tr('注文資料で評価できなかった局面 ', 'Setups withheld from order evidence ') + result.missing] : [
    ...(result.costBasis === 'schedule' ? [tr('費用未確認 ', 'Costs unverified ') + result.missingCosts] : []),
    tr('板不足 ', 'Insufficient depth ') + result.depth,
    tr('時点データ欠損 ', 'Missing snapshots ') + result.missing,
    tr('清算仮定 ', 'Liquidation threshold ') + screen.lossPct + '%']),
  ].join(' · ');
}

function outcomeText(result) {
  const codes = {
    sample:tr('件数不足', 'small sample'), split:tr('比較期間不足', 'missing period'),
    coverage:tr('欠損率超過', 'missing data above limit'), gap:tr('期間差超過', 'period gap above limit'),
    range:tr('表示範囲外の金額・期間差', 'amount or period gap out of range'),
  };
  if (result.status === 'held') return (result.basis==='order-receipts' ? tr('注文記録に基づく推定を保留 · ','Order receipt estimate withheld · ') : tr('板を使った推定を保留 · ', 'Book estimate withheld · ')) +
    result.reasons.map(k => codes[k]).join(' / ');
  return (result.synthetic ? tr('合成例 · ', 'Synthetic example · ') : '') +
    (result.basis==='order-receipts' ? tr('注文記録の平均純損益　今回 ', 'Order receipt mean after costs · Current ') :
      tr('板モデルの参考成績（1回平均）　今回 ', 'Book model reference mean per trade · Current ')) +
    executionAmount(result, result.estimates[0].mean) + tr(' ／ 比較 ', ' / Comparison ') + executionAmount(result, result.estimates[1].mean);
}

export function savedExecution(result, schedule, venue) {
  const box = node('details');
  box.append(node('summary',result.basis==='order-receipts' ? tr('保存した注文記録の比較','Saved order receipt comparison') : result.orderCases ? tr('保存した注文の再生','Saved order replay') :
    tr('保存した板・清算の試算', 'Saved depth and liquidation model')));
  if (result.basis === 'order-receipts' && quoteCurrency(venue) === 'USDC' && result.quote !== 'USDC') {
    box.append(node('p',tr('保存時点のUSDC/USD換算を確認できません。時点別の換算レートを含む注文資料を読み込んでください。',
      'The saved receipts have no verified USDC/USD conversion. Load receipts with dated exchange rates.')));
    return box;
  }
  box.append(node('p',outcomeText(result)),node('p',summaryText(result)),node('p',criteria(result.screen)));
  if (result.orderCases) box.append(orderCaseDetails(result));
  if (result.costCases?.length) box.append(replayCostDetails(result.costCases, schedule));
  if (result.count) box.append(periodTable(result));
  return box;
}

function periodTable(result) {
  const table = node('table');
  table.className = 'numbers';
  const head = table.createTHead().insertRow();
  for (const title of [tr('費用控除後','After costs'),tr('今回','Current'),tr('比較','Comparison')])
    head.append(node('th',title));
  const body = table.createTBody();
  const amount = value => executionAmount(result, value);
  for (const [id,title,format] of [...(result.basis==='order-receipts' ? [['mean',tr('共通局面の平均','Matched mean'),amount]] : []),['early',tr('前半の平均','Early mean'),amount],
      ['late',tr('後半の平均','Late mean'),amount],['gapBps',tr('平均差 (bp)','Gap (bp)'),v => numeric(v) ? Number(v).toFixed(2) : '—'],
      ['liquidations',tr('清算仮定に該当','Liquidations'),String]]) {
    if (id === 'liquidations' && (result.orderCases || result.basis==='order-receipts')) continue;
    const row = body.insertRow();
    row.append(node('th',title));
    for (const stat of result.estimates) row.append(node('td',format(stat[id])));
  }
  const scroll = node('div');
  scroll.className = 'amount-scroll';
  scroll.append(table);
  return scroll;
}

function criteria(s) {
  return tr('最低件数 ', 'Minimum sample ') + s.minCount + tr(' · 最大欠損率 ', ' · Max missing ') +
    s.maxMissingPct + tr('% · 最大期間差 ', '% · Max period gap ') + s.maxGapBps + ' bp';
}

export function mountExecution(panel, recalculate) {
  let currentData, evidence, savedFile, owner, erasedDuringRead, generation = 0, loading = false;
  const fields = {}, inputs = node('div');
  inputs.className = 'execution-fields';
  for (const [id, label, min, max, step] of [
    ['lossPct', tr('清算とみなす逆行幅 (%)', 'Adverse move for liquidation (%)'), 0.01, 99.99, 'any'],
    ['minCount', tr('最低共通件数', 'Minimum matched trades'), 2, 100000, 1],
    ['maxMissingPct', tr('最大欠損率 (%)', 'Max missing (%)'), 0, 100, 'any'],
    ['maxGapBps', tr('前後半の平均差の上限 (bp)', 'Max gap between means (bp)'), 0, 10000, 'any'],
  ]) {
    const wrapper = node('label',label);
    const input = fields[id] = node('input');
    Object.assign(input, {type:'number', id:'execution-'+id, min, max, step, value:defaultScreen[id], required:true});
    wrapper.append(input);
    inputs.append(wrapper);
  }
  const uploader = node('label',tr('板・マーク価格、期間別注文資料または注文・決済記録（端末内のJSON）', 'Books and marks, order replay evidence or settlement receipts (local JSON)'));
  const file = node('input');
  file.type = 'file';
  file.accept = '.json,application/json';
  const clear = node('button',tr('持込資料を外す', 'Remove data'));
  clear.type = 'button';
  const fileStatus = node('small');
  uploader.append(file);
  const summary = node('summary',tr('板での再試算・注文記録の照合', 'Reprice with depth or compare order receipts'));
  const output = node('div');
  output.setAttribute('role','status');
  output.id = 'execution-result';
  function unavailable(message) {
    output.textContent = message + tr(' この状態で計画を保存しても板の試算は含まれません。',
      ' Saving now will omit the depth estimate.');
  }
  const note = node('p',tr(
    '入口と出口の板を順に消費し、手数料と保有費用を引きます。固定の滑りは重ねません。マーク価格が指定幅に達した場合は、その幅で損失を固定します。取引所の実際の清算条件とは異なります。',
    'Walks the entry and exit books and deducts fees and carry. Fixed slippage is replaced. If the mark reaches the threshold, the model realizes that loss. Actual liquidation rules vary.'));
  const limits = node('small',tr(
    '初期値は検証用の例です。後半30%と前半の1回平均の差を、それぞれの元本に対するbpで判定します。未確定・除外・判定不能も欠損に含めます。将来の利益を予測するものではありません。',
    'Defaults are illustrative. Compares the first 70% with the last 30% in bp of each notional. Pending, excluded and unknown setups count as missing. These are historical scenarios, not forecasts.'));
  // A background archive read cannot affect a closed execution model.
  // Rebuilding the calculation would dismiss the user's active AI preview.
  const archive = mountBookArchive(node, () => { if (panel.open) recalculate(); });
  panel.append(summary, uploader, clear, fileStatus, archive.box, inputs, output, note, limits);
  panel.addEventListener('toggle',recalculate);
  inputs.addEventListener('input',recalculate);
  clear.onclick = () => {
    generation++;
    owner = erasedDuringRead = null;
    loading = false;
    file.value = '';
    evidence = null; savedFile = null;
    fileStatus.textContent = '';
    recalculate();
  };
  window.addEventListener('perp-account-erasing', ({detail}) => {
    erasedDuringRead?.add(JSON.stringify([detail.venue,detail.account]));
    if (owner?.account === detail.account && owner.venue === detail.venue) clear.onclick();
  });
  file.onchange = async () => {
    const item = file.files[0], ticket = ++generation;
    evidence = owner = savedFile = null;
    loading = !!item && !!currentData;
    erasedDuringRead = loading ? new Set() : null;
    fileStatus.textContent = '';
    recalculate();
    if (!item || !currentData) return;
    try {
      if (item.size > maxExecutionEvidenceBytes) throw Error(tr('8 MiB以下の資料を選んでください。','Choose a file up to 8 MiB.'));
      // Public book files also use this picker and can be read without local storage.
      const fenceRead = fileImportFences().then(fences => ({fences}), error => ({error}));
      const bytes = await item.arrayBuffer();
      if (ticket !== generation) return;
      let text;
      try { text = new TextDecoder('utf-8', {fatal:true}).decode(bytes); }
      catch { throw Error(tr('UTF-8のJSONファイルを選んでください。', 'Choose a UTF-8 JSON file.')); }
      const parsed = parseExecutionEvidence(text, currentData.exchange, currentData.symbol);
      if (parsed.orders) {
        const { venue, account } = parsed, id = JSON.stringify([venue,account]);
        const {fences,error} = await fenceRead;
        if (error) throw error;
        const generations = await checkFileImport(fences,[{venue,account}]);
        if (ticket !== generation) return;
        if (erasedDuringRead.has(id)) throw Error(tr('口座のデータが変更されました。資料を再選択してください。',
          'Account data changed. Select the file again.'));
        owner = { venue, account, generation:generations[id] };
      } else {
        const packed = await packEvidence(text);
        if (ticket !== generation) return;
        savedFile = packed;
      }
      evidence = parsed;
      fileStatus.textContent = tr('取込済み · 出典は利用者の申告です。','Loaded · Source supplied by user.');
    } catch (e) {
      if (ticket === generation) {
        file.value = '';
        fileStatus.textContent = e.message;
      }
    }
    if (ticket === generation) {
      erasedDuringRead = null;
      loading = false;
      recalculate();
    }
  };
  return (data,calc,asOf,bookDraft,costSchedule) => {
    if (currentData !== data) {
      currentData = data;
      owner = erasedDuringRead = null;
      generation++;
      loading = false;
      evidence = null; savedFile = null;
      file.value = '';
      fileStatus.textContent = '';
    }
    archive.select(data);
    output.replaceChildren();
    panel.hidden = !data;
    if (calc) {
      delete calc.execution;
      delete calc.nativeBookExecution;
      delete calc.executionFile;
      delete calc.executionOwner;
      delete calc.recordedBookSource;
    }
    fields.lossPct.parentElement.hidden = false;
    if (!data || !panel.open) return;
    const demo = data.mode === 'demo';
    const supported = demo || ['bulk','pacifica','phoenix'].includes(data.exchange);
    uploader.hidden = demo || !supported;
    clear.hidden = uploader.hidden || !file.value;
    inputs.hidden = note.hidden = limits.hidden = !supported;
    if (!supported) {
      return unavailable(tr('オラクル参照足では当時の板を確認できないため推定を保留します。', 'Oracle candles do not provide historical order books. Estimate withheld.'));
    }
    fields.lossPct.parentElement.hidden = note.hidden = !!(evidence?.windows || evidence?.orders);
    if (loading) return unavailable(tr('板とマーク価格を読み込み中です。', 'Reading books and mark prices.'));
    if (!calc) {
      output.textContent = tr('注文の試算欄の入力と市場データを確認してください。', 'Check the order inputs and market data.');
      return;
    }
    if (demo && !evidence) evidence = demoExecutionEvidence(data);
    const chosen = evidence ?? (!file.value && archive.evidence(asOf));
    if (!chosen) {
      return unavailable(tr('同じ取引所・銘柄の過去の板とマーク価格を読み込んでください。リプレイでは合成例を試せます。',
        'Load historical order books and marks for this market. Switch to Replay for a synthetic example.'));
    }
    // The saved thresholds are numbers. Never silently round an entered
    // threshold onto the other side of a liquidation or quality boundary.
    const activeFields = Object.entries(fields).filter(([key]) => key !== 'lossPct' || (!chosen.windows && !chosen.orders));
    if (!activeFields.every(([,f]) => f.validity.valid && numeric(f.value) &&
        decimal(f.value,{exact:true}) === decimal(f.valueAsNumber)))
      return unavailable(tr('清算条件と表示基準の範囲・桁数を確認してください。',
        'Check the range and precision of the liquidation threshold and sample criteria.'));
    const screen = {...defaultScreen,...Object.fromEntries(activeFields.map(([id,field]) => [id,field.valueAsNumber]))};
    const native = chosen.automatic && chosen.quote === 'USDC';
    const nativeAmounts = native ? archive.notionals() : {};
    if (native && costSchedule)
      return unavailable(tr('USDC建ての自動記録とUSD基準の時点別費用資料を照合できないため、純損益を保留します。',
        'Net P&L is withheld because the native USDC book cannot be reconciled with the USD historical cost schedule.'));
    if (native && ![nativeAmounts.notional,nativeAmounts.compareNotional].every(v => numeric(v) && Number(v) > 0))
      return unavailable(tr('記録はUSDC建てです。両方のUSDC元本を入力してください。', 'The recorded market is quoted in USDC. Enter both USDC notionals.'));
    const result = executionEstimate(calc.sim,{...calc.draft,...bookDraft,...nativeAmounts},chosen,
      {venue:data.exchange,symbol:data.symbol,asOf,mode:data.mode,costSchedule},screen);
    if (!result) {
      return unavailable(tr('元本（小数点以下30桁まで）、清算条件、表示基準を確認してください。',
        'Check the notionals (up to 30 decimal places), liquidation threshold and sample criteria.'));
    }
    const receipts = result.basis==='order-receipts';
    if (receipts) output.append(node('p',tr('持込の成行注文と出口約定を記録の成立量・USD費用で照合しました。出典は利用者の申告です。',
      'Matches imported market orders and exit fills using executed quantities and recorded USD costs. Source supplied by the user.')));
    if (native) calc.nativeBookExecution = result;
    else {
      calc.execution = result;
      if (receipts) calc.executionOwner = owner;
      if (savedFile) calc.executionFile = savedFile;
      if (chosen.automatic) calc.recordedBookSource = archive.snapshot();
    }
    output.append(node('strong',outcomeText(result)),node('p',summaryText(result)));
    if (result.orderCases) output.append(orderCaseDetails(result));
    if (result.costCases?.length) output.append(replayCostDetails(result.costCases, costSchedule));
    if (result.count) output.append(periodTable(result));
    return result;
  };
}
