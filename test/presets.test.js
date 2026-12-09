import test from 'node:test';
import assert from 'node:assert/strict';
import { presetDraft, savePreset, livePresetProvenance } from '../extension/presets.js';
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

test('類似局面は入口条件だけを保存し、従来の変動幅ルールと区別する', () => {
  const similar = { ...draft, signalMode: 'similar' };
  assert.deepEqual(presetDraft({ ...similar, thresholdPct: NaN, reference: { move: -1 } }),
    { ...similar, exitMode: 'time' });
  assert.deepEqual(presetDraft({ ...draft, signalMode: 'threshold' }), presetDraft(draft));
  assert.throws(() => presetDraft({ ...draft, signalMode: 'unknown' }));
  const id = JSON.stringify(['bulk', 'live', 'test', 1]);
  const provenance = (saved, current) => livePresetProvenance(
    { venue: 'bulk', mode: 'live', name: 'test', version: 1, id, draft: saved },
    'bulk', id, { ...current, exitMode: 'time' }
  );
  assert.equal(provenance(similar, draft), null);
  assert.equal(provenance(draft, similar), null);
  assert.equal(provenance(similar, similar).conditions.signalMode, 'similar');
  assert.equal(provenance(draft, { ...draft, signalMode: 'threshold' }).id, id);
});
