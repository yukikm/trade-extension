import { tr } from './i18n.js';
import { pauseComparison } from './review-explanations.js';
import { mountExplanation } from './explanation-ui.js';
import { decimal } from './decimal.js';
import { replayGuards, safeguardNet } from './guard-replay.js';
import { gmtradeScopeNote } from './gmtrade-settlement.js';
import { button, el, pnl, table } from './review-elements.js';
import { reviewUsd } from './review-money.js';
import { accountKey } from './similar-trades.js';

const labels = {
  daily: tr('日次上限', 'Daily limit'),
  cooldown: tr('損失後の待機', 'Cooldown'),
  either: tr('どちらか一方以上', 'Either rule'),
};
const states = {
  hit: tr('見送り', 'Skipped'), held: tr('判定保留', 'Unclassified'),
  add: tr('増玉のみ', 'Add only'), clear: tr('該当なし', 'No pause'),
};
const reasons = {
  costs: tr('費用と決済集計の不一致', 'Settlement cost mismatch'),
  clear: tr('該当なし', 'No pause'), missing: tr('明細不足', 'Missing data'),
  tie: tr('同時刻で順序不明', 'Tied timestamps'), funding: tr('資金調達の計上時刻不明', 'Funding time unknown'),
};
const utc = ({ time, subMs = '' }) => (new Date(time).toISOString().slice(0, -1).replace('T', ' ') + subMs)
  .replace(/\.000$/, '').replace(/:00$/, '');
const localZone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
const pageSize = 10;

function settingsScope(position) {
  if (!position || !/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(position.account)) return null;
  const { account, subaccount, venue } = position;
  if (venue === 'phoenix') {
    const parts = position.native && /^PDA (\d+) \/ (\d+)$/.exec(subaccount);
    return parts ? { account, pdaIndex: Number(parts[1]), subaccount: Number(parts[2]) } : null;
  }
  return subaccount == null ? { account, pdaIndex: 0, subaccount: 0 } : null;
}

function evidence(check, rule) {
  const box = el('div', null, 'streak-evidence');
  for (const key of rule === 'either' ? ['daily', 'cooldown'] : [rule]) {
    const state = check?.[key] ?? { status: 'missing' };
    const line = el('span', labels[key] + ' · ');
    if (state.status === 'hit') line.append(utc(state) + ' ', state.amount == null
      ? tr('上限到達（同時刻内の到達額は未確定）','Limit reached (crossing amount within timestamp unknown)') : pnl(state.amount));
    else line.append(reasons[state.status]);
    box.append(line);
  }
  return box;
}

