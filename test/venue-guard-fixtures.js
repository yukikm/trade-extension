// Entirely synthetic account, two complete losing positions and no open SOL.
export const account = '1'.repeat(32);
export function guardFixtures(now) {
  const closed = Math.floor(now / 1000) * 1000 - 10000;
  const openedAt = new Date(closed - 300000).toISOString(), closedAt = new Date(closed).toISOString();
  const key = slot => ({slot, slotIndex:2, eventIndex:0});
  const summary = {
    userPubkey:account, traderPdaIndex:0, subaccountIndex:0, positionId:'fixture', marketSymbol:'SOL',
    side:'long', status:'closed', complete:true, openedAt, closedAt, openKey:key(1), closeKey:key(2),
    entrySize:'1', exitSize:'1', avgEntryPrice:'100', avgExitPrice:'98', fees:'0.2',
    fundingPayment:'0', realizedPnl:'-2', netPnl:'-2.2',
  };
  const fills = [
    {...key(1), timestamp:openedAt, action:'open', size:'1', price:'100', sizeAfter:'1', fees:'0.1', funding:'0', realizedPnl:'0'},
    {...key(2), timestamp:closedAt, action:'close', size:'1', price:'98', sizeAfter:'0', fees:'0.1', funding:'0', realizedPnl:'-2'},
  ];
  const state = { authority:account, traderPdaIndex:0, slot:123, slotIndex:0, snapshot:{
    version:1, capabilities:{state:'active'}, subaccounts:[{
      subaccountIndex:0, positions:[], orders:[], splines:[], triggers:[],
    }],
  } };
  const event = (entry, slot, pnl) => ({
    user:account, position:account, order:account, store:'8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF',
    marketToken:'6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc',
    id:String(slot).padStart(12,'0') + '-Abcde-000001-000000-000001', slot:String(slot),
    ts:entry ? openedAt : closedAt, flags:entry ? '5' : '1', tradeId:String(slot), beforeTradeId:String(slot - 1),
    afterTradeId:String(slot), beforeSizeInTokens:entry ? '0' : '1000000000', afterSizeInTokens:entry ? '1000000000' : '0',
    beforeSizeInUsd:entry ? '0' : '10000000000000000000000', afterSizeInUsd:entry ? '10000000000000000000000' : '0',
    executionPrice:entry ? '10000000000000' : '9800000000000', pnlPnl:pnl, pnlUncappedPnl:pnl,
    priceImpactValue:'0', priceImpactDiff:'0', pricesLongMin:'100000000000000', pricesLongMax:'100000000000000',
    pricesShortMin:'100000000000000', pricesShortMax:'100000000000000',
    feesOrderFeeForReceiverAmount:'100000', feesOrderFeeForPoolAmount:'0', feesLiquidationFeeAmount:'0',
    feesLiquidationFeeForReceiverAmount:'0', feesTotalBorrowingFeeAmount:'0', feesBorrowingFeeForReceiverAmount:'0',
    feesFundingFeeAmount:'0', feesClaimableFundingFeeLongTokenAmount:'0', feesClaimableFundingFeeShortTokenAmount:'0',
  });
  const tradeEvents = [event(false,2,'-200000000000000000001'),event(true,1,'0')];
  return {state, summary, fills, tradeEvents, closed};
}
