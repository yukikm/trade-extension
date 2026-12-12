// Both public history APIs describe fills, not the original submitted
// market/limit instruction. Never derive a token quantity from USD / price.
import { decimal, numeric, textAmount } from './decimal.js';
import { GMTRADE_POOLS, gmtradeReceiptEconomics } from './gmtrade-settlement.js';
import { receiptTerms } from './order-intent.js';

const positive = value => numeric(value) && decimal(value,{exact:true}) > 0n;
const exact = value => positive(value) ? textAmount(decimal(value)) : null;

export function poolFillCandidate(plan,row) {
  const terms = receiptTerms(plan);
  const gm = plan.venue === 'gmtrade';
  if (!terms || !['market','limit'].includes(terms.orderType) || !['USD',plan.symbol].includes(plan.inputUnit) ||
      !['long','short'].includes(plan.side) || plan.subaccount != null) return null;
  const wanted = exact(terms.rawQuantity ?? terms.displayedQuantity);
  if (!wanted || (plan.inputValue != null && exact(plan.inputValue) !== wanted)) return null;
  const limit = terms.orderType === 'limit' ? exact(terms.limitPrice ??
    (plan.limitEntry && plan.quote?.priceKind === 'limit-field' ? plan.entryPrice : null)) : null;
  let id, amount, price, quantity = null, pricePerAtom = null, position, details;
  if (gm) {
    if (row.user !== plan.account || GMTRADE_POOLS.get(row.market) !== plan.symbol+'/USD [USDC-USDC]' ||
        row.side !== plan.side || !['新規','増玉'].includes(row.action) ||
        (terms.purpose === 'open' && row.action !== '新規') || (terms.purpose === 'increase' && row.action !== '増玉') ||
        !numeric(row.beforeUsd) || !numeric(row.afterUsd) || !positive(row.executionPerAtom) || !positive(row.deltaAtoms)) return null;
    id = row.order;
    position = row.position;
    amount = textAmount(decimal(row.afterUsd)-decimal(row.beforeUsd));
    pricePerAtom = exact(row.executionPerAtom);
    // Only SOL's index scale is verified. A BTC/ETH index atom is not a coin.
    if (plan.symbol === 'SOL') {
      quantity = exact(row.quantitySol);
      price = exact(row.executionUsd);
      if (!quantity || !price || decimal(quantity)*1000000000n !== decimal(row.deltaAtoms) ||
          decimal(price) !== decimal(pricePerAtom)*1000000000n) return null;
    } else price = null;
    const economics = gmtradeReceiptEconomics(row);
    if (!economics) return null;
    details = [row.market,row.store,row.slot,row.tradeId,row.previousId,row.action,row.beforeUsd,row.afterUsd,
      row.beforeAtoms,row.afterAtoms,row.deltaAtoms,economics];
  } else {
    if (plan.venue !== 'jupiter' || row.kind !== 'fill' || row.action !== 'Increase' ||
        row.side !== plan.side || row.symbol !== plan.symbol || !positive(row.price) ||
        !numeric(row.fee) || !numeric(row.borrowFee) || decimal(row.borrowFee) < 0n ||
        decimal(row.fee) < decimal(row.borrowFee)) return null;
    id = row.txHash;
    position = row.positionId;
    amount = exact(row.size);
    price = exact(row.price);
    details = [row.mint,row.fee,row.borrowFee,row.pnl];
  }
  if (!id || !position || !positive(amount)) return null;
  const comparable = plan.inputUnit === 'USD' ? amount : quantity;
  if (comparable && comparable !== wanted) return null;
  if (limit && price && (plan.side === 'long' ? decimal(price) > decimal(limit) : decimal(price) < decimal(limit))) return null;
  const referenceOnly = !comparable || (terms.orderType === 'limit' && (!limit || !price));
  return {id,time:row.time,amount,unit:'USD',position,price,pricePerAtom,quantity,referenceOnly,recordId:row.recordId,
    proof:JSON.stringify([plan.venue,plan.account,plan.symbol,plan.side,plan.inputUnit,wanted,terms.orderType,limit,details])};
}

export function samePoolFill(a,b) {
  return !!a && !!b && ['id','time','amount','unit','position','price','pricePerAtom','quantity','referenceOnly','recordId','proof']
    .every(field=>a[field]===b[field]);
}

// A corrected import must not silently change the selected fill. Jupiter
// normalizes its total fee and borrowing separately in the imported ledger.
export function matchesPoolFill(plan,p,event) {
  const saved = plan.entryReferenceEvidence;
  if (saved && (saved.referenceOnly || saved.id !== plan.entryReference)) return false;
  if (plan.venue === 'jupiter' && (![event.reportedFee,event.fee,event.borrow].every(numeric) ||
      decimal(event.reportedFee) !== decimal(event.fee)+decimal(event.borrow))) return false;
  const row = plan.venue === 'gmtrade' ? event : {
    kind:event.type === 'usdFill' ? 'fill' : null,action:'Increase',side:p.side,symbol:p.symbol,
    txHash:event.id,positionId:p.positionId,time:event.time,size:event.sizeUsd,price:event.price,
    mint:p.marketMint,fee:event.reportedFee,borrowFee:event.borrow,pnl:event.gross,
  };
  if (plan.venue === 'gmtrade' && (event.position !== p.position || event.market !== p.market)) return false;
  const candidate = poolFillCandidate(plan,row);
  if (!candidate || candidate.referenceOnly || candidate.id !== plan.entryReference) return false;
  if (!saved) return !!plan.capture; // Only captured plans accept a typed ID.
  // RPC has no indexer row ID. The slot, trade ID and complete economics
  // are still compared in the proof, regardless of source.
  return samePoolFill(plan.venue === 'gmtrade' && p.historySource === 'rpc' ? {...saved,recordId:undefined} : saved,candidate);
}