export function createGuardReplay({ onInspect, demo }) {
  const panel = el('details', null, 'review-help guard-replay');
  const controls = el('div', null, 'review-tools');
  function field(name, caption, mode) {
    const outer = el('label', caption), input = el('input');
    input.name = name;
    input.inputMode = mode;
    input.autocomplete = 'off';
    input.size = mode === 'text' ? 20 : 12;
    input.maxLength = mode === 'text' ? 100 : 51;
    outer.append(input);
    controls.append(outer);
    return input;
  }
  const basisLabel = el('label',tr('日次上限の集計方法','Daily limit calculation')), basis = el('select');
  basis.name = 'dailyBasis';
  basisLabel.append(basis);
  controls.append(basisLabel);
  const daily = field('dailyLimit', tr('日次損失上限（USD）', 'Daily loss limit (USD)'), 'decimal');
  const loss = field('lossThreshold', tr('待機を始める決済損失（USD）', 'Loss on close (USD)'), 'decimal');
  const minutes = field('minutes', tr('待機（分）', 'Cooldown (min)'), 'numeric');
  const zone = field('timeZone', tr('日付の基準', 'Time zone'), 'text');
  const note = el('p', null, 'review-status'), coverage = el('p'), output = el('div'), basisNote = el('p');
  note.setAttribute('role', 'status');
  coverage.setAttribute('role', 'status');
  let positions = [], sample = [], accountPayments = [], linkedPlans, scope, generation = 0, report, selected, page = 0;
  function setForm(c) {
    const settled = ['phoenix','gmtrade'].includes(sample[0]?.venue);
    const priorBasis = settled ? 'closed-positions' : '';
    basis.replaceChildren(
      new Option(settled ? tr('建玉の最終決済日','Position closing day') : tr('従来の取引所別集計','Exchange-specific calculation'),priorBasis),
      new Option(tr('受払の計上日','Cashflow posting day'),'posted-cashflows')
    );
    basis.value = c.dailyBasis ?? priorBasis;
    daily.value = c.dailyLimit;
    loss.value = c.lossThreshold;
    minutes.value = c.cooldownMs ? c.cooldownMs / 60_000 : 30;
    zone.value = c.timeZone;
  }
  const load = button(tr('この口座の保存条件を試す', 'Test this account’s saved settings'), async () => {
    const token = ++generation, position = sample[0], target = settingsScope(position);
    if (demo || !target) return;
    note.textContent = tr('保存条件を読み込み中…', 'Loading saved settings…');
    try {
      const { createGuardSettings } = await import('./guard-settings.js');
      const record = await createGuardSettings().read(position.venue, target);
      if (generation !== token || !panel.isConnected) return;
      if (!record) {
        note.textContent = tr('この口座には保存条件がありません。', 'No settings saved for this account.');
        return;
      }
      const legacy = ['phoenix','gmtrade'].includes(position.venue) &&
        record.config.dailyLimit && !['closed-positions','posted-cashflows'].includes(record.config.dailyBasis);
      setForm(legacy ? {...record.config, dailyLimit:'',dailyBasis:undefined} : record.config);
      note.textContent = tr('保存時の条件 v' + record.version + ' を試算欄にコピーしました。', `Copied saved settings v${record.version} into the simulation.`);
      if (legacy) note.textContent += tr(' 旧版の日次上限は除外しました。', ' Legacy daily limit excluded.');
      render();
    } catch (error) {
      if (generation === token) note.textContent = error.message;
    }
  });
  controls.append(load);
  const breakdown = el('section', null, 'guard-positions exit-breakdown'), list = el('div'), pager = el('div', null, 'review-tools');
  const prev = button(tr('前の10件', 'Previous 10'), () => { page--; drawPositions(); });
  const next = button(tr('次の10件', 'Next 10'), () => { page++; drawPositions(); });
  const range = el('span');
  range.setAttribute('role', 'status');
  pager.append(prev, range, next);
  breakdown.append(list, pager);
  panel.append(
    el('summary', tr('休止ルールを過去の取引で試す', 'Test safeguards on past trades')),
    el('p', tr('初期値は試算例です。使わない損失額は空欄にします。注文や保存した休止条件は変わりません。',
      'The starting values are examples. Clear either loss amount to disable that rule. Orders and saved settings stay unchanged.')),
    controls, note, basisNote, coverage, output, breakdown,
    el('small', tr('現在の取込版による試算です。同一口座・サブ口座の全銘柄で、BULKの注文IDと照合済みなら注文ボタンの操作直前、それ以外は初回約定直前を判定します。取込外の明細がなく、各明細は発生時に判明したと仮定します。確定時に保存した台帳は「注文確定時の台帳で休止ルールを再検証」で確認できます。',
      'Estimates from the current import. Uses all markets on this account and subaccount just before the verified BULK order click or, otherwise, the first fill. Assumes no missing trades and immediate reporting. Recorded decisions are available under “Replay safeguards on the confirmation-time ledger”.')),
    el('p', tr('日次上限に達すると翌日まで継続します。待機は該当する決済のたびに延長します。見送る建玉の純損益だけを除き、後続の判定と実績は固定します。',
      'The daily pause stays active until the next day. Each qualifying close restarts the cooldown. Only skipped positions’ net P&L is removed. Later classifications and outcomes stay fixed.'))
  );

  function drawPositions() {
    list.replaceChildren();
    breakdown.hidden = !selected;
    if (!selected) return;
    const { rule, state, filter } = selected;
    const entries = report.scenarios[rule].groups[state];
    const rows = filter ? entries.filter(({ position }) =>
      filter === 'open_profits' ? decimal(safeguardNet(position)) > 0n : decimal(safeguardNet(position)) < 0n) : entries;
    const caption = filter === 'open_profits' ? tr('見送る利益', 'Gains forgone')
      : filter === 'open_losses' ? tr('回避する損失', 'Losses avoided') : states[state];
    const start = page * pageSize, visible = rows.slice(start, start + pageSize);
    pager.hidden = rows.length <= pageSize;
    prev.disabled = page === 0;
    next.disabled = start + pageSize >= rows.length;
    range.textContent = `${start + 1}–${start + visible.length} / ${rows.length}`;
    list.append(
      el('h4', labels[rule] + ' · ' + caption + ' · ' + rows.length),
      el('small', tr('開始日時を選ぶと約定明細が開きます。根拠は日次上限に達した時の累計額、または待機を始めた決済の純損益です。',
        'Select an entry time to view fills. Evidence shows the daily total at the limit or the net P&L of the close that started the cooldown.')),
      table(
        [tr('開始 UTC', 'Opened (UTC)'), tr('銘柄・方向', 'Market and side'), tr('純損益', 'Net P&L'),
          tr('判定 UTC', 'Checked (UTC)'), tr('根拠 UTC', 'Evidence (UTC)')],
        visible.map(({ position: p, check }) => {
          const inspect = button(utc(p.events[0]), () => onInspect(p));
          const market = p.symbol + (p.side === 'long' ? tr(' ロング', ' Long') : tr(' ショート', ' Short'));
          inspect.setAttribute('aria-label', tr(inspect.textContent + ' UTC 開始の' + market + 'の約定明細',
            `View fills for ${market} opened at ${inspect.textContent} UTC`));
          return [inspect, market, pnl(safeguardNet(p)), check ? utc(check.event) + (check.clicked ? tr(' 操作', ' Click') : tr(' 約定', ' Fill')) : '—', evidence(check, rule)];
        })
      )
    );
  }

  function render() {
    minutes.disabled = !loss.value.trim();
    basis.disabled = zone.disabled = !daily.value.trim();
    output.replaceChildren();
    coverage.textContent = '';
    selected = report = null;
    drawPositions();
    if (!panel.open || !sample.length) return;
    const onClose = basis.value === 'closed-positions';
    const posted = basis.value === 'posted-cashflows';
    basisNote.textContent = onClose ? tr(
      '当日決済分の上限を試算します。建玉全体の損益を最終決済日に合算します。対象は取込済みの履歴で、注文画面の照会件数制限は適用しません。',
      'Tests the daily closed-position limit. Counts the whole position on the day of its final close. Uses imported history without live query limits.'
    ) : posted ? tr('計上日基準では全銘柄の受払を指定した日付の基準で集計します。日時、金額、順序を照合できない区間は判定を保留します。',
      'Uses account-wide receipts on their local posting day. Unverified times, amounts or ordering can leave a decision unclassified.')
      : tr('取引所別の従来の条件を使用します。', 'Uses the exchange-specific calculation.');
    if (onClose && sample[0].venue === 'gmtrade') basisNote.append(' ', gmtradeScopeNote());
    try {
      const duration = minutes.value.trim();
      report = replayGuards({
        positions, sample, linkedPlans, accountPayments, dailyLimit: daily.value.trim(), lossThreshold: loss.value.trim(),
        dailyBasis:basis.value || undefined,
        cooldownMs: /^\d+$/.test(duration) ? Number(duration) * 60_000 : NaN, timeZone: zone.value.trim(),
      });
    } catch (error) {
      coverage.textContent = error.message;
      return;
    }
    coverage.append(
      demo ? tr('合成データ · ', 'Simulated data · ') : '',
      tr('対象 ' + report.count + '件 · 実績 ', `${report.count} positions · Actual `), pnl(report.total),
      !demo ? tr(' · 注文操作で判定 ' + report.clicks + '件 / 初回約定で推定 ' + (report.count - report.clicks) + '件', ` · Order clicks: ${report.clicks} · First-fill estimates: ${report.count - report.clicks}`) : '',
      report.scenarios.either ? tr(' · 両条件に該当 ' + report.overlap + '件（重複を除外）', ` · Both rules: ${report.overlap} (counted once)`) : '',
      report.excluded ? tr(' · 集計外 ' + report.excluded + '件', ` · Excluded: ${report.excluded}`) : ''
    );
    const buttons = [];
    function showPositions(b, value) {
      selected = value;
      page = 0;
      for (const btn of buttons) btn.setAttribute('aria-expanded', String(!!selected && btn === b));
      drawPositions();
      if (selected) {
        const h = list.querySelector('h4');
        h.tabIndex = -1;
        h.focus({ preventScroll: true });
        if (h.getBoundingClientRect().top > innerHeight - 180 || h.getBoundingClientRect().top < 0)
          h.scrollIntoView({ block: 'start' });
      }
    }
    function count(rule, state) {
      const size = report.scenarios[rule].groups[state].length;
      if (!size) return 0;
      const b = button(size, () => showPositions(b,
        selected?.rule === rule && selected.state === state && !selected.filter ? null : { rule, state }));
      if (state === 'hit') b.dataset.hitRule = rule;
      b.setAttribute('aria-label', labels[rule] + ' · ' + states[state] + ' · ' + size);
      b.setAttribute('aria-expanded', 'false');
      buttons.push(b);
      return b;
    }
    const stats = table(
      [tr('条件', 'Rule'), states.hit, tr('回避する損失', 'Losses avoided'), tr('見送る利益', 'Gains forgone'),
        tr('見送り後の純損益', 'Net after skipping'), tr('実績との差', 'Vs. actual'), states.add, states.held, states.clear],
      Object.entries(report.scenarios).map(([rule, r]) => [
        labels[rule], count(rule, 'hit'), reviewUsd(r.avoided, false), reviewUsd(r.forgone, false),
        pnl(r.remaining), pnl(r.difference), count(rule, 'add'), count(rule, 'held'), count(rule, 'clear'),
      ])
    );
    stats.querySelector('table').dataset.guardStats = '';
    output.append(stats, el('small', tr('件数を選ぶと判定の根拠が開きます。増玉だけが該当する場合は損益を分けられないため、判定保留分とともに実績を残します。',
      'Select a count to see the evidence. Adds cannot be valued separately. Add-only and unclassified positions keep their actual P&L.')));
    const spec = pauseComparison(report, onClose);
    const hit = buttons.find(b => b.dataset.hitRule === spec.rule);
    mountExplanation(output, {
      ...spec, replay: demo,
      source: demo ? tr('休止の仮想試算', 'Pause simulation') : tr('取込実績を使った仮想試算', 'Simulation with imported results'),
      open(filter) {
        if (hit) showPositions(hit, { rule: spec.rule, state: 'hit', filter });
        else {
          stats.tabIndex = -1;
          stats.focus();
        }
      },
    });
  }

  panel.addEventListener('toggle', render);
  controls.addEventListener('input', () => { generation++; note.textContent = ''; render(); });
  return {
    panel,
    update(history, rows, links, payments = []) {
      // Opening fill details redraws the journal with the same ledger.
      // Leave the selected evidence group and its page intact in that case.
      if (rows.length && payments.length === accountPayments.length && payments.every((e,i) => e === accountPayments[i]) && linkedPlans === links && rows.length === sample.length && history.length === positions.length &&
          rows.every((p, i) => p === sample[i]) && history.every((p, i) => p === positions[i])) return;
      linkedPlans = links;
      positions = history;
      accountPayments = payments;
      sample = rows;
      // A filter with no matches detaches the panel. Invalidate pending
      // reads, but keep this draft until a different account is displayed.
      if (!rows.length) {
        generation++;
        note.textContent = '';
      } else if (scope !== accountKey(rows[0])) {
        generation++;
        scope = accountKey(rows[0]);
        note.textContent = '';
        load.hidden = demo || !globalThis.chrome?.storage?.local || !settingsScope(rows[0]);
        setForm(demo ? { dailyLimit: '2', lossThreshold: '3', cooldownMs: 54_000_000, timeZone: 'UTC' }
          : { dailyLimit: '100', lossThreshold: '50', cooldownMs: 1_800_000, timeZone: localZone });
      }
      render();
    },
  };
}
