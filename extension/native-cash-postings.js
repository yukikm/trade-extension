import { needsPayment, paidFunding } from './gmtrade-funding-paid.js';
import { collateralTokens } from './gmtrade-tokens.js';
import { fundingReceipt } from './gmtrade-funding.js';
import { decimal, textAmount, UNIT } from './decimal.js';
import { GMTRADE_POOLS, gmtradeHistoryReason } from './gmtrade-settlement.js';

const scaleOf = value => (String(value).split('.')[1] ?? '').length;
const exact = value => typeof value === 'string' && /^-?\d{1,40}(?:\.\d{1,30})?$/.test(value);
const amount = (value, sign = 1n) => exact(value) ? textAmount(decimal(value) * sign) : null;
const postedTime = time => Number.isSafeInteger(time) && time >= 0 && time <= 8.64e15 ? time : null;
const usd = source => ({ kind:'reported', rate:'1', source });
const usdc = { kind:'fixed', rate:'1', source:'Phoenix USDC settlement · 1 USDC = 1 USD assumption' };
const missing = source => ({ kind:'missing', rate:null, source });

function nativeRow(position, event, kind, field, value, denomination, options = {}) {
  const signed = amount(value, options.sign);
  return { kind, field, sourceId:event.id, sourceType:position.venue, postedAt:postedTime(event.time),
    subMs:event.subMs ?? '', originalAmount:signed, usdAmount:signed, sourceAmount:value,
    currency:denomination, decimals:exact(value) ? scaleOf(value) : null,
    conversion:denomination === 'USD' ? usd(position.venue + ' USD receipt') : usdc,
    ...(signed == null && { reason:'amount_unknown' }), ...options.fields };
}

function agrees(values, target) {
  return exact(target) && values.every(exact) && values.reduce((sum, v) => sum + decimal(v), 0n) === decimal(target);
}

function jupiterRows(p) {
  const out = [], fills = p.events;
  const feesAgree = agrees(fills.map(e => e.fee), p.feesExact);
  const borrowAgrees = agrees(fills.map(e => e.borrow), p.borrowExact);
  const pnlAgrees = agrees(fills.filter(e => e.gross != null).map(e => e.gross), p.grossExact);
  for (const e of fills) {
    // Jupiter's fee receipt includes borrowFee even on collateral-only events.
    const feeVerified = exact(e.fee) && exact(e.borrow) && decimal(e.fee) >= 0n && decimal(e.borrow) >= 0n &&
      (e.reportedFee == null || (exact(e.reportedFee) && decimal(e.fee) + decimal(e.borrow) === decimal(e.reportedFee)));
    const fees = nativeRow(p,e,'tradeFee','fee - borrowFee',feeVerified && feesAgree ? e.fee : null,'USD',{sign:-1n});
    if (e.reportedFee != null) fees.sourceAmount = e.reportedFee;
    out.push(fees, nativeRow(p,e,'borrow','borrowFee',feeVerified && borrowAgrees ? e.borrow : null,'USD',{sign:-1n}));
    if (e.gross != null || ['部分決済','決済'].includes(e.action))
      out.push(nativeRow(p,e,'realized','pnl',pnlAgrees ? e.gross : null,'USD'));
  }
  return out;
}

function phoenixRows(p) {
  const out = [], fills = p.events;
  const feesAgree = agrees(fills.map(e => e.fee), p.feesExact);
  const realized = agrees(fills.map(e => e.reportedRealizedPnl), p.grossExact);
  const funding = agrees(fills.map(e => e.intervalFunding), amount(p.fundingExact, -1n));
  for (const [i,e] of fills.entries()) {
    const fee = feesAgree ? e.fee : null, coordinate = { slot:e.slot, chainOrder:e.id, part:p.nativeId };
    out.push(nativeRow(p,e,exact(fee) && decimal(fee) < 0n ? 'rebate' : 'tradeFee','fees',fee,'USDC',
      { sign:-1n, fields:coordinate }));
    if (realized && ['部分決済','決済'].includes(e.action))
      out.push(nativeRow(p,e,'realized','realizedPnl',e.reportedRealizedPnl,'USDC',{ fields:coordinate }));
    if (funding && decimal(e.intervalFunding) !== 0n)
      out.push(nativeRow(p,e,'funding','funding',e.intervalFunding,'USDC',{ fields:{...coordinate, postedAt:null,
        intervalStart:e.time, intervalEnd:fills[i+1]?.time ?? p.closedAt, reason:'posting_time_unknown' } }));
  }
  // Older verified snapshots retained settlement totals but discarded
  // per-fill P&L and funding. Preserve those totals without inventing dates.
  const summary = { id:p.nativeId };
  if (!realized) out.push(nativeRow(p,summary,'realized','position.realizedPnl',p.grossExact,'USDC',
    { fields:{reason:'posting_time_unknown'} }));
  if (!funding) out.push(nativeRow(p,summary,'funding','position.fundingPayment',amount(p.fundingExact,-1n),'USDC',
    { fields:{reason:'posting_time_unknown'} }));
  return out;
}

const gmFees = [
  ['order','tradeFee','feesOrderFeeForReceiverAmount + feesOrderFeeForPoolAmount'],
  ['liquidation','liquidation','feesLiquidationFeeAmount'],
  ['borrowing','borrow','feesTotalBorrowingFeeAmount'],
  ['funding','funding','feesFundingFeeAmount'],
];
const uint128 = raw => typeof raw === 'string' && /^\d{1,39}$/.test(raw) && BigInt(raw) < 2n ** 128n;
const gmUsdScale = UNIT / (10n ** 20n);

