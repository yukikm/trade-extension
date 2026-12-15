import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';

const source = readFileSync(new URL('../extension/order-history-preview.js', import.meta.url), 'utf8');
function preview(language) {
  const document = {
    createElement(tag) {
      return {
        tag, children: [], textContent: '',
        append(...nodes) { this.children.push(...nodes); },
        replaceChildren(...nodes) { this.children = nodes; },
        setAttribute(key, value) { this[key] = value; },
      };
    },
  };
  const scope = { document, PerpAtlasI18n: { tr: (ja, en) => language === 'ja' ? ja : en } };
  runInNewContext(source, scope);
  const container = document.createElement('section');
  const flatten = node => [node, ...node.children.flatMap(flatten)];
  return estimate => {
    scope.PerpAtlasOrderHistory.render(container, estimate);
    const nodes = flatten(container);
    return { text: nodes.map(n => n.textContent).join(''), figures: nodes.filter(n => n.tag === 'b') };
  };
}

test('personal match figures stay out of page text and disappear when the next estimate has no data', () => {
  const render = preview('ja');
  const result = render({ similar: {
    count: 3, wins: 1, mean: '-<$0.01', eligible: 8, available: 5, matched: 4,
  } });
  assert.deepEqual(result.figures.map(n => n['aria-label']), ['3件', '33.3%', '-<$0.01']);
  assert.ok(result.figures.every(n => n.className === 'private-amount' && n.role === 'img'));
  assert.doesNotMatch(result.text, /3件|33\.3|0\.01/);
  assert.match(result.text, /当時の数量.*未確認/);
  const empty = render({ similarEvidenceState: 'ambiguous' });
  assert.equal(empty.figures.length, 0);
  assert.match(empty.text, /複数の口座/);
});

test('the simulator distinguishes unavailable data, incomplete costs and no matches', () => {
  const render = preview('en');
  assert.match(render({ results: null }).text, /Market data/);
  assert.match(render({ results: {}, similarEvidenceState: 'unavailable' }).text, /imported trades/);
  assert.match(render({ similar: { count: 0, matched: 1 } }).text, /unverified P&L/);
  assert.match(render({ similar: { count: 0, matched: 0, eligible: 5, available: 5 } }).text, /No recent closes/);
  assert.match(render({ similar: { count: 1, wins: 1, mean: '+$9.81', tradeOnly: true } }).text, /Trade P&L only/);
});
