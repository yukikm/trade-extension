import { historicalExitRule } from './replay-exit.js';
const venues = new Set(['bulk', 'pacifica', 'jupiter', 'gmtrade', 'phoenix']);
const modes = new Set(['live', 'demo']);
const fields = [
  'side',
  'notional',
  'compareNotional',
  'thresholdPct',
  'holdMinutes',
  'feeBps',
  'slippageBps',
  'carryBpsPerHour',
];
const views = new WeakMap();
let connection;

function scope(venue, mode) {
  if (!venues.has(venue) || !modes.has(mode)) throw new Error('取引所とデータモードを確認してください。');
  return [venue, mode];
}

export function presetDraft(input) {
  const bounded = (field, min, max) =>
    Number.isFinite(input[field]) && input[field] >= min && input[field] <= max;
  if (
    !['long', 'short'].includes(input.side) ||
    ![5, 15, 30, 60].includes(input.holdMinutes) ||
    !bounded('notional', 0.00000001, 1e9) ||
    !bounded('compareNotional', 0.00000001, 1e9) ||
    !['thresholdPct', 'feeBps', 'slippageBps', 'carryBpsPerHour'].every((key) => bounded(key, 0, 100))
  ) {
    throw new Error('注文元本・保有時間・変動幅・費用に有効な値を入力してください。');
  }
  const rule = historicalExitRule(input);
  if (rule.exitMode === 'time' && (input.targetPct != null || input.stopPct != null)) {
    const { targetPct, stopPct } = historicalExitRule({ ...input, exitMode: 'bracket' });
    Object.assign(rule, { targetPct, stopPct });
  }
  return { ...Object.fromEntries(fields.map((key) => [key, input[key]])), ...rule };
}

function database() {
  if (!connection)
    connection = new Promise((resolve, reject) => {
      const request = indexedDB.open('perp-atlas-presets', 1);
      request.onupgradeneeded = () => {
        const store = request.result.createObjectStore('rules', {
          keyPath: ['venue', 'mode', 'name', 'version'],
        });
        store.createIndex('context', ['venue', 'mode']);
        store.createIndex('name', ['venue', 'mode', 'name']);
      };
      request.onsuccess = () => {
        const db = request.result;
        db.onversionchange = () => {
          db.close();
          connection = undefined;
        };
        resolve(db);
      };
      request.onerror = () => {
        connection = undefined;
        reject(request.error);
      };
    });
  return connection;
}

export async function savePreset({ venue, mode, name, draft }) {
  const context = scope(venue, mode);
  const rule = presetDraft(draft);
  const title = name.trim();
  if (!title || title.length > 48) throw new Error('ルール名は1〜48文字で入力してください。');
  const db = await database();
  return new Promise((resolve, reject) => {
    // Looking up the last revision and inserting its successor share a write transaction across tabs.
    const tx = db.transaction('rules', 'readwrite');
    const store = tx.objectStore('rules');
    const lookup = store.index('name').openCursor(IDBKeyRange.only([...context, title]), 'prev');
    let record;
    lookup.onsuccess = () => {
      const version = (lookup.result?.value.version ?? 0) + 1;
      record = {
        venue,
        mode,
        name: title,
        version,
        id: JSON.stringify([...context, title, version]),
        draft: rule,
        savedAt: Date.now(),
      };
      store.add(record);
    };
    tx.oncomplete = () => resolve(record);
    tx.onabort = () => reject(tx.error || new Error('ルールの保存を中断しました。'));
  });
}

export async function listPresets(venue, mode) {
  const context = scope(venue, mode);
  const db = await database();
  return new Promise((resolve, reject) => {
    const req = db.transaction('rules').objectStore('rules').index('context').getAll(context);
    req.onsuccess = () => resolve(req.result.sort((a, b) => b.savedAt - a.savedAt || b.version - a.version));
    req.onerror = () => reject(req.error);
  });
}

export async function readLivePreset(venue, id) {
  let key;
  try { key = JSON.parse(id); } catch { return null; }
  if (!Array.isArray(key) || key.length !== 4 || key[0] !== venue || key[1] !== 'live' ||
      typeof key[2] !== 'string' || !key[2].length || key[2].length > 48 ||
      !Number.isSafeInteger(key[3]) || key[3] < 1 || JSON.stringify(key) !== id) return null;
  const db = await database();
  return new Promise((resolve, reject) => {
    const req = db.transaction('rules').objectStore('rules').get(key);
    req.onsuccess = () => resolve(req.result ?? null);
    req.onerror = () => reject(req.error);
  });
}

