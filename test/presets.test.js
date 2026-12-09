import test from 'node:test';
import assert from 'node:assert/strict';
import { presetDraft, savePreset } from '../extension/presets.js';
const draft = {
  side: 'short',
  notional: 1000,
  compareNotional: 500,
  holdMinutes: 30,
  thresholdPct: 0.5,
  feeBps: 3.5,
  slippageBps: 2,
  carryBpsPerHour: 0,
};

test('価格に依存しない再生条件だけを保存版にコピーする', () => {
  const saved = presetDraft({ ...draft, takeProfitPrice: 4, stopLossPrice: 1, account: 'sample' });
  assert.deepEqual(saved, { ...draft, exitMode: 'time' });
  assert.notEqual(saved, draft);
  assert.deepEqual(presetDraft({...draft, targetPct:4, stopPct:3}), {...draft, exitMode:'time', targetPct:4, stopPct:3});
  assert.deepEqual(presetDraft({ ...draft, exitMode: 'bracket', targetPct: 2, stopPct: 1 }), {
    ...draft,
    exitMode: 'bracket',
    targetPct: 2,
    stopPct: 1,
  });
  assert.throws(() => presetDraft({ ...draft, exitMode: 'bracket', targetPct: 2, stopPct: 0 }));
});

test('無効な入力を保存トランザクション前に拒否する', async () => {
  assert.throws(() => presetDraft({ ...draft, side: 'sell' }));
  assert.throws(() => presetDraft({ ...draft, holdMinutes: 1 }));
  assert.throws(() => presetDraft({ ...draft, feeBps: NaN }));
  await assert.rejects(savePreset({ venue: 'unknown', mode: 'demo', name: 'a', draft }));
  await assert.rejects(savePreset({ venue: 'bulk', mode: 'demo', name: '   ', draft }));
});
