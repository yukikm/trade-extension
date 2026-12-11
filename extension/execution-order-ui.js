import { tr } from './i18n.js';

function element(tag, text) {
  const node = document.createElement(tag);
  if (text != null) node.textContent = text;
  return node;
}

const states = {
  full:['全部成立','Full'],partial:['一部成立','Partial'],unfilled:['未成立','Unfilled'],unknown:['成立量不明','Unknown fills']
};
const reasons = {
  order_missing:['該当する注文・サイズの資料なし','No matching order or size'],
  order_pending:['評価時点で未確定','Evidence unavailable at cutoff'],
  order_terminal:['終了明細と成立量を照合できない','Terminal fill quantity unconfirmed'],
  order_reference:['成立分の出口時点を判定できない','Filled order has no verified replay exit'],
  order_exit:['成立分の出口流動性不足','Missing exit liquidity for the filled amount'],
  order_budget:['成立代金が指定元本を超過','Filled value exceeds the specified notional'],
  order_fx:['時点換算なし','Quote conversion missing'],
  order_fees:['費用不明','Fee evidence missing'],
};
const orderTypes = {market:['成行','Market'],limit:['指値','Limit'],stopMarket:['トリガー成行','Stop market']};
const date = ms => new Date(ms).toISOString().replace('T',' ').replace('Z',' UTC');

export function orderCaseDetails(result) {
  const node = element('details');
  node.append(element('summary',tr('注文の成立状況と除外理由','Order fills and exclusions')));
  if (!result.orderCases.length) return node;
  const sizeLabels = [result.notional,result.compareNotional].map(value => value+' USD');
  for (let index = 0; index < 2; index++) {
    const counts = {full:0,partial:0,unfilled:0,unknown:result.signals-result.orderCases.length};
    for (const row of result.orderCases) counts[row.orders[index].state]++;
    node.append(element('p',sizeLabels[index]+' · '+Object.entries(counts).map(
      ([key,value]) => tr(...states[key])+' '+value+'/'+result.signals).join(' · ')));
  }
  // Render one window at a time even for a long replay. Both live and saved
  // calculations use these exact stored decimal amounts.
  let index = 0;
  const previous = element('button',tr('前の局面','Previous setup'));
  const next = element('button',tr('次の局面','Next setup'));
  previous.type = next.type = 'button';
  const detail = element('div');
  function render() {
    const row = result.orderCases[index];
    const stamp = date(row.entryTime);
    detail.replaceChildren(element('p',stamp+' · '+(row.matched ? tr('共通評価','Matched') : tr('比較除外','Excluded'))));
    row.orders.forEach((order,i) => {
      const parts = [sizeLabels[i],tr(...states[order.state])];
      if (order.type) {
        parts.push(tr(...orderTypes[order.type]),tr('成立／注文／残量 ','Filled / ordered / remaining ')+
          [order.filled,order.requested,order.remaining].join(' / ')+' '+result.symbol);
        if (order.average != null) parts.push(tr('平均価格 ','Average price ')+order.average+' '+result.quote);
        parts.push(tr('期限 ','Expires ')+date(order.deadline));
        if (order.limit != null) parts.push(tr('指値 ','Limit ')+order.limit+' '+result.quote);
        if (order.trigger) parts.push(order.trigger.basis+' '+(order.trigger.direction==='above'?'≥':'≤')+' '+order.trigger.price+' '+result.quote);
        if (result.quote !== 'USD' && order.grossNative != null) parts.push(tr('建値通貨の価格差損益 ', 'Gross P&L in quote currency ')+order.grossNative+' '+result.quote);
        if (order.grossUsd != null) parts.push(tr('価格差損益 ','Gross P&L ')+order.grossUsd+' USD');
        if (order.feeCashUsd != null) parts.push(tr('費用の受払 ','Fee cash flow ')+order.feeCashUsd+' USD');
        if (order.net != null) parts.push(tr('純損益 ','Net P&L ')+order.net+' USD');
      }
      if (order.reason) parts.push(tr(...reasons[order.reason]));
      detail.append(element('p',parts.join(' · ')));
    });
    previous.disabled = index === 0;
    next.disabled = index === result.orderCases.length-1;
  }
  previous.onclick = () => { if (index > 0) { index--; render(); } };
  next.onclick = () => { if (index+1 < result.orderCases.length) { index++; render(); } };
  render();
  node.append(previous,next,detail);
  return node;
}
