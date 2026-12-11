import { tr } from './i18n.js';

const choices = {
  long:['ロング優位','Long advantage'], short:['ショート優位','Short advantage'],
  wait:['両方見送り','Skip both'], uncertain:['差を判断できない','No reliable difference'],
};
const reasons = {
  consistent:['費用控除後の差が各期間で同じ方向です。','The after-cost difference has the same sign across periods.'],
  bothNegative:['費用を引くと両方向とも平均がマイナスです。','Both directions have negative average returns after costs.'],
  tie:['費用控除後の差がありません。','After-cost results are tied.'],
  reversal:['期間によって優位な方向が入れ替わります。','The ranking changes between periods.'],
  missing:['同じ局面の価格または費用が不足しています。','Matched prices or costs are missing.'],
  insufficient:['期間ごとの比較件数が不足しています。','Too few matched observations in a period.'],
  unsupported:['同じ保有時間で比較するため、時間決済を選択してください。','Select a time exit to compare the same holding period.'],
};
function el(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}
const usd = x => x == null ? '—' : new Intl.NumberFormat('en-US', {maximumSignificantDigits:8}).format(x) + ' USD';
const rate = x => x == null ? '—' : (100 * x).toFixed(1) + '%';
const choice = key => choices[key] ? tr(...choices[key]) : '—';
export function directionLabel(r) {
  return choice(r.verdict) + ' · ' + tr(...reasons[r.reason]);
}
export function directionView(r) {
  const view = el('div');
  view.className = 'direction-comparison';
  view.append(el('strong', directionLabel(r)), el('p', r.market + ' · ' + new Date(r.asOf).toISOString() +
    ' · ' + usd(r.notional) + ' · ' + r.holdMinutes + tr('分', ' min') +
    tr(' · 共通標本 ', ' · Matched ') + r.count + tr(' · 欠損 ', ' · Missing ') + r.missing));
  const table = el('table');
  const add = (tag, values) => {
    const row = el('tr');
    for (const text of values) row.append(el(tag,text));
    table.append(row);
  };
  add('th', [tr('方向','Side'),tr('費用控除後平均','Mean after costs'),tr('下位10%平均','Worst 10% mean')]);
  for (const side of ['long','short']) add('td', [side === 'long' ? tr('ロング','Long') : tr('ショート','Short'),
    usd(r[side]?.mean),usd(r[side]?.worstDecileMean)]);
  view.append(table,el('p',tr('反対材料 · 下位の損失と期間別の差も確認してください。過去の平均は次の約定を保証しません。',
    'Counterevidence · Check downside and period differences. A historical average cannot guarantee the next fill.')));
  const details = el('details');
  details.append(el('summary',tr('期間別の検算と未使用期間の評価','Check periods and holdout evaluation')));
  for (const p of r.periods ?? []) details.append(el('p', new Date(p.start).toISOString() + ' – ' +
    new Date(p.end).toISOString() + ' · n=' + p.count + tr(' · ロング − ショート ', ' · Long − short ') + usd(p.gap)));
  const e = r.evaluation;
  if (e?.count) details.append(el('p',tr('未使用期間 ', 'Holdout ') + 'n=' + e.count +
    tr(' · 単純平均 ', ' · Simple mean ') + choice(e.baseline) + ' ' + usd(e.baselineMean) +
    tr(' · 事前判定 ', ' · Frozen comparison ') + choice(e.forecast) + ' ' + usd(e.forecastMean) +
    tr(' · 不一致率 ', ' · Disagreement ') + rate(e.disagreementRate) + tr(' · 保留率 ', ' · Abstention ') + rate(e.abstentionRate)));
  view.append(details);
  return view;
}
