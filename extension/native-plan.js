// One local plan per trusted native entry activation. A venue can still reject
// or cancel the operation after this observation, so only imported fills can
// establish execution.
import {publicKey} from './account.js';
import {decimal} from './decimal.js';

export function nativeEntryPlan(venue, input, draft, now) {
  const {eventId, clickedAt, side, value, unit, purpose, ruleRevision, ruleVersion} = input;
  if (!['bulk','pacifica','jupiter'].includes(venue) ||
      typeof eventId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(eventId) ||
      !Number.isSafeInteger(clickedAt) || clickedAt > now || now - clickedAt > 60_000 ||
      !['long','short'].includes(side) || !['open','increase','reverse','open-or-increase'].includes(purpose) ||
      !['USD','SOL'].includes(unit) || !Number.isFinite(value) || value <= 0 ||
      input.pdaIndex !== 0 || input.subaccount !== 0)
    throw Error('確定操作の市場・口座・数量・時刻を確認できません。');
  const account = publicKey(input.account);
  // The account of Pacifica's selected subaccount is already its public key.
  // BULK's verified action is specifically its cross-margin master account.
  const rawQuantity = typeof input.rawQuantity === 'string' &&
    /^\d{1,32}(\.\d{1,30})?$/.test(input.rawQuantity) ? input.rawQuantity : null;
  const sameQuantity = input.rawQuantity == null || (rawQuantity && decimal(rawQuantity) === decimal(value));
  const matched = sameQuantity && draft && draft.id === input.estimateId && draft.venue === venue &&
    draft.time <= clickedAt && draft.quote?.validUntil > clickedAt &&
    draft.side === side && draft.inputUnit === unit && draft.inputValue === value;
  const plan = matched ? {...draft} : {};
  delete plan.saved;
  return {...plan, id:'native-' + eventId, time:clickedAt, asOf:matched ? draft.asOf : clickedAt,
    venue, account, subaccount:null, symbol:'SOL', side, inputUnit:unit, inputValue:value,
    mode:'live', dataMode:'live-order', version:1, status:matched ? draft.status : 'no-estimate',
    capture:{purpose, estimateId:matched ? draft.id : null, ruleRevision:ruleRevision ?? null,
      ruleVersion:ruleVersion ?? null, rawQuantity,
      rules:{dailyLimit:input.dailyLimit, lossThreshold:input.lossThreshold, cooldownMs:input.cooldownMs,
        timeZone:input.timeZone}}};
}
