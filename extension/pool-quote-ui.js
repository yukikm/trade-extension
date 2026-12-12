import { textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { mountPoolBank } from './pool-bank-ui.js';
import { archiveReceiptFields, parsePoolQuotes, poolFill, poolPair, poolQuoteBytes } from './pool-quotes.js';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
const reasons = () => ({
  no_quote: tr('対応する見積りペアなし', 'No matching quote pair'), state: tr('同時点・方向の記録なし', 'Missing state at the requested time or side'),
  same_size: tr('大小の元本が同額', 'Both notionals are equal'),
  no_reference: tr('約定明細の指定なし', 'No receipt reference'),
  no_history: tr('照合する履歴なし', 'No imported history'),
  receipt_missing: tr('該当口座・建玉の入口明細なし', 'Opening receipt not found for this account and position'),
  ambiguous: tr('入口明細が複数', 'Ambiguous opening receipts'),
  source: tr('取得経路未確認', 'Unverified import source'),
  chronology: tr('時刻・slot不一致', 'Time or slot mismatch'),
  collateral: tr('担保不明または不一致', 'Collateral missing or mismatched'),
  market: tr('市場・新規建玉の根拠不一致', 'Market or opening state mismatch'),
  receipt_size: tr('明細の元本不明または不一致', 'Receipt notional missing or mismatched'),
  price: tr('約定価格不足', 'Missing execution price'),
  size: tr('一致する2サイズの見積りなし', 'Missing quote for one or both sizes'),
  liquidity: tr('記録された流動性を超過', 'Recorded available liquidity exceeded') });

export function mountPoolQuotes(panel, update, journal) {
  const uploader = element('input'), pick = element('select'), status = element('p'), output = element('div');
  uploader.type = 'file';
  uploader.accept = '.json,application/json';
  const upload = element('label', tr('保存済みプール見積り（端末内JSON）', 'Saved pool quote archive (local JSON)'));
  const picker = element('label', tr('再現する観測時刻（UTC）', 'Observation to inspect (UTC)'));
  upload.append(uploader);
  picker.append(pick);
  status.setAttribute('role', 'status');
  panel.append(element('summary', tr('2サイズのプール見積りを照合', 'Compare two pool quotes')), upload, status, picker, output);
  // Erasure is announced before the journal transaction commits. Exclude its
  // old rows from both comparisons until the refreshed journal takes over.
  const retired = new WeakSet();
  function readPositions() {
    try { return (journal()?.nativePositions ?? []).filter(position => !retired.has(position)); }
    catch { return []; }
  }
  const renderBank = mountPoolBank(panel,readPositions,reasons);
  let market, archive, error, ticket = 0, cutoff, pendingErasures;
  function forgetArchiveReceipts(account) {
    for (const snapshot of archive?.snapshots.values() ?? []) {
      for (const quote of snapshot.quotes.values()) {
        if (quote.receipt?.account === account) delete quote.receipt;
      }
    }
  }
  window.addEventListener('perp-account-erasing', ({detail}) => {
    if (!detail?.account || market?.exchange !== detail.venue || !['jupiter','gmtrade'].includes(detail.venue)) return;
    for (const position of readPositions()) {
      if (position?.venue === detail.venue && position.account === detail.account) retired.add(position);
    }
    pendingErasures?.add(detail.account);
    forgetArchiveReceipts(detail.account);
    update();
  });
  panel.addEventListener('toggle', update);
  pick.addEventListener('change', update);
  uploader.addEventListener('change', async () => {
    const id = ++ticket, file = uploader.files[0];
    uploader.value = '';
    error = ''; archive = null; cutoff = null;
    pendingErasures = file && market ? new Set() : null;
    update();
    if (!file || !market) return;
    try {
      if (file.size > poolQuoteBytes) throw Error(tr('資料は2 MiBまでです。', 'Archive exceeds 2 MiB.'));
      const bytes = await file.arrayBuffer();
      if (id !== ticket) return;
      archive = parsePoolQuotes(new TextDecoder('utf-8', { fatal: true }).decode(bytes), market.exchange, market.symbol);
      for (const account of pendingErasures) forgetArchiveReceipts(account);
    } catch (err) { if (id === ticket) error = err.message; }
    if (id === ticket) { pendingErasures = null; update(); }
  });
  return (data, calc, asOf, draft) => {
    if (market !== data) {
      market = data; ++ticket; archive = null; error = ''; cutoff = null; pendingErasures = null; uploader.value = '';
    }
    panel.hidden = data?.mode !== 'live' || !['jupiter', 'gmtrade'].includes(data.exchange);
    output.replaceChildren();
    renderBank(data,draft);
    if (panel.hidden || !panel.open) return;
    picker.hidden = !archive;
    status.textContent = error || (pendingErasures ? tr('読込中…', 'Loading…') : archive
      ? [archive.source, archive.venue, archive.symbol, archive.pool, archive.side, tr('担保 ', 'Collateral ') + archive.collateral].join(' · ')
      : tr('同じプール状態の記録が必要です。オラクル足だけでは執行価格を判定できません。', 'Supply quotes from one pool state. An oracle candle alone cannot establish an execution price.'));
    if (!archive || !Number.isSafeInteger(asOf)) return;
    if (cutoff !== asOf) {
      cutoff = asOf;
      pick.replaceChildren(new Option(tr('選択足の基準時刻 ', 'Selected chart cutoff ') + new Date(asOf).toISOString(), String(asOf)));
      for (const at of [...archive.snapshots.keys()].filter(at => at < asOf).sort((a,b) => b-a))
        pick.add(new Option(new Date(at).toISOString(), String(at)));
    }
    const why = reasons();
    const historical = { state: 0, size: 0, same_size: 0, liquidity: 0 };
    const receiptReasons = new Map();
    const positions = readPositions();
    let fillCount = 0, bothFilled = 0;
    const cases = calc?.sim?.orderSignals ?? calc?.sim?.cases ?? [];
    let matched = 0;
    for (const entry of cases) {
      const pair = poolPair(archive, entry.entryTime, draft);
      if (pair.reason) {
        historical[pair.reason]++;
        receiptReasons.set('no_quote', (receiptReasons.get('no_quote') || 0) + 2);
        continue;
      }
      matched++;
      let pairFills = 0;
      for (const quote of pair.quotes) {
        const fill = poolFill(archive, pair.snapshot, quote, positions);
        if (fill.reason) receiptReasons.set(fill.reason, (receiptReasons.get(fill.reason) || 0) + 1);
        else pairFills++;
      }
      fillCount += pairFills;
      if (pairFills === 2) bothFilled++;
    }
    output.append(element('p', tr('過去の入口で2サイズ照合 ', 'Historical entries with both quotes ') + matched + '/' + cases.length + ' · ' +
      Object.entries(historical).map(([code,n]) => why[code] + ' ' + n).join(' · ')));
    output.append(element('p', tr('過去の見積りに対応する実約定 ', 'Historical quote legs with a matched fill ') +
      fillCount + '/' + (cases.length * 2) + [...receiptReasons].map(([key, n]) => ' · ' + why[key] + ' ' + n).join('')));
    output.append(element('p', tr('同じ観測時点の2サイズとも実約定を照合できた入口 ', 'Historical entries with both fills matched to the same observation ') +
      bothFilled + '/' + cases.length));
    const { quotes, snapshot, reason } = poolPair(archive, Number(pick.value), draft);
    if (reason) { output.append(element('p', why[reason])); return; }
    const jupiter = archive.venue === 'jupiter', priceUnit = jupiter ? 'USD / ' + data.symbol : 'USD / index atom';
    output.append(element('p', 'Slot ' + snapshot.slot + ' · ' + tr('オラクル ', 'Oracle ') + textAmount(snapshot.oracleMin) + (snapshot.oracleMin === snapshot.oracleMax ? '' : ' – ' + textAmount(snapshot.oracleMax)) + ' ' + priceUnit +
      ' · ' + tr('利用可能流動性 ', 'Available liquidity ') + textAmount(snapshot.liquidity) + ' USD'));
    const table = element('table'); table.className = 'numbers';
    const head = table.createTHead().insertRow();
    for (const text of [tr('記録された項目', 'Recorded value'), tr('今回', 'Current size'), tr('比較', 'Comparison size')]) head.append(element('th', text));
    const body = table.createTBody();
    const row = (name, values) => { const r = body.insertRow(); r.append(element('th', name), ...values.map(value => element('td', value))); };
    const amounts = (name, key) => row(name, quotes.map(q => textAmount(q[key])));
    amounts(tr('元本 (USD)', 'Notional (USD)'), 'size');
    if (!jupiter) amounts(tr('指数トークンの最小単位数', 'Index token atoms'), 'quantity');
    amounts(tr('見積執行価格 ', 'Quoted execution price ') + priceUnit, 'price');
    amounts(jupiter ? tr('新規手数料 (USD)', 'Opening fee (USD)') : tr('担保建て注文手数料の時点換算 (USD)', 'Order fee at collateral valuation (USD)'), 'fee');
    amounts(jupiter ? tr('見積りの価格影響手数料 (USD)', 'Quoted price impact fee (USD)') : tr('執行価格に反映済みの価格影響額 (USD)', 'Price impact included in execution (USD)'), 'impact');
    const receipts = quotes.map(q => poolFill(archive, snapshot, q, positions));
    const fields = quotes.map((quote,i) => archiveReceiptFields(archive,quote,receipts[i]));
    const comparison = (name, key, part) => row(name, fields.map(f => f?.[key]?.[part] ?? '—'));
    row(tr('対応する実約定価格 ', 'Matched fill price ') + priceUnit, receipts.map(r => r.reason ? why[r.reason] : r.price));
    row(tr('指定明細の約定時刻', 'Referenced fill time'), receipts.map(r => r.reason ? '—' : new Date(r.at).toISOString()));
    if (jupiter) {
      row(tr('実明細の手数料総額（借入込み、USD）', 'Reported fee including borrow (USD)'), receipts.map(r => r.fee ?? '—'));
      comparison(tr('実明細の新規手数料（借入除外、USD）', 'Opening fee excluding borrow (USD)'), 'openingFee', 'actual');
    } else {
      comparison(tr('実明細の注文手数料 (USD)', 'Order fee on receipt (USD)'), 'fee', 'actual');
      amounts(tr('見積注文手数料（担保最小単位）', 'Quoted order fee (collateral atoms)'), 'feeAtoms');
      comparison(tr('実明細の注文手数料（担保最小単位）', 'Order fee on receipt (collateral atoms)'), 'feeAtoms', 'actual');
      comparison(tr('実明細の成立数量（指数最小単位）', 'Filled size (index atoms)'), 'quantity', 'actual');
      comparison(tr('実明細の価格影響額 (USD)', 'Impact on receipt (USD)'), 'impact', 'actual');
    }
    const delta = (name,key) => comparison(tr('差（実明細 − 見積り）', 'Difference (receipt − quote) ') + name,key,'delta');
    delta(tr('執行価格 ', 'Execution price ') + priceUnit, 'price');
    if (jupiter) delta(tr('借入を除く新規手数料 (USD)', 'Opening fee excluding borrow (USD)'), 'openingFee');
    else {
      delta(tr('注文手数料 (USD)', 'Order fee (USD)'), 'fee');
      delta(tr('注文手数料（担保最小単位）', 'Order fee (collateral atoms)'), 'feeAtoms');
      delta(tr('成立数量（指数最小単位）', 'Filled size (index atoms)'), 'quantity');
      delta(tr('価格影響額 (USD)', 'Price impact (USD)'), 'impact');
    }
    output.append(element('p', tr('この時点の見積り2件に対応する実約定 ', 'Matched fills for the two quotes at this observation ') +
      receipts.filter(r => !r.reason).length + '/2'), table, element('p', tr('取得元と時刻は持込資料の申告です。指定した実明細は事後照合に使います。価格影響・手数料の表示額を重ねて控除する処理はありません。',
      'Source and observation time are supplied by the archive. Matched fills are retrospective. Impact and fee disclosures are shown independently.')));
  };
}
