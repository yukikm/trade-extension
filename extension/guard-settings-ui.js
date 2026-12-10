// Optional settings management in the isolated side panel. The worker serves
// these requests solely from local storage. Only a trusted Apply click grants
// a new tab permission to enter the evidence refresh loop.
(() => {
  const tr = globalThis.PerpAtlasI18n?.tr ?? ((ja) => ja);
  const sameScope = (a,b) => a && b && a.account === b.account && a.pdaIndex === b.pdaIndex && a.subaccount === b.subaccount;
  const sameRules = (a,b) => ['dailyLimit','dailyBasis','lossThreshold','timeZone'].every(k => a[k] === b[k]) &&
    (!a.lossThreshold || a.cooldownMs === b.cooldownMs);
  function mount({venue, fields, active, signal, getScope, readForm, setForm, getActive, sync, clear}) {
    if (!globalThis.chrome?.storage?.onChanged) return;
    // Older versions could save a daily limit for cooldown-only venues.
    // Keep the original for change confirmations, never activate that limit.
    const liveRules = config => ['phoenix', 'gmtrade'].includes(venue) && config.dailyLimit && !['closed-positions','posted-cashflows'].includes(config.dailyBasis)
      ? {...config, dailyLimit:'', dailyBasis:undefined} : config;
    const box = document.createElement('div'), select = document.createElement('select'), note = document.createElement('p');
    const button = (text, run) => {
      const b = document.createElement('button');
      b.textContent = text;
      b.type = 'button';
      b.addEventListener('click', e => {
        if (e.isTrusted && active()) void Promise.resolve().then(run).catch(error => {
          cancelConfirmation();
          note.textContent = error.message;
        });
      }, {signal});
      box.append(b);
      return b;
    };
    const api = async (operation, values = {}) => {
      const reply = await chrome.runtime.sendMessage({type:'live-guard-settings', path:location.pathname, operation, ...values});
      if (!reply?.ok) throw Error(reply?.error || tr('この端末の保存条件を読み込めません。', 'Could not read settings on this device.'));
      if (signal.aborted || !active()) throw Error(tr('取引画面が切り替わりました。', 'The trading page changed.'));
      return reply;
    };
    const named = c => c.account + (venue === 'phoenix' ? ' · PDA ' + c.pdaIndex + ' / sub ' + c.subaccount : '');
    const describe = c => (c.dailyBasis === 'posted-cashflows' ? tr('受払の計上日による上限 ', 'Daily posted-cashflow limit ') :
      c.dailyBasis === 'closed-positions' ? tr('当日決済分の上限 ', 'Daily closed-position limit ') :
      tr('日次 ', 'Daily limit ')) + (c.dailyLimit ? c.dailyLimit + ' USD' : tr('無効', 'Off')) +
      tr(' / 決済損失 ', ' / Loss on close ') + (c.lossThreshold ? c.lossThreshold + tr(' USD・', ' USD · ') + c.cooldownMs / 60000 + tr(' 分', ' min') : tr('無効', 'Off')) + ' / ' + c.timeZone;
    let pending = null, choices = [], generation = 0, listVersion = 0, readingScope = null;
    function cancelConfirmation() {
      pending = null;
      confirm.hidden = cancel.hidden = true;
    }
    function edit() {
      generation++;
      cancelConfirmation();
      note.textContent = '';
    }
    async function store(payload) {
      const result = await api(payload.operation, payload);
      cancelConfirmation();
      select.hidden = true;
      choices = [];
      select.replaceChildren();
      note.textContent = result.record
        ? tr('この端末に保存しました（v' + result.record.version + '）。', 'Saved on this device (v' + result.record.version + ').')
        : tr('この口座の保存条件を削除しました。', 'Deleted the saved settings for this account.');
    }
    async function change(operation) {
      edit();
      const seq = generation, draft = operation === 'save' ? readForm(true) : getScope();
      readingScope = draft.account;
      const {record, accountGeneration} = await api('read', draft);
      if (seq !== generation) return;
      readingScope = null;
      if (!record && operation === 'delete') throw Error(tr('この口座には保存条件がありません。', 'No settings saved for this account.'));
      const payload = {operation, ...draft, accountGeneration, expectedRevision:record?.revision ?? null};
      if (!record) return store(payload);
      pending = payload;
      confirm.textContent = operation === 'save' ? tr('変更を確定する', 'Confirm changes') : tr('削除を確定する', 'Confirm deletion');
      confirm.hidden = cancel.hidden = false;
      note.textContent = named(draft) + tr('（v', ' (v') + record.version + tr('） ', ') ') + describe(record.config) +
        (operation === 'save' ? ' → ' + describe(draft) : tr(' の保存条件を削除し、この口座で有効なタブの照会を終了します。', '. Deleting these settings will stop checks in every tab using this account.'));
    }
    button(tr('保存した口座を選ぶ', 'Choose a saved account'), async () => {
      edit();
      const seq = generation, request = ++listVersion;
      const {records} = await api('list');
      if (generation !== seq || request !== listVersion) return;
      choices = records;
      select.replaceChildren(new Option(tr('口座を選択', 'Select an account'), ''));
      choices.forEach((r,i) => select.add(new Option(named(r.config) + ' · v' + r.version, String(i))));
      select.hidden = !choices.length;
      note.textContent = choices.length ? tr('この端末に保存した条件を読み込みます。', 'Select an account to load its settings from this device.') : tr('この取引所の保存条件はありません。', 'No settings saved for this exchange.');
    });
    select.setAttribute('aria-label',tr('保存した休止ルールの口座', 'Account with saved safeguards'));
    select.hidden = true;
    box.append(select);
    select.addEventListener('change', async () => {
      if (!select.value) return;
      const r = choices[Number(select.value)];
      if (!r) return;
      edit();
      const seq = generation;
      readingScope = r.config.account;
      try {
        const {record} = await api('read', r.config);
        if (seq !== generation) return;
        if (!record || record.revision !== r.revision) throw Error(tr('保存条件が変わりました。口座を選び直してください。', 'Saved settings changed. Select the account again.'));
      } catch (error) {
        if (seq === generation) note.textContent = error.message;
        return;
      } finally {
        if (seq === generation) readingScope = null;
      }
      if (getActive() && !sameScope(r.config, getActive())) clear();
      const rules = liveRules(r.config);
      setForm(rules);
      const account = named(r.config);
      note.textContent = tr(account + '（v' + r.version + '）の条件を読み込みました。',
        'Loaded settings for ' + account + ' (v' + r.version + ').');
      if (rules !== r.config) note.textContent += tr(' この取引所では保存済みの日次上限は適用されません。',
        ' The saved daily limit does not apply on this exchange.');
    }, {signal});
    button(tr('この端末に条件を保存', 'Save settings on this device'), () => change('save'));
    button(tr('保存条件を削除', 'Delete saved settings'), () => change('delete'));
    const confirm = button(tr('変更を確定する', 'Confirm changes'), async () => {
      const payload = pending;
      cancelConfirmation();
      if (payload) await store({...payload, confirmed:true});
    });
    const cancel = button(tr('変更を取りやめる', 'Cancel changes'), () => { edit(); note.textContent = tr('変更を取りやめました。', 'Changes canceled.'); });
    cancelConfirmation();
    note.className = 'note';
    note.setAttribute('role', 'status');
    box.append(note);
    fields.after(box);
    fields.addEventListener('input', edit, {signal});
    function follow(record) {
      const c = getActive();
      if (!c || (record && (record.venue !== venue || !sameScope(c, record.config)))) return;
      if (!record) {
        clear();
        note.textContent = tr('この口座の保存条件を削除したため、照会を終了しました。', 'Checks stopped because the saved settings for this account were deleted.');
        return;
      }
      // Deleting an account stops all checks, but an update must never
      // grant permission to pause or record orders in a tracking-only tab.
      if (c.dailyOnly || record.revision === c.ruleRevision) return;
      const rules = liveRules(record.config);
      setForm(rules);
      sync({...rules, accountGeneration:c.accountGeneration, ruleRevision:record.revision, ruleVersion:record.version});
    }
    function changed(changes, area) {
      if (area !== 'local') return;
      const c = getActive();
      if (!c) return;
      const key = 'perp-atlas/guard-settings/' + JSON.stringify([venue, c.account, c.pdaIndex, c.subaccount]);
      if (Object.hasOwn(changes, key)) follow(changes[key].newValue ?? null);
    }
    chrome.storage.onChanged.addListener(changed);
    signal.addEventListener('abort', () => chrome.storage.onChanged.removeListener(changed), {once:true});
    return {
      follow,
      eraseAccount(account) {
        // A pending list can still contain the deleted wallet. Keep other
        // visible choices and their indices, including a selected wallet B.
        listVersion++;
        if (pending?.account === account || readingScope === account) { edit(); readingScope = null; }
        for (const option of [...select.options]) {
          if (!option.value || choices[Number(option.value)]?.config.account !== account) continue;
          delete choices[Number(option.value)];
          option.remove();
        }
        if (select.options.length < 2) select.hidden = true;
        if (note.textContent.includes(account)) note.textContent = '';
      },
      async prepare(draft) {
        const {record, accountGeneration} = await api('read', draft);
        const rules = record && liveRules(record.config);
        if (record && !sameRules(rules, draft))
          throw Error(tr(
            'この口座には別の条件が保存されています。「保存した口座を選ぶ」で読み込むか、変更を保存してください。',
            'This account has different settings. Use “Choose a saved account” to load them or save your changes.'
          ));
        return record ? {...rules, accountGeneration, ruleRevision:record.revision, ruleVersion:record.version}
          : {...draft, accountGeneration, ruleRevision:null};
      },
    };
  }
  globalThis.PerpAtlasGuardSettings = Object.freeze({mount});
})();
