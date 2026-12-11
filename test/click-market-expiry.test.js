import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('a displayed quote becomes timestamped reference data at expiry or immediately on tab resume', async () => {
  const source = readFileSync(new URL('../extension/click-market-ui.js', import.meta.url), 'utf8');
  for (const wake of ['timer', 'visibilitychange', 'pageshow']) {
    const page = new EventTarget();
    page.defaultView = new EventTarget();
    let now = Date.UTC(2026, 0, 2), callback;
    const scope = { PerpAtlasI18n: { tr: (_, en) => en }, Date: class extends Date { static now() { return now; } },
      setTimeout: (fn, ms) => { assert.equal(ms, 1000); callback = fn; return 1; }, clearTimeout() {} };
    vm.runInNewContext(source, scope);
    const el = (tag, _cls, ...children) => ({ tag, children, ownerDocument: page, isConnected: true,
      append(...nodes) { this.children.push(...nodes); }, replaceChildren(...nodes) { this.children = nodes; } });
    const quote = { price: 105, observedAt: now - 10_000, fetchedAt: now, validUntil: now + 1000,
      source: 'Public ticker', priceKind: 'last-trade' };
    const note = text => el('p', '', text), pair = (label, value) => el('p', '', label, value);
    const render = scope.PerpAtlasMarket.create({ el, note, pair, button: note, number: String, venue: 'bulk',
      send: async () => ({ overview: { quote, spotSource: 'pool', end: now, rows: [] } }) });
    const root = el('div', '');
    await render(root, { symbol: 'SOL' }, () => true);
    const flatten = node => typeof node === 'string' ? node : node.children.map(flatten).join(' ');
    const contents = () => flatten(root.children.find(n => n.id === 'market-quote'));
    assert.match(contents(), /Last trade 105 USD/);
    now += 1000;
    if (wake === 'timer') callback();
    else (wake === 'pageshow' ? page.defaultView : page).dispatchEvent(new Event(wake));
    assert.doesNotMatch(contents(), /Last trade|Latest quoted price/);
    assert.match(contents(), /Previous quote \(reference only\) 105 USD · 2026-01-02 00:00:00 UTC/);
  }
});
