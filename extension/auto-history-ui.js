// Isolated world. Screen rows never leave the extension and never become
// evidence for a saved trade, order, safeguard or P&L calculation.
(() => {
  const preference = 'perp-atlas/auto-history';
  const { tr } = globalThis.PerpAtlasI18n;
  function mount({ venue, body, send, active, openReview, openTrade, signal, settings, availability, onActivity,
    el, note, button, figure, sideText, number, money, amount, utc }) {
    const selectedMarket = () => globalThis.PerpAtlasHistoryMarket.current(venue);
    let symbol = selectedMarket();
    const line = button('', openReview);
    line.id = 'auto-history-line';
    line.hidden = true;
    body.append(line);
    const section = el('section', 'block');
    section.id = 'auto-history';
    const toggle = button('', async () => {
      toggle.disabled = true;
      try {
        await chrome.storage.local.set({ [preference]: state.status === 'off' });
      } catch {
        toggle.textContent = tr('設定を保存できません', 'Setting unavailable');
      } finally { toggle.disabled = false; }
    });
    toggle.id = 'auto-history-toggle';
    const heading = el('h3', '', tr('最近の取引', 'Recent activity'));
    const info = note('');
    info.setAttribute('role', 'status');
    const list = el('div', 'block activity-list');
    const privacy = note(venue === 'gmtrade'
      ? tr('許可済みのインデクサーに公開アドレスを照会します。履歴は保存しません。', 'Uses your public address with the permitted indexer. History is not saved.')
      : tr('取引所に公開アドレスを照会。履歴は保存しません。', 'Checks your connected public address with this exchange. History is not saved.'));
    const trends = globalThis.PerpAtlasTrendUI.create({valid:() => live() && symbol === selectedMarket(), settings});
    section.append(el('div', 'topline', heading, toggle), trends.node, list, info, privacy);

    const labels = {
      open: tr('新規', 'Open'), close: tr('決済', 'Close'), increase: tr('増加', 'Increase'),
      decrease: tr('縮小', 'Decrease'), funding: tr('資金調達', 'Funding'), history: tr('約定', 'Fill'),
    };
    const notices = {
      waiting: tr('取引所で「取引履歴」を開くと、日時のある約定をまとめて分析できます。',
        'Open trade history on the exchange to review dated fills together.'),
      loading: tr('取引履歴を確認中…', 'Checking activity…'),
      unmapped: tr('画面の約定履歴を確認できると、自動で表示します。','Fills appear automatically when visible on the exchange.'),
      permission: tr('画面に表示された履歴のみ読み取ります。GMTradeの照会権限は未許可です。',
        'Screen only. GMTrade indexer access has not been granted.'),
      error: tr('取引所の履歴を確認できません。自動で再試行します。', 'History unavailable. Retrying automatically.'),
      erased: tr('削除した口座の自動取得を停止しています。', 'Automatic lookup is paused for this deleted account.'),
      off: tr('履歴の自動表示はオフです。', 'Automatic activity is off.'),
    };
    let state = { status: 'loading' }, token, timer, pending, revision = 0, visible = true;
    let imported;
    const live = () => !signal.aborted && active() && !!chrome.runtime?.id;
    const describe = row => [row.market ?? row.symbol, sideText(row.side),
      row.kind === 'history' ? globalThis.PerpAtlasFundamentals.tradeActionLabel(row.action ?? (row.exit ? 'close' : null))
        : labels[row.kind]].filter(Boolean).join(' · ');
    const size = row => row.quantity > 0 ? number(row.quantity) + ' ' + row.symbol :
      row.notional > 0 ? amount(row.notional) : '';
    const timestamp = row => {
      const time = row.time ?? row.bulkClock?.times[0];
      return time == null ? '' : new Date(time).toISOString().slice(5,19).replace('T',' ') +
        (row.time == null ? ' BULK' : ' UTC');
    };
    const prices = row => [row.entry, row.exit ?? row.price].filter(n => n > 0).map(n => '$' + number(n)).join(' → ');
    const reviewable = row => row.bulkClock || globalThis.PerpAtlasFundamentals.tradeContext(venue, row.symbol, row);
    function activity(row) {
      const time = timestamp(row);
      const selectable = openTrade && reviewable(row);
      const item = selectable ? button('', () => {
        if (!live() || symbol !== selectedMarket() || !state.rows?.includes(row)) return;
        openTrade({ ...row, kind:'history', activity:row.kind,
          pnlKind:state.status === 'screen' ? row.pnlKind : 'gross' }, item);
      }) : el('div');
      item.className = 'activity';
      item.append(el('div', 'topline', figure(describe(row)), figure(time || tr('日時不明', 'Time unknown'))));
      const detail = [size(row), prices(row)].filter(Boolean).join('  ·  ');
      if (detail) item.append(figure(detail));
      const costs = el('div', 'topline');
      if (Number.isFinite(row.pnl))
        costs.append(figure((state.status === 'screen' ? tr('表示損益 ', 'Shown P&L ') : tr('費用前 ', 'Gross ')) + money(row.pnl), row.pnl));
      if (Number.isFinite(row.fee)) {
        const label = row.kind === 'funding' ? (row.fee < 0 ? tr('受取 ', 'Received ') : tr('支払 ', 'Paid ')) : tr('手数料 ', 'Fee ');
        const fee = figure(label + amount(row.kind === 'funding' ? Math.abs(row.fee) : row.fee));
        if (row.kind !== 'funding') fee.classList.add('fee');
        costs.append(fee);
      }
      if (costs.childElementCount) item.append(costs);
      if (selectable) item.append(el('span','review-hint',tr('AI講評を見る ›','View AI review ›')));
      else if (row.kind !== 'funding') item.append(note(tr('日時を確認できる履歴を取り込むと講評を読めます。',
        'Import a dated fill to review this trade.')));
      return item;
    }

    function unavailable({status, rows}) {
      // The native GMTrade Trades table has no timestamp column. A verified
      // owner feed or a dated screen row can make the same market usable.
      if (status === 'screen' && !rows.some(reviewable))
        return tr('取引日時を確認できないため、取引履歴は利用できません。',
          'Trade review is unavailable because the fill times could not be verified.');
      if (venue === 'gmtrade' && ['waiting','permission','unmapped'].includes(status))
        return status === 'permission'
          ? tr('取引履歴の自動取得にはGMTradeの照会権限が必要です。', 'Automatic review needs GMTrade indexer access.')
          : tr('GMTradeの約定日時を取得すると、取引履歴が有効になります。',
            'Review will unlock when GMTrade provides dated fills.');
      return '';
    }
    // Reminders keep their own per-market limit and source. Other markets
    // filling the review list must not hide a recent run of losses.
    let activityTimer, reminder;
    function checkActivity() {
      if (!onActivity) return;
      clearTimeout(activityTimer);
      const source = reminder?.source;
      const now = Date.now();
      const activity = source && live() && visible && !document.hidden && symbol === selectedMarket()
        && globalThis.PerpAtlasTradeTrends.recentActivity(reminder.rows, {symbol, source, now});
      if (!activity) return onActivity(null);
      onActivity({...activity, source, symbol, token});
      activityTimer = setTimeout(checkActivity, activity.expires - now);
    }
    function render() {
      checkActivity();
      const { status, rows = [], checkedAt, suffix, count, partial } = state;
      const screen = status === 'screen';
      section.dataset.status = line.dataset.status = status;
      const off = status === 'off';
      toggle.textContent = off ? tr('履歴の自動取得をオン', 'Enable auto view') : tr('履歴の自動取得をオフ', 'Turn off auto view');
      privacy.hidden = off || status === 'erased' || status === 'permission' || status === 'unmapped' || screen || !symbol;
      if (status !== 'loading') {
        const reason = imported ? '' : unavailable(state);
        line.disabled = !!reason;
        availability?.(reason);
      }
      line.hidden = off || status === 'erased' || line.disabled;
      const first = rows[0];
      const label = screen ? tr('画面の履歴', 'On screen') : tr('取引履歴', 'Activity');
      const summary = first ? [describe(first), size(first)].filter(Boolean).join(' · ') :
        status === 'ready' ? tr('取得範囲に履歴なし', 'No records in this range') :
        status === 'loading' ? tr('確認中…', 'Checking…') :
        status === 'error' ? tr('再試行待ち', 'Retrying') :
        status === 'permission' || status === 'unmapped' ? tr('画面から自動表示', 'Screen only') : tr('接続後に自動表示', 'Waiting for account');
      if (first) {
        const pnl = Number.isFinite(first.pnl)
          ? (screen ? tr('表示損益 ', 'Shown P&L ') : tr('費用前 ', 'Gross ')) + money(first.pnl) : '';
        const details = [summary, prices(first)].filter(Boolean).join(' · ');
        const top = el('span', 'activity-title', el('span', '', label), figure(timestamp(first)));
        const latest = el('span', 'activity-latest', figure(details));
        if (pnl) latest.append(figure(pnl, first.pnl));
        line.replaceChildren(el('span', 'activity-preview', top, latest), el('span', '', '›'));
      } else line.replaceChildren(el('span', '', label), figure(summary), el('span', '', '›'));
      if (status === 'ready') {
        const scope = venue === 'phoenix' ? ' · PDA 0 / 0' : venue === 'bulk' ? tr(' · 通常口座', ' · Standard') : '';
        info.replaceChildren(tr('自動取得 ', 'Auto-updated '), figure('…' + suffix), scope, ' · ' + utc(checkedAt),
          partial ? tr(' · 取得できた範囲のみ', ' · Partial coverage') : '',
          !first ? tr(' · 取得範囲に取引がありません。', ' · No trades in this range.') : '');
      } else if (screen) {
        info.textContent = tr('画面に表示された明細のみ。口座未照合・保存なし。',
          'Visible rows only. Account unverified. Not saved.');
      } else info.textContent = notices[status];
      heading.textContent = screen ? tr('画面内の全銘柄', 'All visible markets') : tr('全銘柄', 'All markets');
      if (status === 'loading') trends.node.hidden = true;
      else if (first) trends.update({rows, source:screen ? 'screen' : 'auto', venue, scope:[token, suffix]});
      else trends.dispose();
      if (first) {
        const total = count > rows.length ? rows.length + '/' + count : String(count);
        heading.append(' · ', figure(tr(total + '件', total + (count === 1 ? ' record' : ' records'))));
      }
      const expanded = list.querySelector('details')?.open;
      list.replaceChildren(...rows.slice(0, 3).map(activity));
      if (rows.length > 3) {
        const more = el('details', '', el('summary', '', tr('ほか' + (rows.length - 3) + '件', 'More (' + (rows.length - 3) + ')')),
          ...rows.slice(3).map(activity));
        more.open = !!expanded;
        list.append(more);
      }
    }
    function update(next, nextReminder) {
      reminder = nextReminder;
      if (JSON.stringify(state) === JSON.stringify(next)) return checkActivity();
      state = next;
      render();
    }
    async function check(own) {
      const selected = selectedMarket();
      if (symbol !== selected) {
        symbol = selected;
        token = undefined;
        imported = undefined;
        update({ status:'loading' });
      }
      const current = () => {
        if (!live() || own !== revision) return false;
        if (selectedMarket() === selected) return true;
        reset();
        return false;
      };
      let reply = await send('live-auto-history', { token, historySymbol:symbol });
      if (!current()) return;
      if (reply?.status === 'loading') {
        token = reply.token;
        update({ status: 'loading' });
        reply = await send('live-auto-history', { token, historySymbol:symbol });
        if (!current()) return;
      }
      // Do not read the page if the worker could not check the preference.
      if (!reply?.status) return update({ status: 'error' });
      if (reply.status === 'loading') { token = reply.token; reply = { status: 'loading' }; }
      const {reminderRows, ...preview} = reply;
      reply = preview;
      let nextReminder = reminderRows?.length ? {source:'auto', rows:reminderRows} : null;
      // A first page of closes can be too small for a review even when
      // the exchange displays several fills. Never pool the two sources.
      if (['waiting','permission','unmapped','error'].includes(reply.status) ||
          (reply.status === 'ready' && reply.rows.filter(reviewable).length < 2)) {
        const screen = globalThis.PerpAtlasRows.historyPreview(venue, symbol);
        const {rows} = screen;
        nextReminder ??= {source:'screen', rows:screen.reminderRows};
        if (rows.length && (!reply.rows?.length || rows.filter(reviewable).length >= 2))
          reply = { status: 'screen', rows, count: rows.length };
      } else if (reply.status === 'ready' && !nextReminder && symbol) {
        nextReminder = {source:'screen', rows:globalThis.PerpAtlasRows.visibleHistory(venue, symbol)};
      }
      // A prior import can already provide usable reviews. Ask only for a
      // boolean, once per scope, and never combine the two record sources.
      if (availability && unavailable(reply) && imported === undefined) {
        const local = await send('live-click-history', {allMarkets:true, availabilityOnly:true}).catch(() => null);
        if (!current()) return;
        imported = local?.available === true || local?.multiple === true;
      }
      update(reply, nextReminder);
    }
    function refresh() {
      if (!live()) return;
      if (pending) return pending;
      clearTimeout(timer);
      const own = revision;
      pending = check(own).catch(() => {
        if (live() && own === revision) update({ status: 'error' });
      }).finally(() => {
        if (own !== revision) return;
        pending = null;
        if (live() && visible && !document.hidden && state.status !== 'off')
          timer = setTimeout(refresh, 4000);
      });
      return pending;
    }
    function reset(delay = 0) {
      ++revision;
      pending = null;
      imported = undefined;
      clearTimeout(timer);
      if (!live()) return;
      update({ status: 'loading' });
      if (visible && !document.hidden) timer = setTimeout(refresh, delay);
    }
    const changed = (changes, area) => {
      if (area === 'local' && changes[preference]) {
        reset();
        if (changes[preference].newValue === false) update({ status: 'off' });
      }
    };
    chrome.storage?.onChanged?.addListener(changed);
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) { clearTimeout(timer); checkActivity(); }
      else reset();
    }, { signal });
    signal.addEventListener('abort', () => {
      clearTimeout(timer);
      clearTimeout(activityTimer);
      onActivity?.(null);
      trends.dispose();
      chrome.storage?.onChanged?.removeListener(changed);
    }, { once: true });
    render();
    if (!document.hidden) void refresh();
    return {
      section, refresh, reset,
      get symbol() { return selectedMarket(); },
      setVisible(next) {
        if (visible === next) return;
        visible = next;
        reset();
      },
      async snapshot(expected) {
        await refresh();
        if (live() && symbol === expected && symbol === selectedMarket()) return state;
      },
    };
  }
  globalThis.PerpAtlasAutoHistory = Object.freeze({ mount });
})();