export function matchesLiveConditions(conditions, input) {
  const ratio = input.compareRatio ?? input.compareNotional / input.notional;
  // Reconstructing a ratio from two USD amounts may differ by a few ULPs
  // from the same percentage typed into the panel.
  if (!Number.isFinite(ratio) || Math.abs(conditions.compareRatio - ratio) >
      4 * Number.EPSILON * Math.max(Math.abs(conditions.compareRatio), Math.abs(ratio))) return false;
  return Object.entries(conditions).every(([key,value]) => key === 'compareRatio' || input[key] === value);
}

export function livePresetProvenance(record, venue, id, input) {
  if (!record || record.venue !== venue || record.mode !== 'live' || record.id !== id ||
      record.id !== JSON.stringify([venue, 'live', record.name, record.version])) return null;
  const rule = presetDraft(record.draft);
  const conditions = {compareRatio:rule.compareNotional / rule.notional};
  for (const field of ['thresholdPct','holdMinutes','feeBps','slippageBps','carryBpsPerHour','exitMode','targetPct','stopPct'])
    if (rule[field] !== undefined) conditions[field] = rule[field];
  return matchesLiveConditions(conditions,input) ? {id, name:record.name, version:record.version, conditions} : null;
}

export function activePreset(container) {
  const view = views.get(container);
  if (!view?.selected) return view?.getOrderPreset?.() ?? null;
  const { name, version, id, draft } = view.selected;
  try {
    const current = presetDraft(view.getDraft());
    const saved = presetDraft(draft);
    return Object.keys(current).every((field) => current[field] === saved[field])
      ? { id, name, version }
      : null;
  } catch {
    return null;
  }
}

export function renderPresets(container, { getDraft, applyDraft, venue, mode, getOrderPreset, onSelect }) {
  const view = { getDraft, getOrderPreset, selected: null };
  views.set(container, view);
  const details = document.createElement('details');
  const summary = document.createElement('summary');
  summary.textContent = 'バックテスト条件の保存・呼び出し';
  const label = document.createElement('label');
  label.textContent = 'ルール名';
  const name = document.createElement('input');
  name.type = 'text';
  name.maxLength = 48;
  label.append(name);
  const versions = document.createElement('label');
  versions.textContent = '保存したルール';
  const select = document.createElement('select');
  versions.append(select);
  const save = document.createElement('button'),
    apply = document.createElement('button');
  save.type = apply.type = 'button';
  save.textContent = '条件を新しい版として保存';
  apply.textContent = '選択した版を適用';
  const status = document.createElement('small');
  status.setAttribute('role', 'status');
  const update = (message) => {
    if (views.get(container) === view) status.textContent = message;
  };
  let records = [];
  async function refresh(wanted) {
    records = await listPresets(venue, mode);
    select.replaceChildren(...records.map((rule) => new Option(rule.name + ' · v' + rule.version, rule.id)));
    if (wanted) select.value = wanted;
    if (!records.length) select.append(new Option('保存したルールはありません', ''));
    apply.disabled = select.disabled = !records.length;
  }
  apply.disabled = true;
  save.onclick = async () => {
    save.disabled = true;
    try {
      const rule = await savePreset({ venue, mode, name: name.value, draft: getDraft() });
      onSelect?.();
      view.selected = rule;
      await refresh(rule.id);
      update(rule.name + ' v' + rule.version + ' を保存しました。');
    } catch (error) {
      update(error.message);
    } finally {
      save.disabled = false;
    }
  };
  name.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && !event.isComposing) {
      event.preventDefault();
      save.click();
    }
  });
  apply.onclick = () => {
    const rule = records.find((record) => record.id === select.value);
    if (!rule) return;
    try {
      applyDraft(presetDraft(rule.draft));
      onSelect?.();
      view.selected = rule;
      name.value = rule.name;
      update(rule.name + ' v' + rule.version + ' を適用しました。');
    } catch (error) {
      update(error.message);
    }
  };
  details.append(summary, label, save, versions, apply, status);
  container.replaceChildren(details);
  const inherited = getOrderPreset?.();
  if (inherited) update('注文パネルで適用した ' + inherited.name + ' v' + inherited.version + ' の条件を引き継ぎました。');
  refresh(inherited?.id).catch((error) => update(error.message));
  return () => activePreset(container);
}
