import { tr } from './i18n.js';
import { decimal, numeric, positivePrice, textAmount } from './decimal.js';
import { gmtradeSymbol } from './gmtrade-settlement.js';

export const exitBasis = (venue, demo) =>
  !demo && ['jupiter', 'gmtrade'].includes(venue) ? 'oracle' : 'trade';

// A GMTrade trade result has a narrower cost basis than a wallet balance.
// Use it locally in exit comparisons, never write it back to the journal.
export function exitSettlement(p) {
  if (p.native && p.venue === 'gmtrade') {
    if (!['rpc', 'indexer'].includes(p.historySource) || p.tradeHoldReason ||
        gmtradeSymbol(p.market) !== p.symbol) return {};
    return { netExact: p.tradeNetExact, costExact: p.tradeCostExact };
  }
  return p;
}

export function oracleNote(venue) {
  return venue === 'jupiter' ? tr(
    'Jupiterの各入口のUSD元本に、約定価格からPyth参照価格までの騰落率を掛けます。入口手数料は借入料を除き、担保移動は再現しません。原資産数量や実際の約定可能価格を示すものではありません。',
    'Each Jupiter entry uses its USD size and the return from the fill price to the Pyth reference price. Entry fees exclude borrowing. Collateral transfers are omitted. No base quantity or executable price is inferred.'
  ) : tr(
    'GMTradeのSOLは約定数量と価格、BTC・ETHは各入口のUSD増加額と直前の確定5分足終値を使います。出口は参照価格です。実績は4費目控除後の取引純損益で、試算では入口の注文料だけを固定します。公開足は最新1,000本の範囲です。',
    'GMTrade uses filled size and price for SOL. BTC and ETH use each USD increase and the preceding closed 5-minute candle’s close. Exits use reference prices. Actual trade net deducts four charges. Only the entry order fee is fixed in the simulation. The public feed covers the latest 1,000 candles.'
  );
}

// Keep USD notionals separate from token quantities. Legacy SOL records
// include both a verified atomic scale and a per-token execution price.
// Other GMTrade markets expose per-atom quotes without a verified scale.
export function oracleEntries(p, fills, index) {
  const entries = [];
  for (const e of fills) {
    const { action, time } = e;
    if (p.venue === 'jupiter' && e.type === 'usdFill') {
      entries.push({ action, time, sizeUsd: e.sizeUsd, price: e.price, fee: e.fee });
    } else if (p.venue === 'gmtrade' && e.type === 'gmtrade') {
      const fee = e.fees?.order?.valueUsd;
      if (p.symbol === 'SOL') {
        entries.push({ action, time, quantity: e.quantitySol, price: e.executionUsd, fee });
      } else {
        if (![e.afterUsd, e.beforeUsd].every(numeric) || !Number.isSafeInteger(time)) return {};
        const sizeUsd = textAmount(decimal(e.afterUsd) - decimal(e.beforeUsd));
        const prior = time - time % 300_000 - 300_000;
        const price = index.get(prior)?.close;
        if (!positivePrice(price)) return {
          reason: tr('入口直前の確定5分足終値を確認できません。', 'Missing the closed 5-minute reference candle before entry.'),
          ...(!index.has(prior) && { missingExitBarAt: prior }),
        };
        entries.push({ action, time, sizeUsd, price, fee });
      }
    } else return {};
  }
  return { entries };
}
