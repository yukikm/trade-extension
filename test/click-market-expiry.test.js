import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';

test('Market binds its three sections to the selected time and ignores late responses after switching tickers', async () => {
  const source = readFileSync(new URL('../extension/click-market-ui.js', import.meta.url), 'utf8');
  const requests = [], mounted = [];
  const scope = { PerpAtlasI18n:{tr:(_, en) => en}, PerpAtlasFundamentals:{mount:(_, options) => mounted.push(options)} };
  vm.runInNewContext(source, scope);
  const end = Date.UTC(2026, 0, 2);
  const render = scope.PerpAtlasMarket.create({ note:String, button:String, venue:'bulk',
    send:async (op, request) => {
      assert.equal(op, 'live-click-market');
      assert.equal(request.brief, true);
      return new Promise(resolve => requests.push(resolve));
    } });
  const block = { replaceChildren(...nodes) { this.nodes = nodes; } };
  let active = true;
  const stale = render(block, {symbol:'SOL'}, () => active);
  active = false;
  const current = render(block, {symbol:'ETH'}, () => true);
  requests[1]({overview:{end, asOf:end + 5000, fundamentalsToken:'new'}});
  await current;
  requests[0]({overview:{end, asOf:end + 1000, fundamentalsToken:'old'}});
  await stale;
  assert.equal(mounted.length, 1);
  assert.equal(mounted[0].auto, true);
  assert.deepEqual({...mounted[0].context}, {kind:'overview', venue:'bulk', asset:'ETH', end,
    time:end + 5000, start:end - 300000, minutes:5, token:'new'});
  const retry = mounted[0].refresh();
  requests[2]({overview:{end, quote:{price:105, validUntil:end - 1}}});
  await retry;
  assert.equal(mounted.length, 1);
  assert.deepEqual(block.nodes, ['Could not verify the market and time.', 'Refresh']);
});
