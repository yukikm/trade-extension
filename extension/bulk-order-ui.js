import { tr } from './i18n.js';
import { orderSummary } from './bulk-plan-match.js';
import { button, choice, el } from './review-elements.js';

// Keep distinct clicks and price ticks distinguishable when the user picks an ID.
const time = (ms, subMs = '') => new Date(ms).toISOString().replace('T', ' ').replace('Z', subMs + ' UTC');
const usd = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD', maximumFractionDigits: 30 });
const type = order => order.type === 'limit' ? tr('指値', 'Limit') +
  (order.price == null ? '' : ' ' + usd.format(order.price)) : tr('成行', 'Market');

export function bulkClickLabel(plan) {
  const { orderType, limitPrice } = plan.capture;
  const price = limitPrice ?? (plan.quote?.priceKind === 'limit-field' ? plan.quote.price : plan.bulkReceipt?.limitPrice);
  return time(plan.time) + (orderType ? ' · ' + type({ type: orderType, price }) : '');
}

export function bulkOrderPanel(result, save) {
  const panel = el('section', null, 'bulk-order-match');
  const { orderId, order, candidates, suggestion, asOf } = result;
  const note = el('p');
  note.setAttribute('role', 'status');
  let selected = orderId || suggestion || '', select;
  const action = button(orderId ? tr('注文IDの照合を解除', 'Unlink order ID') : tr('この注文IDを確認', 'Confirm order ID'), async () => {
    if (!selected || action.disabled) return;
    action.disabled = true;
    if (select) select.disabled = true;
    note.textContent = tr('保存中…', 'Saving…');
    try {
      await save(selected, Boolean(orderId), () => panel.isConnected);
    } catch (error) {
      note.textContent = error.message;
      action.disabled = false;
      if (select) select.disabled = false;
    }
  });
  const detail = el('div');
  function describe(row) {
    detail.replaceChildren();
    if (!row) return;
    detail.append(el('strong', orderSummary(row)),
      el('p', type(row) + ' · ' + (row.status === 'open' ? tr('発注 ', 'Placed ') : tr('終了 ', 'Ended ')) + time(row.time, row.subMs)),
      el('p', tr('注文ID　', 'Order ID ') + row.orderId));
    if (row.filled !== '0') detail.append(el('p',
      (result.fillCount ? tr(result.fillCount + '件の約定を照合 · ', result.fillCount === 1 ? '1 verified fill · ' : result.fillCount + ' verified fills · ') : '') +
      tr('加重平均価格 ', 'Weighted average price ') + usd.format(row.vwap)));
  }
  if (orderId) {
    panel.append(el('strong', result.automatic && !order
      ? tr('BULK · 注文IDの再照合を保留中', 'BULK · Order ID verification pending')
      : result.automatic
      ? tr('BULK · 送信結果と注文IDが一致', 'BULK · Order ID matched to response')
      : tr('BULK · 注文ID確認済み', 'BULK · Order ID confirmed')));
    describe(order);
    if (!order) detail.append(el('p', result.conflict
      ? tr('この注文または計画には別の照合があります。取引レビューで手動照合と明細の計画IDを確認してください。',
        'This order or plan already has a link. Check manual links and imported plan IDs in Trade review.')
      : tr('注文状況を確認できません。取引レビューで再取得してください。', 'Order status unavailable. Reload the history in Trade review.')),
      el('p', tr('注文ID　', 'Order ID ') + orderId));
    else if (order.filled !== '0' && !result.matched)
      detail.append(el('p', tr('注文の成立分と取込済み約定の照合を保留中です。取引レビューで再取得してください。',
        'The filled amount has not been verified against imported fills. Reload the history in Trade review.')));
  } else if (candidates.length) {
    panel.append(el('strong', tr('BULK · 計画未照合', 'BULK · Plan unmatched')),
      el('p', tr('数量と方向が一致する候補です。取引所で注文IDを確認してください。',
        'These orders match the size and side. Check the order ID on BULK before confirming.')));
    const field = choice(tr('注文IDの候補', 'Possible order IDs'),
      [['', tr('注文を選択', 'Select an order')], ...candidates.map(o =>
        [o.orderId, time(o.time, o.subMs) + ' · ' + type(o) + ' · ' + o.orderId])], selected, id => {
        selected = id;
        describe(candidates.find(o => o.orderId === id));
        action.disabled = !id;
        note.textContent = '';
      });
    select = field.querySelector('select');
    action.disabled = !selected;
    panel.append(field);
    describe(candidates.find(o => o.orderId === selected));
  } else {
    panel.append(el('strong', tr('BULK · 計画未照合', 'BULK · Plan unmatched')),
      el('p', tr('注文IDの候補を確認できません。取引レビューで履歴を再取得してください。',
        'No order ID could be identified. Reload the history in Trade review.')));
  }
  panel.append(detail);
  if (asOf != null) panel.append(el('small', tr('取得時点 ', 'As of ') + time(asOf)));
  if (orderId || candidates?.length) panel.append(action, note);
  return panel;
}
