// Durable rules are optional. Only settings live here; a tab's permission to
// query a public account is intentionally never persisted.
import { publicKey } from './account.js';

const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
const prefix = 'perp-atlas/guard-settings/';

function scope(venue, input) {
  if (!venues.has(venue)) throw Error('取引所を確認してください。');
  const account = publicKey(input.account);
  const { pdaIndex = 0, subaccount = 0 } = input;
  if (![pdaIndex, subaccount].every(n => Number.isInteger(n) && n >= 0 && n <= (venue === 'phoenix' ? 255 : 0)))
    throw Error('対象のサブ口座を確認してください。');
  return { account, pdaIndex, subaccount };
}
function key(venue, selected) {
  return prefix + JSON.stringify([venue, selected.account, selected.pdaIndex, selected.subaccount]);
}
function ruleFields(input) {
  const {dailyLimit, lossThreshold, timeZone} = input;
  if (![dailyLimit, lossThreshold].every(s => s === '' ||
      (typeof s === 'string' && /^\d{1,32}(\.\d{1,18})?$/.test(s) && Number(s) > 0)))
    throw Error('有効にする条件には正のUSD額を入力してください。');
  const cooldownMs = lossThreshold ? input.cooldownMs : 0;
  if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs % 60000 || cooldownMs < 60000 || cooldownMs > 86400000))
    throw Error('待機時間は1〜1440分の整数で指定してください。');
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) throw Error('タイムゾーンを指定してください。');
  new Intl.DateTimeFormat('en', {timeZone});
  return {dailyLimit, lossThreshold, cooldownMs, timeZone};
}

export function createGuardSettings(area = () => chrome.storage.local) {
  const pending = new Map();
  const read = async (venue, input) => {
    const id = key(venue, scope(venue, input));
    return (await area().get(id))[id] ?? null;
  };
  async function list(venue) {
    if (!venues.has(venue)) throw Error('取引所を確認してください。');
    const storage = area();
    const keys = storage.getKeys ? await storage.getKeys() : Object.keys(await storage.get(null));
    const selected = keys.filter(k => k.startsWith(prefix + '["' + venue + '",'));
    return selected.length ? Object.values(await storage.get(selected)).sort((a,b) => b.savedAt - a.savedAt) : [];
  }
  function write(venue, msg) {
    const selected = scope(venue, msg);
    const id = key(venue, selected);
    const operation = (pending.get(id) ?? Promise.resolve()).catch(() => {}).then(async () => {
      const current = await read(venue, selected);
      if (msg.expectedRevision !== (current?.revision ?? null))
        throw Error('別のタブで保存条件が変わりました。保存条件を読み直してください。');
      if (current && msg.confirmed !== true) throw Error('対象の口座と変更内容を確認してください。');
      if (msg.operation === 'delete') {
        if (!current) throw Error('保存条件がありません。');
        await area().remove(id);
        return null;
      }
      if (msg.operation !== 'save') throw Error('保存操作を確認してください。');
      const config = {...selected, ...ruleFields(msg)};
      const record = {venue, config, revision:crypto.randomUUID(), version:(current?.version ?? 0) + 1, savedAt:Date.now()};
      await area().set({[id]:record});
      return record;
    });
    pending.set(id, operation);
    return operation.finally(() => { if (pending.get(id) === operation) pending.delete(id); });
  }
  async function current(venue, msg) {
    const record = await read(venue, msg);
    if (!record) return {matches:msg.ruleRevision == null, record};
    const fields = ruleFields(msg);
    return {matches:record.revision === msg.ruleRevision &&
      Object.keys(fields).every(field => record.config[field] === fields[field]), record};
  }
  return {read, list, write, current};
}