const poolCollateral = market => GMTRADE_POOLS.get(market)?.match(/\[([A-Z]+)-([A-Z]+)\]$/);
export function gmtradeCollateralMints(market) {
  return (poolCollateral(market)?.slice(1) ?? []).map(symbol => collateralTokens[symbol].mint);
}

export function gmtradeCashPostings(p, options) {
  const out = [], reason = gmtradeHistoryReason(p.events, p.historySource, options);
  const firstCollateral = p.events[0]?.fees?.order?.token;
  const collateralMatches = ['long','short'].includes(firstCollateral) && p.events.every(e =>
    gmFees.every(([key]) => e.fees?.[key]?.token === firstCollateral) &&
    (!e.feeOracle || e.feeOracle.token === firstCollateral));
  const collateral = poolCollateral(p.market);
  for (const e of p.events) {
    if (e.action === '部分決済' || e.action === '最終決済')
      out.push(nativeRow(p,e,'realized','pnlPnl',reason ? null : e.pnl,'USD',
        {fields:{ decimals:20, ...(reason && {reason}), slot:e.slot, chainOrder:e.id }}));
    const payment = paidFunding(e);
    const legs = gmFees.flatMap(([key,kind,field]) => {
      if (key !== 'funding' || !needsPayment(e) || !e.fundingPayment?.instruction || !payment.verified)
        return [[key,kind,field,e.fees?.[key],e.feeOracle]];
      return payment.legs.map((fee,i) => [key,kind,i ? 'paidInSecondaryOutputAmount' : 'paidInCollateralAmount',
        fee,{...e.claimOracles?.[fee.token],token:fee.token}]);
    });
    for (const [key,kind,field,fee,oracle] of legs) {
      const token = fee?.token;
      const currency = token === 'long' ? collateral?.[1] : token === 'short' ? collateral?.[2] : null;
      const tokenInfo = collateralTokens[currency], precision = tokenInfo?.decimals, raw = fee?.atoms;
      const paymentPending = key === 'funding' && !payment.verified;
      const verifiedAmount = !paymentPending && !reason && collateralMatches && uint128(raw) && precision != null;
      const originalAmount = verifiedAmount ? textAmount(-BigInt(raw) * UNIT / 10n ** BigInt(precision)) : null;
      const hasOracle = verifiedAmount && oracle?.token === token && uint128(oracle.min) && uint128(oracle.max) &&
        BigInt(oracle.min) > 0n && BigInt(oracle.min) <= BigInt(oracle.max);
      const valued = hasOracle && textAmount(BigInt(raw) * BigInt(oracle.min) * gmUsdScale) === fee.valueUsd;
      const zero = verifiedAmount && BigInt(raw) === 0n;
      const conversion = valued ? { kind:'observed', rate:textAmount(BigInt(oracle.min) * gmUsdScale * 10n ** BigInt(precision)),
        source:'GMTrade TradeEvent collateral minimum oracle · USD per atom × 10^mint decimals', market:p.market, time:e.time }
        : missing('GMTrade collateral oracle');
      out.push({kind,sourceType:'gmtrade',sourceId:e.id,field,postedAt:postedTime(e.time),slot:e.slot, chainOrder:e.id,
        currency:currency || 'unknown', mint:tokenInfo?.mint ?? null, decimals:precision ?? null, sourceAmount:raw, sourceUnit:'atoms',
        originalAmount, usdAmount:valued ? amount(fee.valueUsd,-1n) : zero ? '0' : null, conversion,
        ...(!valued && !zero && {reason:reason || (paymentPending ? 'funding_payment_unverified' : !collateralMatches ? 'collateral' : 'unconverted')})});
    }
    for (const [key,branch,index] of [['claimLong','Long',1],['claimShort','Short',2]]) {
      const raw = e.fees?.[key]?.atoms;
      if (raw === '0') continue;
      const currency = collateral?.[index], tokenInfo = collateralTokens[currency];
      const receipt = !reason && fundingReceipt(e,index === 1 ? 'long' : 'short');
      if (receipt) {
        const factor = 10n ** BigInt(receipt.decimals);
        out.push({kind:'funding',sourceType:'gmtrade',sourceId:receipt.id,field:'CloseOrderV2.TransferChecked',
          postedAt:receipt.time, observedAt:e.time, slot:receipt.slot, chainOrder:receipt.id, currency, mint:receipt.mint,
          decimals:receipt.decimals, sourceAmount:raw, sourceUnit:'atoms',
          originalAmount:textAmount(BigInt(raw) * UNIT / factor), usdAmount:receipt.usd,
          conversion:receipt.usd == null ? missing('GMTrade receipt-time oracle') : {
            kind:'observed', rate:textAmount(BigInt(receipt.oracleMin) * gmUsdScale * factor),
            source:'GMTrade same-transaction TradeEvent minimum oracle', market:p.market, time:receipt.time },
          ...(receipt.usd == null && {reason:'unconverted'})});
        continue;
      }
      out.push({kind:'funding',sourceType:'gmtrade',sourceId:e.id,field:'feesClaimableFundingFee' + branch + 'TokenAmount',
        postedAt:null, observedAt:postedTime(e.time), currency:currency || 'unknown', mint:tokenInfo?.mint ?? null, decimals:tokenInfo?.decimals ?? null,
        sourceAmount:raw ?? null, sourceUnit:'claimable atoms', originalAmount:null, usdAmount:null,
        conversion:missing('GMTrade funding claim receipt'), reason:'unverified_claim'});
    }
  }
  return out;
}

export function nativeCashPostings(position) {
  if (!position?.native || !Array.isArray(position.events)) return [];
  switch (position.venue) {
    case 'phoenix': return phoenixRows(position);
    case 'jupiter': return jupiterRows(position);
    case 'gmtrade': return gmtradeCashPostings(position);
    default: return [];
  }
}
