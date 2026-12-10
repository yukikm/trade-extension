import { tr } from './i18n.js';
import { el, button, table } from './review-elements.js';
import { journalRevisions } from './journal-versions.js';
import { cashDays } from './cash-postings.js';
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
        // Source lanes remain separate when a file and the exchange report
        // the same fill. Within the selected lane the account spans markets.
        const lane = source.native ? 'native' : source.importSource === 'file' ? 'file' : 'ledger';
        const receipts = derived.scopes.filter(s => s.key.at(-1) === lane).flatMap(s => s.postings);
        const totals = cashDays(receipts);
        if (totals.length) days.append(el('p', tr('口座全市場の確定収支', 'Realized cash across account markets')),
          table([tr('計上日 UTC', 'Posting day UTC'), tr('確定収支 USD', 'Realized net USD'), tr('計上順', 'Posting order')],
          totals.map(r => [r.day, r.complete ? r.amount : tr('未確定', 'Unresolved'),
            r.orderUnknown ? tr('同時刻の順序不明', 'Unknown order at a shared timestamp') : '—'])));
        const filtered = receipts.filter(r => !sourceId || r.sourceId === sourceId)
          .sort((a,b) => (b.postedAt ?? -1) - (a.postedAt ?? -1));
        more.hidden = rows.length <= limit && filtered.length <= limit;
        if (filtered.length) {
          const kinds = { realized: tr('確定価格損益', 'Realized price P&L'), tradeFee: tr('取引手数料', 'Trading fee'),
            rebate: tr('還元', 'Rebate'), liquidation: tr('清算料', 'Liquidation fee'), borrow: tr('借入料', 'Borrowing'),
            funding: tr('資金調達', 'Funding') };
          const modes = { reported: tr('報告値', 'Reported'), fixed: tr('固定換算の仮定', 'Fixed-rate assumption'),
            observed: tr('観測値', 'Observed'), missing: tr('換算不明', 'Conversion unavailable') };
          days.append(table([tr('元明細／項目', 'Source record / field'), tr('市場・計上 UTC', 'Market / posted UTC'),
            tr('費目・原通貨額（受取が正）', 'Component / original receipt'), 'USD', tr('換算根拠', 'Conversion evidence'),
            tr('対応建玉', 'Position')],
          filtered.slice(0, limit).map(r => [
            r.sourceId + ' / ' + r.field + (r.part != null ? ' / ' + r.part : '') +
              (r.sourceAmount != null ? ' · ' + tr('元値 ', 'source value ') + r.sourceAmount : ''),
            r.symbol + ' · ' + (r.postedAt == null ? tr('計上時刻未確認 ', 'Posting time unknown ') +
              [r.intervalStart, r.intervalEnd].map(utc).join(' – ') : utc(r.postedAt)),
            (kinds[r.kind] ?? r.kind) + ' · ' + (r.originalAmount ?? '—') + ' ' + r.currency +
              (r.decimals != null ? ' · ' + r.decimals + tr('桁', ' decimals') : ''),
            (r.usdAmount ?? '—') + (r.reason ? ' · ' + r.reason : ''),
            [modes[r.conversion.kind], r.conversion.rate, r.conversion.market, r.conversion.source,
              r.conversion.time == null ? null : utc(r.conversion.time)].filter(v => v != null).join(' · '),
            (r.positionId ?? tr('口座共通', 'Account only')) + (r.allocationReason === 'precision'
              ? tr(' · 建玉へのUSD配分に小数18桁を超える精度が必要', ' · Per-position USD allocations require more than 18 decimals')
              : r.allocationSource ? ' · ' + r.allocationSource : ''),
          ])));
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
