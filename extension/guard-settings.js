import { tr } from './i18n.js';
// Durable rules are optional. Only settings live here; a tab's permission to
// query a public account is intentionally never persisted.
import { publicKey } from './account.js';

const venues = new Set(['bulk', 'pacifica', 'phoenix', 'jupiter', 'gmtrade']);
const prefix = 'perp-atlas/guard-settings/';

function scope(venue, input) {
  if (!venues.has(venue)) throw Error(tr('取引所を確認してください。', 'Check the exchange.'));
  const account = publicKey(input.account);
  const { pdaIndex = 0, subaccount = 0 } = input;
  if (![pdaIndex, subaccount].every(n => Number.isInteger(n) && n >= 0 && n <= (venue === 'phoenix' ? 255 : 0)))
    throw Error(tr('対象のサブ口座を確認してください。', 'Check the selected subaccount.'));
  return { account, pdaIndex, subaccount };
}
function key(venue, selected) {
  return prefix + JSON.stringify([venue, selected.account, selected.pdaIndex, selected.subaccount]);
}
function ruleFields(venue, input) {
  const {dailyLimit, lossThreshold, timeZone} = input;
  const validBasis = input.dailyBasis === 'posted-cashflows' ||
    (input.dailyBasis === 'closed-positions' && ['phoenix','gmtrade'].includes(venue));
  if (input.dailyBasis != null && (!validBasis || !dailyLimit))
    throw Error(tr('日次上限の集計対象を確認してください。', 'Check the basis for the daily limit.'));
  if (![dailyLimit, lossThreshold].every(s => s === '' ||
      (typeof s === 'string' && /^\d{1,32}(\.\d{1,18})?$/.test(s) && Number(s) > 0)))
    throw Error(tr('有効にする条件には正のUSD額を入力してください。', 'Enter a positive amount in USD for each enabled condition.'));
  const cooldownMs = lossThreshold ? input.cooldownMs : 0;
  if (lossThreshold && (!Number.isInteger(cooldownMs) || cooldownMs % 60000 || cooldownMs < 60000 || cooldownMs > 86400000))
    throw Error(tr('待機時間は1〜1440分の整数で指定してください。', 'Enter whole minutes from 1 to 1,440.'));
  if (typeof timeZone !== 'string' || !timeZone || timeZone.length > 100) throw Error(tr('タイムゾーンを指定してください。', 'Specify a time zone.'));
  new Intl.DateTimeFormat('en', {timeZone});
  return {dailyLimit, lossThreshold, cooldownMs, timeZone, ...(input.dailyBasis && {dailyBasis:input.dailyBasis})};
}

export function createGuardSettings(area = () => chrome.storage.local) {
  const pending = new Map();
  const read = async (venue, input) => {
    const id = key(venue, scope(venue, input));
    return (await area().get(id))[id] ?? null;
  };
  async function list(venue) {
    if (!venues.has(venue)) throw Error(tr('取引所を確認してください。', 'Check the exchange.'));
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
        throw Error(tr('別のタブで保存条件が変わりました。保存条件を読み直してください。', 'Settings changed in another tab. Reload the saved settings.'));
      if (current && msg.confirmed !== true) throw Error(tr('対象の口座と変更内容を確認してください。', 'Check the account and the proposed changes.'));
      if (msg.operation === 'delete') {
        if (!current) throw Error(tr('保存条件がありません。', 'No saved settings.'));
        await area().remove(id);
        return null;
      }
      if (msg.operation !== 'save') throw Error(tr('保存操作を確認してください。', 'Check the save action.'));
      const config = {...selected, ...ruleFields(venue, msg)};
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
    const fields = ruleFields(venue, msg);
    // A legacy daily limit may remain in storage for review. Live cooldowns
    // ignore it without rewriting the user's record or changing its revision.
    if (['phoenix', 'gmtrade'].includes(venue) && fields.dailyLimit === '' && !record.config.dailyBasis) delete fields.dailyLimit;
    return {matches:record.revision === msg.ruleRevision && fields.dailyBasis === record.config.dailyBasis &&
      Object.keys(fields).every(field => record.config[field] === fields[field]), record};
  }
  return {read, list, write, current};
}
