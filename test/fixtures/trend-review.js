import '../../extension/history-market.js';
import '../../extension/trade-trends.js';

export const { stats, points } = globalThis.PerpAtlasTradeTrends.summarize(
  Array.from({length:8}, (_, i) => ({ kind:'close', time:Date.UTC(2025, 0, 3, 10) + i * 300_000 + 12_345,
    side:i % 2 ? 'long' : 'short', pnl:i % 2 ? 123.75 : -93.25 })), { source:'auto', symbol:'SOL' });

export const trendInput = { version:1, locale:'en', stats };
export const trendOutput = {
  summary:'The 8 exits differed by direction.',
  strengths:'The long exits had 4 wins in 4 observations before costs.',
  weaknesses:'The short exits had 4 losses in 4 observations, though the sample is small.',
  next:'How do the entry conditions compare between the two directions?',
};
export const trendJapanese = {
  summary:'8件の決済で方向ごとに差が出ました。',
  strengths:'ロングは4件とも費用前でプラスでした。',
  weaknesses:'ショートの4件はすべて費用前でマイナスでしたが、標本は少数です。',
  next:'次回はロングとショートで新規時の値動きにどんな違いがあったかを比べると、判断を振り返りやすくなります。',
};
