import {confirmCandidate, gmHistoryOrigin, orderHistoryCandidates} from './order-history-candidates.js';
import {receiptTerms} from './order-intent.js';
import {button, el} from './review-elements.js';
import {storedHistory} from './review-history.js';
import {replaceEntryReference} from './storage.js';
import {tr} from './i18n.js';

export function orderHistoryPicker(box,plan,refresh) {
  const terms = receiptTerms(plan);
  if (!terms || !['market','limit'].includes(terms.orderType)) return;
  const gm = plan.venue==='gmtrade', fill = plan.venue==='jupiter';
  const panel = el('details',null,'history-candidates');
  const status = el('p'), results = el('div');
  status.setAttribute('role','status');
  const summary = el('summary',tr('取引所の履歴から探す','Find in exchange history'));
  const source = gm ? 'GMTrade (squids.live)' : {phoenix:'Phoenix',pacifica:'Pacifica',jupiter:'Jupiter'}[plan.venue];
  const hint = el('p',tr(
    '公開アドレスを'+source+'に送り、保存後の'+plan.symbol+'の候補を表示します。履歴ファイルは不要です。候補を1件選び、再照合に成功したときだけこの計画に識別子を登録します。',
    'Send the public address to '+source+' to list '+plan.symbol+' candidates after this plan. No file needed. An ID is registered only after you select a candidate and it passes verification.'));
  if (gm || fill) {
    hint.append(tr(' 照合できるのは選んだ約定のIDと明細です。送信や元の注文種別は確認できません。計画の数量や指値との比較ができない場合は参考IDとしてのみ記録し、約定と自動照合しません。',
      ' This checks a selected fill ID and its details. Submission and the original order type remain unverified. If the quantity or limit cannot be compared, the ID is saved for reference only and will not link a fill.'));
    if (fill && plan.inputUnit !== 'USD') hint.append(tr(' Jupiterの履歴はUSDの変動額のみで、画面に表示された原資産数量は未確認です。',
      ' Jupiter reports USD changes. The rounded token size shown on the ticket cannot be verified.'));
    if (gm && plan.symbol !== 'SOL') hint.append(tr(' 指数トークン原単位から原資産数量・単価への換算は未確認です。',
      ' Conversion from index atoms to token quantity and price is unverified.'));
  }
  let controller, saving = false;
  function clear() {
    controller?.abort();
    results.replaceChildren();
    status.textContent = '';
    load.disabled = false;
  }
  const load = button(tr('候補を取得','Load candidates'),async()=>{
    if (saving || !box.isConnected || !panel.open) return;
    clear();
    load.disabled = true;
    controller = new AbortController();
    const signal = controller.signal;
    const current = () => box.isConnected && panel.open && !signal.aborted;
    status.textContent = tr('履歴を照会中…','Checking history…');
    try {
      if (gm && globalThis.chrome?.permissions && !await chrome.permissions.request({origins:[gmHistoryOrigin]}))
        throw Error(tr('GMTradeの読み取り許可が必要です。','GMTrade read permission is required.'));
      if (!current()) return;
      const rows = await orderHistoryCandidates(plan,fetch,AbortSignal.any([signal,AbortSignal.timeout(30000)]));
      if (!current()) return;
      if (!rows.length) {
        status.textContent = tr('該当する候補なし。取得範囲外の注文や未約定の有無は確定できません。',
          'No candidates found. Orders outside this history and unfilled orders may be missing.');
        return;
      }
      const label = el('label',fill ? tr('増加約定の取引ID','Increase fill transaction') :
        gm ? tr('増加約定の注文アドレス','Increase order address') : tr('注文','Order'));
      const select = el('select');
      select.append(new Option(tr('履歴を確認して選択','Review and select an entry'),''));
      for (const [i,row] of rows.entries()) select.append(new Option([
        new Date(row.time).toISOString(),row.amount+' '+row.unit,
        ...(row.quantity ? [row.quantity+' '+plan.symbol] : []),
        ...(row.price ? [row.price+' USD / '+plan.symbol] : row.pricePerAtom ? [row.pricePerAtom+' USD / index atom'] : []),
        ...(row.referenceOnly ? [tr('参考IDのみ','Reference only')] : []),row.id,
      ].join(' · '),String(i)));
      label.append(select);
      const reference = el('p');
      const attach = button(tr('選択した履歴を再照合して登録','Recheck and register selection'),async()=>{
        const row = rows[select.value];
        if (!current() || !row || saving) return;
        saving = select.disabled = attach.disabled = load.disabled = true;
        status.textContent = tr('選択した識別子を再照合中…','Rechecking the selected ID…');
        try {
          const result = await confirmCandidate(plan,row,storedHistory,fetch,AbortSignal.any([signal,AbortSignal.timeout(30000)]));
          if (!current()) return;
          await replaceEntryReference(plan,result.id,()=>current() && rows[select.value]===row,result.report);
          await refresh();
        } catch (error) {
          if (current()) status.textContent = error.message;
        } finally {
          saving = select.disabled = load.disabled = false;
          attach.disabled = !select.value;
        }
      });
      select.onchange = () => {
        const selected = rows[select.value];
        attach.disabled = !selected;
        attach.textContent = selected?.referenceOnly ? tr('再照合して参考IDとして記録','Recheck and save as reference only') :
          tr('選択した履歴を再照合して登録','Recheck and register selection');
        reference.textContent = selected ? plan.symbol+' · '+plan.side+' · '+select.selectedOptions[0].text : '';
      };
      attach.disabled = true;
      results.append(label,reference,attach);
      status.textContent = tr('候補 '+rows.length+'件。送信時の注文と同じか確認してください。','Candidates · '+rows.length+'. Check which one you submitted.');
    } catch (error) { if (current()) status.textContent = error.message; }
    finally { if (current() && !saving) load.disabled = false; }
  });
  panel.addEventListener('toggle',()=>{ if (!panel.open) clear(); });
  panel.append(summary,hint,el('p',plan.account+' · '+(plan.subaccount ? plan.subaccount+' · ' : '')+plan.side+
    ' · '+terms.orderType+' · '+(terms.rawQuantity ?? terms.displayedQuantity ?? plan.inputValue ?? '—')+' '+plan.inputUnit+
    (terms.limitPrice ? ' · '+terms.limitPrice+' USD' : '')),load,status,results);
  box.append(panel);
}
