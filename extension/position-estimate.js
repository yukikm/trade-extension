// Evaluate each draft independently against the same observed position and market lot.
import './order-decision.js';
import './position-change.js';
import { BPS, UNIT, decimal, numeric, textAmount } from './decimal.js';
import { scenarioSettlement } from './analysis.js';

const exact = value => numeric(value) ? decimal(value, {exact:true}) : null;
const positive = value => { const n = exact(value); return n > 0n ? n : null; };

function sizeFor(size, ratio, lot, symbol, reference, quote, percent) {
  if (!lot || ![symbol,'USD'].includes(lot.unit) || !['floor','exact'].includes(lot.rounding)) return {reason:'lot'};
  const step = positive(lot.step), amount = positive(size?.raw), multiplier = positive(ratio);
  if (!step || !amount || !multiplier) return {reason:'size'};
  // Keep the unrounded numerator and denominator through quote conversion.
  let n = amount * multiplier, d = percent ? 100n * UNIT : UNIT, quoteSize = false;
  if (quote !== 'USD' && (size.kind === 'usd' || size.kind === 'collateral' || lot.unit === 'USD'))
    return {reason:'sizeQuote'};
  if (size.kind === 'contracts') {
    const perContract = positive(size.basePerContract);
    if (!perContract) return {reason:'contract'};
    n *= perContract;
    d *= UNIT;
  } else if (size.kind === 'collateral') {
    // Only a venue-proven post-fee quote notional or exact collateral convention can be used.
    if (size.quote !== 'USD' || size.convention !== 'linear-no-entry-deduction' || !positive(size.leverage)) return {reason:'collateral'};
    n *= positive(size.leverage);
    d *= UNIT;
    quoteSize = true;
  } else if (size.kind === 'usd') quoteSize = true;
  else if (size.kind !== 'base') return {reason:size.kind === 'displayed' ? 'displayed' : 'size'};
  if (quoteSize && lot.unit !== 'USD') { n *= UNIT; d *= reference; }
  if (!quoteSize && lot.unit === 'USD') { n *= reference; d *= UNIT; }
  const lots = n / (d * step);
  if (lot.rounding === 'exact' && n % (d * step)) return {reason:'offLot'};
  if (lots <= 0n) return {reason:'belowLot'};
  const native = lots * step;
  if (lot.notionalLimitsUsd) {
    // Compare the rounded order at the venue's quoted order price, keeping the
    // product unrounded at both inclusive notional boundaries.
    const notional = native * (lot.unit === 'USD' ? UNIT : reference);
    const {min, max} = lot.notionalLimitsUsd;
    if (min != null && notional < exact(min) * UNIT) return {reason:'belowMinimum'};
    if (max != null && notional > exact(max) * UNIT) return {reason:'aboveMaximum'};
  }
  return {native, unit:lot.unit};
}

function positionFor(snapshot, ticket, selectedId) {
  if (!snapshot?.complete || !Array.isArray(snapshot.positions)) return {reason:'snapshot'};
  if (!ticket || !['net','reduceOnly','open','close'].includes(ticket.operation)) return {reason:'ticket'};
  const positions = snapshot.positions;
  if (snapshot.mode === 'net') {
    if (positions.length > 1 || !['net','reduceOnly'].includes(ticket.operation)) return {reason:'target'};
    return {leg:positions[0], effect:null};
  }
  if (snapshot.mode !== 'hedge' || !['open','close','reduceOnly'].includes(ticket.operation) ||
      !['long','short'].includes(ticket.leg)) return {reason:'target'};
  const candidates = positions.filter(p => p.side === ticket.leg);
  const leg = ticket.targetId ? candidates.find(p => p.id === ticket.targetId) : candidates.length === 1 ? candidates[0] : null;
  if ((selectedId && selectedId !== leg?.id) || (ticket.targetId && !leg) || (candidates.length && !leg) ||
      (ticket.operation !== 'open' && !leg)) return {reason:'target'};
  return {leg, effect:ticket.operation === 'open' ? 'open' : 'close'};
}

