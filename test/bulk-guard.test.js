import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installBulkGuardIdentity } from '../extension/bulk-guard.js';

const expected = '11111111111111111111111111111111';
function fixture(position = '1') {
  const buy = { isConnected: true, checkVisibility: () => true, form: null, innerText: 'Buy / Long', disabled: false };
  const sell = { ...buy, innerText: 'Sell / Short' };
  const onBuy = () => assert.fail('An observer must never execute a trading callback.');
  const onSell = () => assert.fail('An observer must never execute a trading callback.');
  const order = { onBuy, onSell, symbol: 'SOL-USD', baseSymbol: 'SOL', authenticated: true, isMobileView: false,
    isLoading: false, reduceOnly: false, tpslEnabled: false, size: '2', sizeUnit: 'BASE', availableMargin: '100',
    isBuyMarginInsufficient: false, isSellMarginInsufficient: false };
  const publicRisk = { owner: expected, positions: { 'SOL-USD': { quantity: Number(position) } } };
  const risk = { isolatedPro: false, accountRisk: publicRisk, crossAccountRisk: publicRisk };
  const modal = { instrumentId: 'SOL-USD', subaccountAddress: null, isOrderConfirmationOpen: false, pendingOrder: null };
  const root = { stateNode: {} };
  root.stateNode.current = root;
  const scope = { ...buy, closest: () => null, querySelectorAll: () => [buy, sell] };
  const riskFiber = { memoizedProps: {}, memoizedState: { memoizedState: [risk, []] },
    child: { memoizedProps: modal }, return: { stateNode: scope, return: root } };
  const tabs = { activeTab: 'market', tabs: [] };
  buy.__reactProps$test = { onClick: onBuy };
  sell.__reactProps$test = { onClick: onSell };
  buy.__reactFiber$test = { return: { memoizedProps: order, return: { memoizedProps: tabs, return: riskFiber } } };
  const target = new EventTarget(), channel = 'synthetic-channel';
  const location = { origin: 'https://app.bulk.trade', pathname: '/trade/SOL-USD', search: '', hash: '' };
  vm.runInNewContext('(' + installBulkGuardIdentity.toString() + ')(owner,channel,location.pathname,Date.now()+5000,net)', {
    document: { querySelectorAll: () => [scope] }, location, window: target, setTimeout: () => {},
    owner: expected, channel, net: position, CustomEvent,
  });
  const types = [];
  target.addEventListener('perp-atlas-bulk-wallet-' + channel + '-type', event => types.push(event.detail));
  function ask(side = 'long', quantity = '2') {
    return !target.dispatchEvent(new CustomEvent('perp-atlas-bulk-wallet-' + channel, {
      cancelable: true, detail: JSON.stringify({ quantity, side }),
    }));
  }
  return { ask, order, publicRisk, risk, modal, location, buy, sell, root, tabs, types };
}

test('BULK returns the active order type only with a verified ticket', () => {
  const s = fixture();
  s.ask();
  s.tabs.activeTab = 'limit';
  s.ask();
  s.ask('short');
  assert.deepEqual(s.types, ['market', 'limit']);
});

test('verified cross-margin master and native handlers permit pause of same-direction SOL entry only', () => {
  const s = fixture();
  assert.equal(s.ask(), true);
  assert.equal(s.ask('short'), false);
  assert.equal(s.ask('long', '0.01'), false);
  assert.equal(fixture('0').ask('short'), true);
  assert.equal(fixture('-2').ask('short'), true);
  assert.equal(fixture('-2').ask('long'), false);
});

test('BULK exclusion checks run synchronously against the current render', () => {
  for (const change of [
    (s) => { s.order.authenticated = false; }, (s) => { s.modal.subaccountAddress = expected; },
    (s) => { s.publicRisk.owner = 'another'; }, (s) => { s.publicRisk.positions['SOL-USD'].quantity = -2; },
    (s) => { s.order.reduceOnly = true; }, (s) => { s.order.tpslEnabled = true; },
    (s) => { s.order.sizeUnit = 'USD'; }, (s) => { s.order.availableMargin = '0'; },
    (s) => { s.modal.pendingOrder = {}; }, (s) => { s.risk.isolatedPro = true; },
    (s) => { s.tabs.activeTab = 'basket'; }, (s) => { s.buy.__reactProps$test.onClick = () => {}; },
    (s) => { s.root.stateNode.current = {}; }, (s) => { s.location.search = '?ghost=demo'; },
  ]) {
    const s = fixture();
    change(s);
    assert.equal(s.ask(), false);
  }
});
