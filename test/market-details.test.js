import test from 'node:test';
import assert from 'node:assert/strict';
import { renderMarketDetails, commentaryInput } from '../extension/market-details.js';

const start = Date.UTC(2026, 11, 6, 0, 25);
const cutoff = start + 300000;
const context = {
  time: start,
  spotChangePct: 0.43,
  perpChangePct: 0.3,
  volumeRatio: 1.16,
  address: 'private',
};
const sim = { evaluated: 15, status: 'held', meanNetUsd: 14.5, caseId: 'private' };
const local = { selectedTime: start, context, sim, provider: 'local', data: { mode: 'live', symbol: 'SOL' } };

test('short review sends only public metrics in the preview, with explicit numeric units', () => {
  assert.deepEqual(commentaryInput(start, context, sim), {
    market: 'orca-sol-usdc',
    asOf: cutoff,
    metrics: {
      spotReturnPct: '0.43',
      perpReturnPct: '0.3',
      volumeVsMedianRatio: '1.16',
      baselineBarCount: 12,
      evaluatedCount: 15,
    },
  });
  assert.equal(commentaryInput(start, { ...context, time: start - 1 }, sim), null);
  assert.equal(commentaryInput(start, { time: start, volumeRatio: -1, spotChangePct: Infinity }, {}), null);
});

test('linked chart commentary uses the true interval start and its exact close', () => {
  const quarterHour = 15 * 60_000;
  const intervalStart = Math.floor(start / quarterHour) * quarterHour;
  const metrics = { ...context, time: intervalStart };
  assert.equal(commentaryInput(intervalStart, metrics, sim, quarterHour).asOf, intervalStart + quarterHour);
  assert.equal(commentaryInput(start, context, sim, quarterHour), null);
});

// Only the DOM methods used by this widget are needed to drive its asynchronous
// handlers. No browser extension APIs or live market/model requests are used.
function view() {
  const doc = {
    createElement(tag) {
      return {
        tag,
        ownerDocument: doc,
        children: [],
        textContent: '',
        setAttribute() {},
        append(...nodes) {
          this.children.push(...nodes);
        },
        replaceChildren(...nodes) {
          this.children = nodes;
        },
      };
    },
  };
  return doc.createElement('div');
}
function descendants(element) {
  return [element, ...element.children.flatMap(descendants)];
}
function button(root, text) {
  return descendants(root).find((node) => node.tag === 'button' && node.textContent === text);
}
function contents(root) {
  return descendants(root)
    .map((row) => row.textContent)
    .join(' ');
}

test('switching source cancels pending commentary, check box alone makes zero requests', async () => {
  const root = view();
  const calls = [];
  let resolve;
  const fetcher = (url, opts) => {
    calls.push([url, opts]);
    return new Promise((r) => {
      resolve = r;
    });
  };
  renderMarketDetails(root, { ...local, fetcher });
  const send = button(root, 'この内容で短評を取得');
  await send.onclick();
  const toggle = descendants(root).find((n) => n.tag === 'input');
  toggle.checked = true;
  toggle.onchange();
  assert.equal(calls.length, 0);
  const pending = send.onclick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0][0], 'http://127.0.0.1:8787/v1/commentaries');
  assert.deepEqual(JSON.parse(calls[0][1].body), commentaryInput(start, context, sim));
  renderMarketDetails(root, { ...local, provider: 'public', fetcher });
  assert.equal(calls[0][1].signal.aborted, true);
  resolve(Response.json({ text: '古い応答', evidence: ['spotReturnPct'] }));
  await pending;
  assert.equal(root.hidden, true);
  assert.equal(contents(root).includes('古い応答'), false);
});

test('disable-and-enable drops old commentary and unknown evidence fails closed', async () => {
  const root = view();
  const replies = [
    { text: '架空の応答', evidence: ['walletAddress'] },
    { text: '出来高は比較期間の中央値の1.16倍です。', evidence: ['volumeVsMedianRatio'] },
  ];
  renderMarketDetails(root, { ...local, fetcher: async () => Response.json(replies.shift()) });
  const toggle = descendants(root).find((n) => n.tag === 'input');
  toggle.checked = true;
  toggle.onchange();
  await button(root, 'この内容で短評を取得').onclick();
  assert.match(contents(root), /本文または指標/);
  assert.doesNotMatch(contents(root), /架空の応答/);
  await button(root, 'この内容で短評を取得').onclick();
  assert.match(contents(root), /出来高は比較期間/);
  toggle.checked = false;
  toggle.onchange();
  assert.doesNotMatch(contents(root), /出来高は比較期間/);
});

test('news request enforces both publication and revision cutoff and safe article links', async () => {
  const root = view();
  const row = {
    title: '確定時刻の公表',
    source: '提供元',
    url: 'https://example.org/a',
    publishedAt: cutoff,
    versionAvailableAt: cutoff,
  };
  const fetcher = async (href) => {
    const url = new URL(href);
    assert.equal(url.searchParams.get('to'), String(cutoff + 1));
    assert.equal(url.searchParams.get('from'), String(start));
    assert.equal(url.searchParams.get('knownThrough'), String(cutoff));
    return Response.json({
      market: 'orca-sol-usdc',
      knownThrough: cutoff,
      coverage: 'partial',
      freshness: 'fresh',
      data: [
        row,
        { ...row, title: '遅い記事', publishedAt: cutoff + 1 },
        { ...row, title: '後日訂正', versionAvailableAt: cutoff + 1 },
        { ...row, title: '無効URL', url: 'javascript:alert(1)' },
      ],
    });
  };
  renderMarketDetails(root, { ...local, fetcher });
  await button(root, '選択した5分間の公開記事を照会').onclick();
  assert.match(contents(root), /確定時刻の公表/);
  assert.match(contents(root), /収録範囲に欠損/);
  assert.doesNotMatch(contents(root), /遅い記事|後日訂正|無効URL/);
});

test('BTC and ETH local market panels use the selected asset in snapshots, news and opt-in commentary', async () => {
  for (const [symbol, market] of [['BTC', 'orca-cbbtc-usdc'], ['ETH', 'uniswap-weth-usdc']]) {
    const root = view(), calls = [];
    const fetcher = async (url, opts) => {
      calls.push(url);
      if (url.endsWith('/commentaries')) {
        assert.equal(JSON.parse(opts.body).market, market);
        return Response.json({ text: 'ok', evidence: ['spotReturnPct'] });
      }
      assert.ok(url.includes('/markets/' + market + '/'));
      return Response.json({ market, priceKind: 'coin_aggregate', knownThrough: cutoff,
        data: [{ kind: 'spot_price', value: '104', unit: 'USD', observedAt: start }] });
    };
    renderMarketDetails(root, { ...local, data: { mode: 'live', symbol }, fetcher });
    assert.equal(root.hidden, false);
    await button(root, '現在の現物市場を照会').onclick();
    await button(root, '選択した5分間の公開記事を照会').onclick();
    assert.match(contents(root), new RegExp(symbol + ' の集計現物価格'));
    assert.doesNotMatch(contents(root), /SOL|orca-sol-usdc|読み取れません/);
    const toggle = descendants(root).find(n => n.tag === 'input');
    toggle.checked = true;
    toggle.onchange();
    await button(root, 'この内容で短評を取得').onclick();
    assert.equal(calls.length, 3);
  }
  assert.equal(commentaryInput(start, context, sim, 300000, 'unknown'), null);
});
