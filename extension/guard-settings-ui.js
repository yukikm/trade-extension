// Optional settings management in the isolated side panel. The worker serves
// these requests solely from local storage. Only a trusted Apply click grants
// a new tab permission to enter the evidence refresh loop.
(() => {
  const sameScope = (a,b) => a && b && a.account === b.account && a.pdaIndex === b.pdaIndex && a.subaccount === b.subaccount;
  const sameRules = (a,b) => ['dailyLimit','lossThreshold','timeZone'].every(k => a[k] === b[k]) &&
    (!a.lossThreshold || a.cooldownMs === b.cooldownMs);
  function mount({venue, fields, active, signal, getScope, readForm, setForm, getActive, sync, clear}) {
    if (!globalThis.chrome?.storage?.onChanged) return;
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
      if (!reply?.ok) throw Error(reply?.error || 'この端末の保存条件を読み込めません。');
      if (signal.aborted || !active()) throw Error('取引画面が切り替わりました。');
      return reply;
    };
    const named = c => c.account + (venue === 'phoenix' ? ' · PDA ' + c.pdaIndex + ' / sub ' + c.subaccount : '');
    const describe = c => '日次 ' + (c.dailyLimit ? c.dailyLimit + ' USD' : '無効') +
      ' / 決済損失 ' + (c.lossThreshold ? c.lossThreshold + ' USD・' + c.cooldownMs / 60000 + ' 分' : '無効') + ' / ' + c.timeZone;
    let pending = null, choices = [], generation = 0;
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
      note.textContent = result.record
        ? 'この端末に保存しました（v' + result.record.version + '）。'
        : 'この口座の保存条件を削除しました。';
    }
    async function change(operation) {
      edit();
      const seq = generation, draft = operation === 'save' ? readForm(true) : getScope();
      const {record} = await api('read', draft);
      if (seq !== generation) return;
      if (!record && operation === 'delete') throw Error('この口座には保存条件がありません。');
      const payload = {operation, ...draft, expectedRevision:record?.revision ?? null};
      if (!record) return store(payload);
      pending = payload;
      confirm.textContent = operation === 'save' ? '変更を確定する' : '削除を確定する';
      confirm.hidden = cancel.hidden = false;
      note.textContent = named(draft) + '（v' + record.version + '） ' + describe(record.config) +
        (operation === 'save' ? ' → ' + describe(draft) : ' の保存条件を削除し、この口座で有効なタブの照会を終了します。');
    }
    button('保存した口座を選ぶ', async () => {
      edit();
      const seq = generation;
      const {records} = await api('list');
      if (generation !== seq) return;
      choices = records;
      select.replaceChildren(new Option('口座を選択', ''));
      choices.forEach((r,i) => select.add(new Option(named(r.config) + ' · v' + r.version, String(i))));
      select.hidden = !choices.length;
      note.textContent = choices.length ? 'この端末に保存した条件を読み込みます。' : 'この取引所の保存条件はありません。';
    });
    select.setAttribute('aria-label','保存した休止ルールの口座');
    select.hidden = true;
    box.append(select);
    select.addEventListener('change', () => {
      if (!select.value) return;
      const r = choices[Number(select.value)];
      if (!r) return;
      edit();
      if (getActive() && !sameScope(r.config, getActive())) clear();
      setForm(r.config);
      note.textContent = named(r.config) + '（v' + r.version + '）の条件を読み込みました。';
    }, {signal});
    button('この端末に条件を保存', () => change('save'));
    button('保存条件を削除', () => change('delete'));
    const confirm = button('変更を確定する', async () => {
      const payload = pending;
      cancelConfirmation();
      if (payload) await store({...payload, confirmed:true});
    });
    const cancel = button('変更を取りやめる', () => { edit(); note.textContent = '変更を取りやめました。'; });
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
        note.textContent = 'この口座の保存条件を削除したため、照会を終了しました。';
        return;
      }
      if (record.revision === c.ruleRevision) return;
      setForm(record.config);
      sync({...record.config, ruleRevision:record.revision, ruleVersion:record.version});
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
      async prepare(draft) {
        const {record} = await api('read', draft);
        if (record && !sameRules(record.config, draft))
          throw Error('この口座には別の条件が保存されています。「保存した口座を選ぶ」で読み込むか、変更を保存してください。');
        return record ? {...record.config, ruleRevision:record.revision, ruleVersion:record.version}
          : {...draft, ruleRevision:null};
      },
    };
  }
  globalThis.PerpAtlasGuardSettings = Object.freeze({mount});
})();