export function positionEstimates({ snapshot, lot, symbol, size, ticket, selectedId, ratio, ratioPct, quote, terms, reference, limitEntry = false }) {
  const chosen = positionFor(snapshot,ticket,selectedId);
  const price = positive(reference), sign = terms.side === 'long' ? 1n : -1n;
  function evaluate(multiplier, percent = false) {
    if (!price) return {reason:'price'};
    if (!snapshot?.complete) return {reason:'snapshot'};
    const sized = sizeFor(size,multiplier,lot,symbol,price,quote,percent);
    if (sized.reason) return sized;
    const result = {quantity:textAmount(sized.native), unit:sized.unit};
    if (chosen.reason) return {...result, reason:chosen.reason};
    const {leg,effect} = chosen;
    const order = sized.native;
    let held = leg ? positive(leg.quantity) : 0n;
    if (leg && (!held || !['long','short'].includes(leg.side))) return {...result,reason:'holding'};
    if (leg && sized.unit !== leg.unit) {
      // A USD-native reducing order releases a share of the existing entry notional.
      if (![symbol,symbol + ' index atom'].includes(leg.unit) || sized.unit !== 'USD' || !positive(leg.entryNotionalUsd)) return {...result,reason:'holding'};
      held = positive(leg.entryNotionalUsd);
    }
    const direction = { mode:snapshot.mode, leg:ticket.leg, effect, side:sign === 1n ? 'buy' : 'sell' };
    const purpose = globalThis.PerpAtlasOrderDecision.classifyPosition(direction,
      snapshot.mode === 'net' && leg?.side === 'short' ? -held : held, order);
    if (purpose === 'unknown' || (ticket.operation === 'reduceOnly' && !['reduce','close'].includes(purpose)))
      return {...result,reason:ticket.operation === 'reduceOnly' ? 'reduceOnly' : 'target'};
    const closing = ['reduce','close','reverse'].includes(purpose);
    const closed = closing ? (order < held ? order : held) : 0n;
    const added = order - closed;
    Object.assign(result,{ purpose, closed:textAmount(closed), added:textAmount(added), side:terms.side,
      basis:leg?.unit === symbol + ' index atom' ? null : leg?.basis ?? null, basisQuote:leg?.basisQuote ?? null });
    const basis = positive(result.basis);
    let closedBase = closed;
    const usdSized = sized.unit === 'USD';
    if (closing && usdSized) {
      // The position account records entry notional. A partial close releases
      // the same share of its existing base, independently of today's quote.
      closedBase = leg.unit === symbol ? positive(leg.quantity) * closed / held :
        basis && leg.basisQuote === quote ? closed * UNIT / basis : null;
    }
    const fee = exact(terms.feeBps);
    const fill = globalThis.PerpAtlasPositionChange.closingFill({
      reference:price, basis:basis ?? 0n, sign:-sign, slip:limitEntry ? 0n : exact(terms.slippageBps), fee,
      closed:closedBase ?? 0n, added:usdSized ? 0n : added, places:30,
    });
    Object.assign(result,{
      executionPrice:fill.price, closingFee:closedBase == null ? null : fill.closingFee,
      openingFee:usdSized ? textAmount(added * fee / BPS) : fill.openingFee,
      openingNotional:usdSized ? textAmount(added) : fill.openingNotional,
      realized:!closing ? '0' : !basis || leg.basisQuote !== quote || closedBase == null ? null : fill.realized,
    });
    if (!added) {
      result.total = result.realized;
      if (result.realized == null) result.reason = basis ? 'quote' : 'basis';
      return result;
    }
    // Without an identified future exit there is no single P&L for the added exposure.
    result.total = null;
    if (result.realized == null) result.reason = basis ? 'quote' : 'basis';
    else result.reason = 'exit';
    if (terms.exitMode === 'bracket' && decimal(result.openingNotional) > 0n) {
      const scenarios = scenarioSettlement({...terms,limitEntry,entryPrice:reference,notional:result.openingNotional});
      result.exits = {};
      for (const [key,settled] of Object.entries(scenarios)) if (settled) {
        result.exits[key] = {net:textAmount(settled.net),exitFee:textAmount(-settled.exitFee),carry:textAmount(-settled.carry),
          total:result.realized == null ? null : textAmount(decimal(result.realized) + settled.net)};
      }
    }
    return result;
  }
  return {quote, symbol, sizeKind:size?.kind ?? null, mode:snapshot?.mode ?? null, targetId:chosen.leg?.id ?? null,
    lot:lot ? {...lot} : null,
    current:evaluate('1'), comparison:evaluate(ratioPct ?? ratio, ratioPct != null)};
}
