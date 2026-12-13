import { isMarketSymbol } from './markets.js';
import { poolLabels, reviewMarkets } from './review-markets.js';
import { tr } from './i18n.js';

// Older snapshots store system messages as text. Keep both renderings beside
// their producers so only complete, recognized labels can be localized.
export const quoteLabels = {
  manual: ['パネルで指定した想定価格', 'Manual entry price'],
  limit: ['注文画面の指値欄', 'Exchange limit price field'],
  bulk: ['BULK 公開ticker・最終約定値', 'BULK public ticker · last trade'],
  phoenix: ['Phoenix Perp 公開約定履歴・最終約定値', 'Phoenix Perp public trades · last trade'],
  pacifica: ['Pacifica 公開約定履歴・最終約定値', 'Pacifica public trades · last trade'],
  gmtrade: ['GMTrade SOL/USD オラクル参照価格（上下限の中間値）', 'GMTrade SOL/USD oracle reference price (midpoint)'],
};

export const candleLabels = {
  jupiter: ['Jupiter Perps · Pyth SOL/USD オラクル価格足', 'Jupiter Perps · Pyth SOL/USD oracle candles'],
  gmtrade: ['GMTrade · SOL/USD チャート参照価格足（出来高なし）', 'GMTrade · SOL/USD chart reference candles (no volume)'],
  trade: [' · SOL 無期限先物約定足', ' · SOL perpetual trade candles'],
  close: ['・5分足終値', ' · 5-minute close'],
};

export const dailyLabels = {
  sample:['同一局面・両サイズの約定、決済、費用を照合できる独立評価が必要です。',
    'Independent matched fills, settlements and fees for both sizes are required.'],
  carry:['決済時に新たに計上される借入料・資金調達と既計上分を区別できません。',
    'Borrowing and funding newly posted at close cannot be distinguished from amounts already booked.'],
  fx:['決済時のUSDCからUSDへの換算レートが不明です。','The USDC to USD conversion rate at settlement is unverified.'],
  fixed:['元通貨の受払を固定レートの仮定でUSD表示。','Original receipts shown in USD using an assumed fixed rate.'],
  settled:['USDCの受払を決済時点ごとのレートでUSD換算しました。','USDC receipts converted to USD at each settlement.'],
  scope:['日次額と注文の口座・サブ口座が一致しません。','Daily P&L and order account or subaccount differ.'],
  incomplete:['注文で新たに確定する損益・費用または下位平均が不明です。','The incremental realized P&L, fees or downside sample is unverified.'],
};

export const planNotes = {
  phoenix: [
    'Phoenixの決済通貨はUSDCです。1 USDC＝1 USDと仮定した試算です。',
    'Phoenix settles in USDC. Estimates assume 1 USDC = 1 USD.',
  ],
  midnight: ['保有期限が翌日のため保留', 'Unavailable because the holding period crosses midnight'],
  noCases: ['評価できる過去の局面がないため保留', 'No historical setups to evaluate'],
  load: ['公開市場の履歴を取得してください。', 'Load public market history first.'],
  stale: ['履歴の対象期間が古いため再取得してください。', 'The historical period is stale. Refresh the data.'],
  noOverlap: ['現物と先物の同時刻の足を取得できません。', 'Could not get spot and perp candles for the same time.'],
};

export const replayNotes = {
  reference: [
    '基準の現物5分足と直前12本の出来高を照合できません。中央値が0のときも類似局面は判定できません。',
    'The reference spot candle or its 12 preceding volumes are missing, or their median is zero.',
  ],
  history: [
    '過去の現物5分足または出来高が不足し、基準足と比較できる局面がありません。',
    'There are too few historical spot candles or volume records to compare with the reference.',
  ],
  unmatched: [
    '判定できた履歴に、騰落方向と出来高の区分が一致する過去の局面がありません。',
    'No past setup matched both the price direction and the volume range.',
  ],
  pending: [
    '一致した局面はすべて未決済か、出口・約定の条件を確認できません。',
    'All matches are still open or have unverified exits or fills.',
  ],
  estimate: [
    '板・清算とサイズ別の執行を検証できず、表示基準も未校正のため参考試算です。',
    'Illustrative only. Order book depth, liquidation and execution by size are unverified. The estimate has not been calibrated.',
  ],
  oracle: [
    'オラクルの参照価格で全数量が約定すると仮定しています。取引高・実約定価格は未確認です。',
    'Assumes a full fill at the oracle price. Trading volume and actual fills are unverified.',
  ],
  split: ['期間を分けた評価に十分な履歴がありません。', 'Too little history to evaluate the two periods separately.'],
  price: ['執行価格または出来高が不明な局面があります。', 'Execution price or volume is missing for some setups.'],
};

