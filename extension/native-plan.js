import { matchesConfirmation } from './confirmation-ledger.js';
import { isOrderAsset } from './markets.js';
import { tr } from './i18n.js';
// One local plan per trusted native entry activation. A venue can still reject
// or cancel the operation after this observation, so only imported fills can
// establish execution.
import {publicKey} from './account.js';
import {decimal} from './decimal.js';

const fieldAmount = value => typeof value === 'string' && /^\d{1,32}(\.\d{1,30})?$/.test(value) &&
  decimal(value) > 0n ? value : null;

export function nativeEntryPlan(venue, input, draft, now) {
  const symbol = input.symbol ?? 'SOL';
  const {eventId, clickedAt, side, value, unit, purpose, ruleRevision, ruleVersion} = input;
  const signalMode = input.signalMode ?? input.ruleInputs?.signalMode ?? draft?.signalMode ?? 'threshold';
  let confirmation;
  if (input.confirmation) {
    const {route, activation, decision, observedAt} = input.confirmation;
    if (route !== venue + '.order-button.v1' || !['click','enter-click'].includes(activation) ||
        !['pass','unknown'].includes(decision) || typeof input.documentId !== 'string' ||
        !/^[a-zA-Z0-9-]{1,100}$/.test(input.documentId) || !Number.isSafeInteger(input.inputRevision) ||
        input.inputRevision < 0 || (observedAt !== null && (!Number.isSafeInteger(observedAt) || observedAt > clickedAt)))
      throw Error(tr('確定操作の経路・入力版を確認できません。', 'Could not verify the confirmation route or input revision.'));
    confirmation = {route, activation, decision, observedAt, documentId:input.documentId,
      inputRevision:input.inputRevision, pdaIndex:input.pdaIndex, subaccount:input.subaccount};
  }
  if (!isOrderAsset(symbol) || !['bulk','pacifica','jupiter','phoenix','gmtrade'].includes(venue) ||
      (venue === 'phoenix' && (unit !== symbol || (!['open','increase'].includes(purpose) &&
        !(confirmation && ['reverse','reduce','close','unknown'].includes(purpose))))) ||
      (venue === 'gmtrade' && (unit !== symbol || purpose !== 'open-or-increase')) ||
      typeof eventId !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(eventId) ||
      !Number.isSafeInteger(clickedAt) || clickedAt > now || now - clickedAt > 60_000 ||
      !['long','short'].includes(side) || !(['open','increase','reverse','open-or-increase'].includes(purpose) ||
        (confirmation && ['bulk','pacifica','phoenix'].includes(venue) && ['reduce','close','unknown'].includes(purpose))) ||
      !['USD',symbol].includes(unit) || !Number.isFinite(value) || value <= 0 ||
      !['threshold', 'similar'].includes(signalMode) ||
      input.pdaIndex !== 0 || input.subaccount !== 0)
    throw Error(tr('確定操作の市場・口座・数量・時刻を確認できません。', 'Cannot verify the market, account, size or time of the order action.'));
  const account = publicKey(input.account);
  // The account of Pacifica's selected subaccount is already its public key.
  // BULK's verified action is specifically its cross-margin master account.
  const rawQuantity = fieldAmount(input.rawQuantity);
  const displayedQuantity = venue === 'jupiter' && fieldAmount(input.displayedQuantity);
  const limitPrice = venue === 'bulk' && input.orderType === 'limit' && fieldAmount(input.limitPrice);
  const sameQuantity = input.rawQuantity == null || (rawQuantity && decimal(rawQuantity) === decimal(value));
  const matched = sameQuantity && draft && (!confirmation ||
    (draft.inputRevision === confirmation.inputRevision && !['unknown','close','reduce'].includes(purpose))) && (draft.symbol ?? 'SOL') === symbol && draft.id === input.estimateId && draft.venue === venue &&
    draft.time <= clickedAt && draft.quote?.validUntil > clickedAt && (draft.validUntil ?? Infinity) > clickedAt &&
    (!limitPrice || draft.quote.priceKind !== 'limit-field' || decimal(draft.quote.price) === decimal(limitPrice)) &&
    (draft.signalMode ?? 'threshold') === signalMode &&
    draft.side === side && draft.inputUnit === unit && draft.inputValue === value;
  const plan = matched ? {...draft} : {};
  delete plan.saved;
  if (plan.referenceAccount && plan.referenceAccount !== account) {
    delete plan.referenceAccount; delete plan.referenceGeneration; delete plan.similarSnapshot;
    plan.similarEvidenceState = 'ambiguous';
  }
  const record = {...plan, id:'native-' + eventId, time:clickedAt, asOf:matched ? draft.asOf : clickedAt,
    venue, account, subaccount:venue === 'phoenix' ? 'PDA 0 / 0' : null, symbol, side, signalMode, inputUnit:unit, inputValue:value,
    mode:'live', dataMode:'live-order', version:1, status:matched ? draft.status : 'no-estimate',
    capture:{purpose, estimateId:matched ? draft.id : null, ruleRevision:ruleRevision ?? null,
      ruleVersion:ruleVersion ?? null, rawQuantity, ...(confirmation && {confirmation}),
      ...(displayedQuantity && {displayedQuantity}),
      ...(venue === 'bulk' && ['market','limit'].includes(input.orderType) ? { orderType:input.orderType } : {}),
      ...(limitPrice ? { limitPrice } : {}),
      rules:{dailyLimit:input.dailyLimit,
        ...(['closed-positions','posted-cashflows'].includes(input.dailyBasis) && {dailyBasis:input.dailyBasis}), lossThreshold:input.lossThreshold, cooldownMs:input.cooldownMs,
        timeZone:input.timeZone}}};
  if (venue === 'bulk' && matchesConfirmation(input.clickLedger, record)) record.capture.clickLedger = input.clickLedger;
  return record;
}
