// References the model and implementation checked by scripts/check-proofs.mjs.
(() => {
  const { tr } = globalThis.PerpAtlasI18n;
  const model = 'PositionCap v1 · 1f74b8ceb20b';
  const code = 'position-cap.js ad84f48ab50c · order-decision.js fb217c16c142';
  function summary() {
    return tr('モデルの前提下で証明済み · 片建てで保有と買い残・売り残の両端が上限内なら、整数刻みの部分・全量約定、取消、減量の順序によらず上限内です。新規と増量は毎回再判定。取引所の表示、入力と実際の約定は証明対象外です。',
      'Proved under model assumptions · In net mode, if both outstanding exposure bounds fit the cap, any sequence of whole-lot partial or full fills, cancellations and decreases preserves it. Check new or larger orders again. Exchange UI, inputs and actual execution are outside the proof.') +
      ' · ' + model + ' · ' + code;
  }
  globalThis.PerpAtlasPositionProof = Object.freeze({ summary, model, code });
})();
