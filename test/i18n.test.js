import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { pickChartBar } from '../extension/live-chart.js';

const source = readFileSync(new URL('../extension/i18n-core.js', import.meta.url), 'utf8');
const key = 'perp-atlas/language';

async function load(ui, saved, worker = false, extensionLocale) {
  let listener, writes = [], reads = 0;
  const context = {
    chrome: {
      runtime: { id: 'test' },
      i18n: { getUILanguage: () => ui, getMessage: name => name === '@@ui_locale' ? extensionLocale : '' },
      storage: {
        onChanged: { addListener: callback => { listener = callback; } },
        local: {
          get: async name => {
            assert.equal(name, key);
            if (saved instanceof Error) throw saved;
            return { [name]: saved };
          },
          set: async record => { writes.push(...Object.entries(record)); },
        },
      },
    },
    location: { protocol: 'https:', hostname: 'app.bulk.trade' },
    get localStorage() { reads++; throw Error('Website storage must not be accessed'); },
  };
  if (!worker) context.document = {};
  runInNewContext(source, context);
  await context.PerpAtlasI18n.ready;
  assert.equal(reads, 0);
  return { ui: context.PerpAtlasI18n, listener, writes };
}

test('Chrome UI language defaults to English outside Japanese, with safe fallback on storage failure', async () => {
  for (const [locale, expected] of [['ja-JP', 'ja'], ['ja', 'ja'], ['fr-FR', 'en'], ['en-US', 'en']]) {
    for (const saved of [undefined, 'unknown', new Error('unavailable')]) {
      const { ui } = await load(locale, saved);
      assert.equal(ui.language, expected);
      assert.equal(ui.tr('ja', 'en'), expected);
    }
  }
});

test('the panel and worker agree when a trading tab overrides the browser language', async () => {
  const panel = await load('en-US', undefined, false, 'ja_JP');
  const worker = await load('ja', undefined, true, 'ja_JP');
  assert.equal(panel.ui.language, 'ja');
  assert.equal(panel.ui.language, worker.ui.language);
  assert.equal((await load('ja', undefined, false, 'en')).ui.language, 'en');
  assert.equal((await load('en-US', 'en', false, 'ja')).ui.language, 'en');
});

test('the extension saves only supported preferences and keeps open forms stable', async () => {
  const { ui, listener, writes } = await load('ja-JP', 'en');
  assert.equal(ui.language, 'en');
  assert.equal(listener, undefined);
  await assert.rejects(ui.save('unknown'), /Unsupported language/);
  await ui.save('ja');
  assert.deepEqual(writes, [[key, 'ja']]);
  assert.equal(ui.language, 'en');
});

test('the running worker follows changes and removal of the local language setting', async () => {
  const { ui, listener } = await load('ja', undefined, true);
  const change = { [key]: { newValue: 'en' } };
  listener(change, 'sync');
  assert.equal(ui.language, 'ja');
  listener(change, 'local');
  assert.equal(ui.language, 'en');
  listener({ [key]: {} }, 'local');
  assert.equal(ui.language, 'ja');
});

test('injected chart picker works in both languages with no module bindings', async () => {
  const isolated = runInNewContext('(' + pickChartBar.toString() + ')', {
    document: { querySelectorAll: () => [] },
  });
  assert.match((await isolated('/', 'en')).error, /Display one exchange chart/);
  assert.match((await isolated('/', 'ja')).error, /取引所チャート/);
});
