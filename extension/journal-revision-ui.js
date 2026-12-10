import { tr } from './i18n.js';
import { el, button, table } from './review-elements.js';
import { journalRevisions } from './journal-versions.js';
import { readDerivedRows } from './derived-history.js';

const names = {
  baseline: ['旧版から移行', 'Migrated'], add: ['追加', 'Added'], correct: ['訂正', 'Corrected'],
  order_cancel: ['取引所の注文取消', 'Exchange order cancellation'], reorder: ['表示順の変更', 'Order changed'],
  removed: ['照会結果から除外', 'Removed from lookup'], cancel: ['取下げ', 'Withdrawn'], reinstate: ['再登録', 'Reinstated'],
};
const utc = time => time == null ? '—' : new Date(time).toISOString();
export function revisionPanel(source, group, file) {
  const panel = el('details', null, 'review-help');
  const id = el('input'), filter = el('label', tr('元明細ID ', 'Source ID '));
  filter.append(id);
  const results = el('div'), days = el('div');
  let limit = 25, generation = 0;
  const more = button(tr('さらに過去の版を表示', 'Show older revisions'), () => { limit += 25; show(); });
  more.hidden = true;
  const show = async () => {
    const request = ++generation;
    if (!panel.open) return;
    const options = { ...source, group, revision: file.revision };
    const sourceId = id.value.trim();
    try {
      const [rows, derived] = await Promise.all([
        journalRevisions({ ...options, limit: limit + 1, sourceId, atVersion: file.ledgerVersion }),
        readDerivedRows({ venue: source.venue, account: source.account, subaccount: source.subaccount, revision: file.revision }),
      ]);
      if (request !== generation || !panel.isConnected) return;
      more.hidden = rows.length <= limit;
      results.replaceChildren();
      days.replaceChildren();
      const point = source.importSource !== 'file' && file.syncPoints?.find(p => p.venue === source.venue && p.account === source.account);
      if (point?.reconciliation) {
        const { corrected, late, previousCheckedAt } = point.reconciliation;
        const mode = point.mode === 'update' ? tr('差分照合', 'Incremental check') : tr('全件照合', 'Full check');
        days.append(el('p', mode + ' · ' + tr('前回照合 ', 'Previous check ') + utc(previousCheckedAt) +
          tr(` · 訂正 ${corrected}件 · 過去の照合範囲での遅着 ${late}件`, ` · Corrected ${corrected} · Late within previously checked range ${late}`)));
      }
      if (derived) {
        for (const scope of derived.scopes) {
          // File, RPC and exchange projections can describe the same trade.
          const label = scope.key.at(-1);
          const selectedSource = source.native ? 'native' : source.importSource === 'file' ? 'file' : 'ledger';
          if (!scope.days.length || label !== selectedSource) continue;
          days.append(el('p', scope.key[3] + ' · ' + label),
            table([tr('計上日 UTC', 'Posting day UTC'), tr('確定収支 USD', 'Realized net USD')],
              scope.days.map(day => [day.day, day.complete ? day.amount : '—'])));
        }
      }
      for (const row of rows.slice(0, limit)) {
        const entry = el('details');
        const label = Array.isArray(row.sourceId) ? row.sourceId.join(' / ') : row.sourceId;
        entry.append(el('summary', 'v' + row.version + ' · ' + tr(...names[row.action]) + ' · ' + label),
          el('p', row.market + ' · ' + row.source + ' · ' + tr('発生 ', 'Occurred ') + utc(row.occurredAt) +
            tr(' · 観測 ', ' · Observed ') + utc(row.observedAt) +
            (row.previousVersion == null ? '' : tr(' · 旧版 v', ' · Previous v') + row.previousVersion)));
        if (row.lookup) entry.append(el('p', tr('照合方法 ', 'Reconciliation ') + row.lookup));
        if (row.value) entry.append(el('pre', JSON.stringify(row.value, null, 2)));
        results.append(entry);
      }
      if (!rows.length) results.append(el('p', tr('該当する版はありません。', 'No matching revisions.')));
    } catch (error) {
      if (request === generation) results.textContent = error.message;
    }
  };
  panel.append(el('summary', tr('履歴の版と日次収支', 'History revisions and daily P&L')), filter,
    button(tr('明細を検索', 'Find records'), () => { limit = 25; show(); }), results, more, days);
  panel.addEventListener('toggle', show);
  return panel;
}
