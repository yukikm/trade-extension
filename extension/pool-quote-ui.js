import { textAmount } from './decimal.js';
import { tr } from './i18n.js';
import { parsePoolQuotes, poolFill, poolPair, poolQuoteBytes } from './pool-quotes.js';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
const reasons = () => ({ state: tr('同時点・方向の記録なし', 'Missing state at the requested time or side'),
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
  let market, archive, error, ticket = 0, cutoff, loading = false;
  panel.addEventListener('toggle', update);
  pick.addEventListener('change', update);
  uploader.addEventListener('change', async () => {
    const id = ++ticket, file = uploader.files[0];
    error = ''; archive = null; cutoff = null;
    loading = !!file;
    update();
    if (!file || !market) return;
    try {
      if (file.size > poolQuoteBytes) throw Error(tr('資料は2 MiBまでです。', 'Archive exceeds 2 MiB.'));
      const bytes = await file.arrayBuffer();
      if (id !== ticket) return;
      archive = parsePoolQuotes(new TextDecoder('utf-8', { fatal: true }).decode(bytes), market.exchange, market.symbol);
    } catch (err) { if (id === ticket) error = err.message; }
    if (id === ticket) { loading = false; update(); }
  });
  return (data, calc, asOf, draft) => {
    if (market !== data) {
      market = data; ++ticket; archive = null; error = ''; cutoff = null; loading = false; uploader.value = '';
    }
    panel.hidden = data?.mode !== 'live' || !['jupiter', 'gmtrade'].includes(data.exchange);
    output.replaceChildren();
    if (panel.hidden || !panel.open) return;
    picker.hidden = !archive;
    status.textContent = error || (loading ? tr('読込中…', 'Loading…') : archive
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
    const historical = { state: 0, size: 0, liquidity: 0 };
    const cases = calc?.sim?.cases || [];
    let matched = 0;
    for (const entry of cases) {
      const pair = poolPair(archive, entry.entryTime, draft);
      if (pair.reason) historical[pair.reason]++; else matched++;
    }
    output.append(element('p', tr('過去の入口で2サイズ照合 ', 'Historical entries with both quotes ') + matched + '/' + cases.length + ' · ' +
      Object.entries(historical).map(([code,n]) => why[code] + ' ' + n).join(' · ')));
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
    let positions;
    if (quotes.some(q => q.receipt)) { try { positions = journal()?.nativePositions; } catch { /* Journal may still be loading. */ } }
    const receipts = quotes.map(q => poolFill(archive, snapshot, q, positions ?? []));
    row(tr('対応する実約定価格 ', 'Matched fill price ') + priceUnit, receipts.map(r => r?.price ?? tr('未照合', 'Unverified')));
    row(tr('指定明細の約定時刻', 'Referenced fill time'), receipts.map(r => r ? new Date(r.at).toISOString() : '—'));
    row(tr('実明細の手数料 (USD)', 'Fee on matched receipt (USD)'), receipts.map(r => r?.fee ?? '—'));
    output.append(table, element('p', tr('取得元と時刻は持込資料の申告です。指定した実明細は事後照合に使います。価格影響・手数料の表示額を重ねて控除する処理はありません。',
      'Source and observation time are supplied by the archive. Matched fills are retrospective. Impact and fee disclosures are shown independently.')));
  };
}
