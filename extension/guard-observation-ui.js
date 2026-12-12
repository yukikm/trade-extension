// Opt-in, bounded and tab-local. This module never initiates a lookup and its
// results have no path back to the order decision or the freshness policy.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const limit = 120;
  const timestamp = t => Number.isSafeInteger(t) && t > 0 && t <= 8.64e15 ? t : null;
  const interval = (start,end) => start != null && end != null && end >= start ? end - start : null;
  const reasons = new Set(['unmeasured_policy','missing_source_clock','clock_changed','future_source',
    'awaiting_new_source','source_regressed','expired','invalidated']);
  const events = new Set(['marker','invalidated','peer_change','history_changed','state_changed',
    'source_regressed','disconnected','offline','online','lookup_failed','scope_mismatch','suspended','resumed']);
  const actions = new Set(['ticket','confirm','replace','close','cancel','dialog_opener']);
  const activations = new Set(['click','enter-click','submit','submit-after-click']);
  const route = {
    bulk:'fullAccount', pacifica:'positions_orders', phoenix:'trader_state',
    jupiter:'jlp_trades', gmtrade:'trade_events',
  };

  // Most identifiers are opaque, even when they look numeric. Compare those
  // for equality only. Never put the original coordinate in the report.
  function movement(venue, kind, last, current) {
    if (current == null) return 'unknown';
    if (last == null) return 'first';
    if (current === last) return 'same';
    const format = venue === 'pacifica' && kind === 'state' ? /^\d{1,20}$/ :
      venue === 'phoenix' ? /^\d{1,20}\/\d{1,20}(?:\/\d{1,20})?$/ : null;
    if (format?.test(last) && format.test(current)) {
      const a = last.split('/'), b = current.split('/');
      if (a.length === b.length) {
        for (let i=0; i<a.length; i++) {
          const change = BigInt(b[i]) - BigInt(a[i]);
          if (change) return change > 0n ? 'advanced' : 'regressed';
        }
        return 'same';
      }
    }
    return 'changed';
  }

  function session(venue, update, wall = Date.now, monotonic = () => performance.now(), includeActions = false) {
    const report = {schema:includeActions ? 'guard-observation-v2' : 'guard-observation-v1', venue, route:route[venue],
      startedAt:wall(), endedAt:null, endReason:null, entries:[]};
    let previous = {}, deadline = null;
    const running = () => report.endReason == null;
    function stop(reason = 'manual') {
      if (!running()) return;
      const at = reason === 'limit' ? report.entries.at(-1)?.at ?? wall() : wall();
      if (reason !== 'limit') tick(at);
      if (!running()) return;
      report.endReason = ['scope_changed','rules_changed','disabled','limit'].includes(reason) ? reason : 'manual';
      report.endedAt = at;
      previous = {};
      deadline = null;
      update(report);
    }
    function append(row) {
      if (!running()) return;
      report.entries.push(row);
      if (report.entries.length >= limit) stop('limit');
      else update(report);
    }
    function tick(now = wall()) {
      if (deadline && now >= deadline.at) {
        append({event:'expired', at:now, deadlineAt:deadline.at, kind:deadline.kind});
        deadline = null;
      }
    }
    function mark(event) {
      if (!running() || !events.has(event)) return;
      const at = wall();
      tick(at);
      if (event !== 'marker') deadline = null;
      append({event, at});
    }
    // Capture fixed categories only. Never put native labels, selectors,
    // wallet identifiers, request bodies, or keyboard input in the report.
    function action(kind, activation) {
      if (!running() || !includeActions || !actions.has(kind) || !activations.has(activation)) return;
      const at = wall();
      tick(at);
      append({event:'action',at,kind,activation});
    }
    function begin() {
      if (!running()) return;
      const tabStartedAt = wall(), start = monotonic();
      return (evidence, failure = 'lookup_failed') => {
        if (!running()) return;
        const at = wall(), elapsedMs = Math.round(monotonic() - start);
        tick(at);
        if (!running()) return;
        const f = evidence?.freshness;
        if (!f) return mark(failure);
        const shared = venue === 'gmtrade' || venue === 'jupiter';
        const workerStartedAt = timestamp(f.startedAt), workerReceivedAt = timestamp(f.receivedAt);
        function source(kind) {
          const value = f[kind];
          const raw = value?.sequence;
          const key = (typeof raw === 'string' && raw.length && raw.length <= 512) || Number.isSafeInteger(raw)
            ? String(raw) : null;
          const order = movement(venue,kind,previous[kind],key);
          previous[kind] = key;
          // Hedge routes derive their state from the history read. A later
          // no-op position check is not a second exchange observation.
          const prefix = shared ? 'history' : kind;
          const startedAt = timestamp(f[prefix + 'StartedAt']), receivedAt = timestamp(f[prefix + 'ReceivedAt']);
          const sourceAt = timestamp(value?.sourceAt);
          return {sourceAt, verified:sourceAt != null && value?.verified === true, order,
            startedAt, receivedAt, durationMs:interval(startedAt,receivedAt),
            sourceAgeMs:interval(sourceAt,receivedAt), ahead:sourceAt != null && receivedAt != null && sourceAt > receivedAt};
        }
        const history = source('history'), state = source('state');
        const reused = history.startedAt != null && workerStartedAt != null && history.startedAt < workerStartedAt;
        const clockOK = [tabStartedAt,workerStartedAt,workerReceivedAt,at,history.startedAt,history.receivedAt,
          state.startedAt,state.receivedAt].every(t => timestamp(t) != null) &&
          tabStartedAt <= workerStartedAt && workerStartedAt <= workerReceivedAt && workerReceivedAt <= at &&
          history.startedAt <= workerStartedAt && history.durationMs != null && state.durationMs != null &&
          (shared || Math.max(history.receivedAt,workerStartedAt) <= state.startedAt) && state.receivedAt <= workerReceivedAt;
        const validUntil = timestamp(f.validUntil), observationUntil = timestamp(evidence.observationValidUntil);
        deadline = validUntil ? {at:validUntil,kind:'guard'} :
          observationUntil ? {at:observationUntil,kind:'observation'} : null;
        append({event:'sample', at, tabStartedAt, elapsedMs, workerStartedAt, workerReceivedAt,
          durationMs:interval(workerStartedAt,workerReceivedAt), clockOK, history, reused, state,
          stateFromHistory:shared, policy:f.policyVersion === 'guard-freshness-v1' ? f.policyVersion : null,
          ttlMs:Number.isSafeInteger(f.ttlMs) && f.ttlMs > 0 ? f.ttlMs : null,
          reason:reasons.has(f.reason) ? f.reason : f.reason == null && validUntil ? null : 'unknown',
          observationUntil, validUntil});
        tick();
      };
    }
    return {begin, mark, action, tick, stop, running, report};
  }

  function mount({make,details,venue,active,signal,getOwner}) {
    if (!Object.hasOwn(route,venue)) return;
    const section = make('details'), title = make('summary');
    section.id = 'guard-observation';
    const note = make('p',tr(
      '有効化した口座の次の照会から、取引所・時刻・更新順の変化と失効理由をこのタブだけに最大120件記録します。追加の照会や送信はありません。記録時刻から活動を推測できるため、JSONは端末内で保管してください。',
      'From the next check, keep up to 120 events in this tab for the enabled account. Includes venue, times, changes in sequence and invalidations. No extra requests or uploads. Keep the JSON private because timestamps may reveal activity.'
    ));
    const status = make('p'), latest = make('p');
    status.className = note.className = latest.className = 'note';
    status.setAttribute('role','status');
    const choice = make('label',tr(
      '注文操作の種類と時刻も記録する（確認・変更・決済・取消を含む）。取引所での受付は確認できません。',
      'Also record order action types and times, including confirmations, changes, closes and cancellations. These do not prove exchange acceptance.'));
    const includeActions = make('input');
    includeActions.type='checkbox';
    includeActions.checked=false;
    choice.prepend(includeActions);
    section.append(title,note,choice);
    details.append(section);
    // Preserve the original account only in this closure, even after a
    // switch stops recording. Never put it in the downloadable report.
    let log, owner, enabled = false;
    function button(label, handler) {
      const b = make('button',label);
      b.type = 'button';
      b.addEventListener('click',event => {
        if (event.isTrusted && !b.disabled && !b.hidden && active()) handler();
      },{signal});
      section.append(b);
      return b;
    }
    const start = button(tr('計測を開始','Start measuring'),() => {
      if (!enabled || log) return;
      owner = getOwner();
      if (!owner) return;
      log = session(venue,render,undefined,undefined,includeActions.checked);
      render();
    });
    const marker = button(tr('比較時刻を記録','Mark comparison time'),() => log?.mark('marker'));
    const stop = button(tr('計測を停止','Stop measuring'),() => log?.stop());
    const save = button(tr('計測JSONを保存','Save timing JSON'),() => {
      if (!log || log.running()) return;
      const link = make('a');
      link.download = 'perp-atlas-timing.json';
      link.href = URL.createObjectURL(new Blob([JSON.stringify(log.report,null,2)],{type:'application/json'}));
      try { link.click(); }
      finally { setTimeout(() => URL.revokeObjectURL(link.href),30000); }
    });
    const erase = button(tr('計測を消去','Clear measurements'),clear);
    section.append(status,latest);
    function clear() {
      log?.stop();
      log = null;
      owner = null;
      includeActions.checked=false;
      render();
    }
    function render() {
      const recording = !!log?.running();
      section.hidden = !enabled && !log;
      choice.hidden = !!log;
      start.hidden = !enabled || !!log;
      stop.hidden = marker.hidden = !recording;
      save.hidden = !log || recording;
      erase.hidden = !log;
      title.textContent = tr('鮮度の計測','Freshness measurements') + (recording ? tr(' · 記録中',' · Recording') : '');
      if (!log) { status.textContent = latest.textContent = ''; return; }
      const {entries,endReason} = log.report;
      const samples = entries.filter(row => row.event === 'sample');
      const last = samples.at(-1);
      const state = recording ? tr('記録中','Recording') : endReason === 'limit' ? tr('上限で停止','Limit reached') :
        endReason === 'scope_changed' ? tr('口座の切替で停止','Stopped on account change') :
        endReason === 'rules_changed' ? tr('設定の変更で停止','Stopped on settings change') : tr('停止済み','Stopped');
      status.textContent = state + ' · ' + entries.length + '/' + limit + tr('件 · 照会 ',' events · Checks ') + samples.length;
      if (log.report.schema==='guard-observation-v2')
        status.textContent += tr(' · 操作イベント ',' · Order events ') + entries.filter(row=>row.event==='action').length;
      const ms = value => value == null ? '—' : value + ' ms';
      latest.textContent = !last ? '' : [
        tr('直近の往復 ','Last round trip ') + ms(last.elapsedMs),
        tr('履歴 ','History ') + ms(last.history.durationMs) + (last.reused ? tr('（再利用）',' (reused)') : ''),
        last.stateFromHistory ? tr('口座状態は履歴から取得','State derived from history') :
          tr('口座状態 ','Account state ') + ms(last.state.durationMs),
        !last.clockOK && tr('時計の整合性を確認できません','Inconsistent clocks')
      ].filter(Boolean).join(' · ');
    }
    render();
    signal.addEventListener('abort',clear,{once:true});
    return {
      begin:() => log?.begin(), mark:event => log?.mark(event), tick:() => log?.tick(),
      action:(kind, activation) => log?.action(kind,activation),
      eraseAccount(account) { if (owner && owner === account) clear(); },
      configure(on,reason) {
        if (reason) { log?.stop(reason); includeActions.checked=false; }
        enabled = on;
        render();
      }
    };
  }
  globalThis.PerpAtlasGuardObservation = Object.freeze({mount,session});
})();
