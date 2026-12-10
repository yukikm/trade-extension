import { tr } from './i18n.js';
import { accountWrite, readAccountFence } from './account-erasure.js';
import { el, table, button, choice } from './review-elements.js';
import { interventionPrefix, journalOutcomes, journalVenues, listInterventions, writeIntervention } from './interventions.js';

const views = new WeakMap();
const utc = time => new Date(time).toISOString().replace('T', ' ').slice(0, -1);
const names = () => ({
  skipped: tr('見送った', 'Skipped'),
  reduced: tr('数量を減らした', 'Reduced size'),
  continued: tr('続行した', 'Continued'),
  unanswered: tr('未回答', 'No answer'),
});

// The journal can be reviewed before any fills have been imported. Its
// account selector is deliberately independent of the history source.
export function showInterventions(container, venue) {
  const view = views.get(container);
  if (view?.venue === venue) return;
  view?.dispose();
  views.delete(container);
  container.replaceChildren();
  container.hidden = true;
  if (!journalVenues.includes(venue) || !globalThis.chrome?.storage?.local) return;
  const title = tr('休止後の行動記録', 'Pause journal');
  const summary = el('summary', title), details = el('details', null, 'review-help');
  const status = el('p', '', 'review-status'), body = el('div');
  status.setAttribute('role', 'status');
  details.append(summary, el('p', tr(
    'この取引所で休止したSOL・BTC・ETH注文のクリックと自己申告です。約定・損益には含みません。口座ごとにこの端末に最新100件を保存します。',
    'Paused SOL, BTC and ETH order clicks and self-reported decisions on this exchange. Excluded from fills and P&L. This device keeps the latest 100 per account.'
  )), status, body);
  container.append(details);
  container.hidden = false;
  const labels = names();
  let selected = null, groups = [], displayed = 10, sequence = 0, disposed = false;
  const readError = tr('この端末の行動記録を読み込めません。', 'Cannot load pause records on this device.');
  function draw() {
    const editId = body.contains(document.activeElement) && document.activeElement.dataset.pauseId;
    const scrollLeft = editId && body.querySelector('.review-scroll')?.scrollLeft;
    body.replaceChildren();
    const count = groups.reduce((n, group) => n + group.records.length, 0);
    summary.textContent = title + ' · ' + count;
    if (!count) {
      body.append(el('p', tr(
        '記録はありません。取引所で休止ルールを有効にして「このタブで休止を記録する」を選ぶと開始します。',
        'No pauses recorded. Enable safeguards on the exchange, then choose “Record pauses in this tab”.'
      )));
      return;
    }
    if (selected === null && groups.length === 1) selected = groups[0].account;
    if (!groups.some(g => g.account === selected)) selected = '';
    const controls = el('div', null, 'review-tools');
    controls.append(choice(tr('行動記録の口座', 'Pause journal account'),
      [['', tr('口座を選択', 'Select an account')], ...groups.map(g => [g.account, g.account])], selected, account => {
        selected = account;
        displayed = 10;
        status.textContent = '';
        draw();
        body.querySelector('.review-tools select')?.focus({ preventScroll:true });
      }));
    body.append(controls);
    const group = groups.find(g => g.account === selected);
    if (!group) return;
    const { account, records } = group;
    const change = async payload => {
      try {
        const scope = { venue, account }, generation = await readAccountFence(scope);
        await accountWrite(scope, generation, () => writeIntervention(venue, { account, ...payload }));
        if (disposed) return;
        if (selected === account || !selected) status.textContent = payload.operation === 'delete'
          ? tr('選択した口座の行動記録を削除しました。', 'Pause journal deleted for the selected account.')
          : tr('回答を保存しました。', 'Answer saved.');
      } catch {
        if (!disposed && (selected === account || !selected)) status.textContent =
          tr('記録が変更されたか、保存できませんでした。最新の表示を確認してください。',
            'Records changed or could not be saved. Check the latest entries.');
      }
      if (!disposed) void refresh();
    };
    const remove = button(tr('この口座の行動記録を削除', 'Delete this account’s pause journal'), () => {
      remove.hidden = true;
      confirmation.hidden = false;
      cancel.focus();
    });
    const confirmation = el('div', null, 'review-tools');
    const cancel = button(tr('取り消す', 'Cancel'), () => {
      confirmation.hidden = true;
      remove.hidden = false;
      remove.focus();
    });
    confirmation.hidden = true;
    const confirm = button(tr('行動記録を削除する', 'Delete pause records'), () => {
      confirm.disabled = true;
      void change({ operation:'delete', confirmed:true, expectedRevision:group.revision });
    });
    confirmation.append(el('p', tr(
      account + ' の行動記録' + records.length + '件を削除し、各タブでこの口座の記録を停止します。休止ルール・計画・約定は残ります。',
      'Delete all ' + records.length + ' records for ' + account + ' and stop recording that account in all tabs? Safeguards, plans and fills are kept.'
    )), cancel, confirm);
    controls.append(remove);
    const counts = journalOutcomes.map(key => labels[key] + ' ' + records.filter(r => r.outcome === key).length);
    body.append(confirmation, el('p', counts.join(' · ')));
    const rows = records.slice(0, displayed).map(row => {
      const select = el('select');
      select.dataset.pauseId = row.id;
      select.setAttribute('aria-label', tr('休止後の判断 ', 'Decision after pause ') + utc(row.at) + ' UTC');
      for (const key of journalOutcomes) select.add(new Option(labels[key], key));
      select.value = row.outcome;
      select.addEventListener('change', () => {
        // Disabling a focused select sends focus to the document. Keep it
        // on this cell until draw() restores the matching row, unless the
        // user moves to another control while the write is pending.
        if (document.activeElement === select) {
          const cell = select.parentElement;
          cell.tabIndex = -1;
          cell.dataset.pauseId = row.id;
          cell.focus({ preventScroll:true });
        }
        select.disabled = true;
        void change({ operation:'answer', id:row.id, outcome:select.value, expectedRevision:row.revision });
      });
      const rules = el('div');
      if (row.dailyUntil) rules.append(el('div', (row.dailyBasis === 'posted-cashflows'
        ? tr('受払の計上日による上限 ', 'Daily posted-cashflow limit ') : row.dailyBasis === 'closed-positions'
        ? tr('当日決済分の上限 ', 'Daily closed-position limit ') : tr('日次上限 ', 'Daily limit ')) + utc(row.dailyUntil)));
      if (row.cooldownUntil) rules.append(el('div', tr('損失後の待機 ', 'Cooldown ') + utc(row.cooldownUntil)));
      return [utc(row.at), (row.side === 'long' ? tr('ロング', 'Long') : tr('ショート', 'Short')) + ' ' +
        (venue === 'jupiter' ? '≈' : '') + row.quantity + ' ' + (row.symbol ?? 'SOL'), select, rules,
        row.ruleVersion ? 'v' + row.ruleVersion : tr('タブ限定', 'This tab only')];
    });
    const grid = table([tr('休止時刻（UTC）', 'Paused at (UTC)'), tr('注文欄の表示', 'Displayed size'),
      tr('判断（自己申告）', 'Decision (self-reported)'), tr('発動条件と終了時刻（UTC）', 'Trigger and end (UTC)'),
      tr('設定', 'Settings')], rows);
    body.append(grid);
    if (editId) {
      grid.scrollLeft = scrollLeft;
      [...grid.querySelectorAll('select')].find(s => s.dataset.pauseId === editId)?.focus({ preventScroll:true });
    }
    if (records.length > displayed) {
      body.append(button(tr('さらに表示', 'Show more'), () => {
        displayed += 10;
        draw();
      }));
    }
  }
  async function refresh() {
    const seq = ++sequence;
    try {
      const result = await listInterventions(venue);
      if (disposed || seq !== sequence) return;
      groups = result;
      if (status.textContent === readError) status.textContent = '';
      draw();
    } catch {
      if (disposed || seq !== sequence) return;
      groups = [];
      summary.textContent = title;
      body.replaceChildren(button(tr('再読み込み', 'Reload'), refresh));
      status.textContent = readError;
    }
  }
  const prefix = interventionPrefix(venue);
  const changed = (changes, area) => {
    if (area === 'local' && Object.keys(changes).some(k => k.startsWith(prefix))) void refresh();
  };
  chrome.storage.onChanged.addListener(changed);
  views.set(container, { venue, dispose() {
    disposed = true;
    chrome.storage.onChanged.removeListener(changed);
  } });
  void refresh();
}
