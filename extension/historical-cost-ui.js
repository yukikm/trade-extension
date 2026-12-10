import { tr } from './i18n.js';
import { parseCostSchedule, maxCostFileBytes, expandReplayCosts } from './historical-costs.js';
import { el } from './review-elements.js';

const utc = ms => new Date(ms).toISOString().replace('T', ' ').replace('.000Z', ' UTC');
const gapLabels = () => ({
  entry: tr('入口手数料', 'entry fee'), exit: tr('出口手数料', 'exit fee'), funding: tr('資金調達の履歴', 'funding history'),
  quantity: tr('マーク時点の原資産数量', 'base quantity at funding'), borrowing: tr('借入料の適用期間', 'borrowing coverage'),
  fx: tr('計上時点のUSD換算', 'USD conversion at settlement'), scope: tr('取引所・市場・方向', 'exchange, market or side'),
});

export function costPicker(parent, changed) {
  const section = el('details'), label = el('label', tr('時点別の適用条件（JSON）', 'Effective historical terms (JSON)'));
  const input = el('input'), status = el('p');
  const clear = el('button', tr('資料を外す', 'Remove schedule'));
  Object.assign(clear, { type: 'button', hidden: true });
  Object.assign(input, { type: 'file', accept: '.json,application/json' });
  label.append(input);
  status.setAttribute('role', 'status');
  section.append(el('summary', tr('再生に使う費用資料', 'Cost data for replay')), label, clear, status);
  parent.append(section);
  let request = 0, schedule = null;
  function reset() {
    request++;
    schedule = null;
    input.value = '';
    clear.hidden = true;
    status.textContent = tr('手入力の固定料率を使用します。', 'Using the manually specified fixed rates.');
  }
  reset();
  clear.onclick = () => { reset(); changed(); };
  input.onchange = async () => {
    const ticket = ++request, file = input.files[0];
    if (!file) { reset(); changed(); return; }
    // An invalid replacement must not silently revive a previous file or the
    // manual calculation. Clear it explicitly to return to fixed rates.
    schedule = { source: file.name, scope: tr('資料の確認待ち', 'Awaiting valid terms') };
    clear.hidden = false;
    status.textContent = tr('読込中…', 'Reading…');
    changed();
    try {
      if (file.size > maxCostFileBytes) throw Error(tr('1 MiB以下の資料を選んでください。', 'Select a file of 1 MiB or less.'));
      const parsed = parseCostSchedule(new TextDecoder('utf-8', { fatal: true }).decode(await file.arrayBuffer()));
      if (ticket !== request) return;
      schedule = parsed;
      status.textContent = [parsed.venue, parsed.market, parsed.side, parsed.scope, parsed.source,
        utc(parsed.from) + ' – ' + utc(parsed.to)].join(' · ');
    } catch (error) {
      if (ticket !== request) return;
      status.textContent = tr('資料を確認できないため純損益を保留します。', 'Net P&L withheld. ') + error.message;
    }
    changed();
  };
  return { get: () => schedule, reset, section };
}

export function costDetails(cost) {
  const box = el('details');
  box.append(el('summary', tr('価格差と受払 · ', 'Price change and cash flows · ') + cost.scope),
    el('p', cost.source + ' · ' + tr('価格差 ', 'Gross ') + (cost.gross ?? '—') + ' USD · ' +
      tr('既知の受払 ', 'Known cash flows ') + cost.knownCash + ' USD · ' + tr('純額 ', 'Net ') + (cost.net ?? '—') + ' USD'));
  if (cost.grossCurrency && cost.grossCurrency !== 'USD') {
    const rate = fx => fx.usdPerUnit + ' USD/' + fx.currency + ' · ' + utc(fx.at) + ' · ' + fx.source;
    box.append(el('p', tr('元通貨の価格差 ', 'Price change in quote currency ') +
      (cost.grossNative ?? '—') + ' ' + cost.grossCurrency));
    if (cost.entryFx) box.append(el('p', tr('入口時換算 ', 'Entry conversion ') + rate(cost.entryFx)));
    if (cost.grossFx) box.append(el('p', tr('出口時換算 ', 'Exit conversion ') + rate(cost.grossFx)));
  }
  const kinds = { ...gapLabels(), funding: tr('資金調達', 'Funding'), borrowing: tr('借入', 'Borrowing') };
  const bases = { receipt: tr('取込明細', 'Imported receipt'), published: tr('資料記載の料率による推定', 'Estimate using supplied terms'),
    estimated: tr('推定', 'Estimated'), imported: tr('入力明細', 'User-supplied entry') };
  if (cost.gaps.length) box.append(el('p', tr('未確認 · ', 'Unverified · ') + cost.gaps.map(g => gapLabels()[g]).join(', ')));
  for (const line of cost.lines) {
    const header = [utc(line.at), kinds[line.kind], bases[line.basis], line.source];
    if (line.inPrice) header.push([tr('執行価格に算入済み', 'Already included in the execution price'), line.inclusionSource].filter(Boolean).join(' · '));
    if (line.notionalFx) header.push(tr('入口元本の換算 ', 'Entry notional conversion ') + line.notionalFx.usdPerUnit +
      ' USD/' + line.notionalFx.currency + ' · ' + line.notionalFx.source);
    if (line.native != null) header.push(line.native + ' ' + line.currency);
    if (line.fx != null && line.currency !== 'USD') header.push(line.fx + ' USD/' + line.currency + ' · ' + line.fxSource);
    if (line.original != null && line.terms) header.push(tr('元明細 ', 'Original ') + line.original + ' ' + line.terms.currency,
      (line.terms.conversion?.rate ?? '—') + ' USD/' + line.terms.currency + ' · ' + (line.terms.conversion?.source ?? '—'));
    header.push((line.usd ?? '—') + ' USD');
    box.append(el('p', header.join(' · ')));
  }
  return box;
}

export function replayCostDetails(rows, schedule) {
  const box = el('details'), select = el('select'), label = el('label', tr('判定時刻（UTC）', 'Decision time (UTC)'));
  const values = el('div');
  box.append(el('summary', tr('各局面の時点別費用', 'Historical costs by setup')), label, values);
  label.append(select);
  for (const [i, r] of rows.entries()) select.add(new Option(utc(r.time), String(i)));
  function show() {
    const r = rows[select.selectedIndex];
    values.replaceChildren();
    if (!r) return;
    for (const [label, summary] of [[tr('今回', 'Current'), r.current], [tr('比較', 'Comparison'), r.comparison]]) {
      values.append(el('b', label), summary
        ? costDetails(expandReplayCosts(summary, schedule, r.entryTime, summary.exitTime ?? r.exitTime))
        : el('p', tr('執行価格・数量を確認できません。', 'Execution price or quantity is unavailable.')));
    }
  }
  select.onchange = show;
  box.ontoggle = () => { if (box.open) show(); };
  return box;
}