export const marketNotes = {
  network: [
    ' の市場データを取得できません。接続を確認して再試行してください。',
    ' market data unavailable. Check your connection and try again.',
  ],
  format: [' の価格足の形式を確認できません。', ' candle format is invalid.'],
  empty: [' に対象期間の確定した5分足がありません。', ' has no closed 5-minute candles for this period.'],
};

export function marketHttpNote(status) {
  return [
    ` の市場APIが HTTP ${status} を返しました。` + (status === 429 ? ' 時間を空けて再試行してください。' : ''),
    ` market API returned HTTP ${status}.` + (status === 429 ? ' Wait a moment and try again.' : ''),
  ];
}

const tradeVenues = ['BULK', 'Pacifica', 'Phoenix Perp'];
const marketSources = [
  ...Object.keys(reviewMarkets).map(symbol => poolLabels(symbol)),
  ...[...tradeVenues, 'Jupiter Perps', 'GMTrade', 'CoinGecko'].map(name => [name, name]),
];
const entrySources = symbol => [
  ...Object.values(quoteLabels),
  ...[
    ...tradeVenues.map(name => candleLabels.trade.map(suffix => name + suffix)),
    candleLabels.jupiter, candleLabels.gmtrade,
  ].map(source => source.map((name, i) => name + candleLabels.close[i])),
].map(pair => pair.map(label => label.replace('SOL', symbol)));

function knownLabel(value, pairs) {
  const match = pairs.find(pair => pair.includes(value));
  return match ? tr(...match) : value;
}

// A replay may report several issues in one string. Match whole messages and
// require a complete parse, so unrecognized notes survive verbatim.
function historyLabel(value, symbol) {
  for (const names of [poolLabels(symbol), ...marketSources]) {
    const source = names.find(name => value.startsWith(name + ' '));
    if (!source) continue;
    const note = value.slice(source.length);
    const status = note.match(/ HTTP (\d{3})/)?.[1];
    const labels = status ? [marketHttpNote(Number(status))] : Object.values(marketNotes);
    const match = labels.find(pair => pair.includes(note));
    return match ? tr(...names) + tr(...match) : value;
  }
  const parts = [];
  let rest = value;
  for (const pair of Object.values(replayNotes)) {
    if (pair.includes(rest)) return [...parts, tr(...pair)].join(' ');
    const prefix = pair.find(text => rest.startsWith(text + ' '));
    if (prefix) {
      parts.push(tr(...pair));
      rest = rest.slice(prefix.length + 1);
    }
  }
  return knownLabel(value, [planNotes.load, planNotes.stale, planNotes.noOverlap]);
}

// Both Saved plans and Trade review use this view. The persisted plan, user
// names, original evidence and every numerical value remain untouched.
export function planForDisplay(plan) {
  const view = { ...plan };
  const symbol = isMarketSymbol(plan.symbol) ? plan.symbol : 'SOL';
  if (plan.quote?.source) {
    view.quote = { ...plan.quote, source: knownLabel(plan.quote.source, entrySources(symbol)) };
  }
  if (plan.dailyProjection) {
    const daily = {...plan.dailyProjection};
    const pairs = [...Object.values(dailyLabels),planNotes.midnight,planNotes.noCases];
    for (const field of ['reason','currentReason','comparisonReason','valuationNote','projectionNote']) {
      if (!daily[field]) continue;
      // Generated reasons can contain distinct complete messages for each leg.
      for (const pair of pairs) for (const original of pair)
        daily[field] = daily[field].replaceAll(original,tr(...pair));
    }
    view.dailyProjection = daily;
  }
  if (typeof plan.historyReason === 'string' && plan.historyReason)
    view.historyReason = historyLabel(plan.historyReason, symbol);
  // Early Phoenix chart plans used the same conversion without storing a note.
  if (plan.venue === 'phoenix' && plan.mode === 'live' && !plan.usdAssumption)
    view.usdAssumption = tr(...planNotes.phoenix);
  else if (plan.usdAssumption)
    view.usdAssumption = knownLabel(plan.usdAssumption, [planNotes.phoenix]);
  return view;
}
