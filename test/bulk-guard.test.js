import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { installBulkGuardIdentity } from '../extension/bulk-guard.js';

const expected = '11111111111111111111111111111111';
function fixture(position = '1', symbol = 'SOL', oppositeUntil = null, accountProbe = null) {
  const buy = { isConnected: true, checkVisibility: () => true, form: null, innerText: 'Buy / Long', disabled: false };
  const sell = { ...buy, innerText: 'Sell / Short' };
  const onBuy = () => assert.fail('An observer must never execute a trading callback.');
  const onSell = () => assert.fail('An observer must never execute a trading callback.');
  const instrument = symbol + '-USD';
  const order = { onBuy, onSell, symbol: instrument, baseSymbol: symbol, authenticated: true, isMobileView: false,
    isLoading: false, reduceOnly: false, tpslEnabled: false, size: '2', sizeUnit: 'BASE', availableMargin: '100',
    isBuyMarginInsufficient: false, isSellMarginInsufficient: false };
  const publicRisk = { owner: expected, positions: { [instrument]: { quantity: Number(position) } } };
  const risk = { isolatedPro: false, accountRisk: publicRisk, crossAccountRisk: publicRisk };
  const modal = { instrumentId: instrument, subaccountAddress: null, isOrderConfirmationOpen: false, pendingOrder: null };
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
  const location = { origin: 'https://app.bulk.trade', pathname: '/trade/' + instrument, search: '', hash: '' };
  vm.runInNewContext('(' + installBulkGuardIdentity.toString() + ')(owner,channel,location.pathname,Date.now()+5000,net,symbol,accountProbe,oppositeUntil)', {
    document: { querySelectorAll: () => [scope] }, location, window: target, setTimeout: () => {},
    owner: expected, channel, net: position, symbol, accountProbe, oppositeUntil, CustomEvent,
  });
  const types = [];
  target.addEventListener('perp-atlas-bulk-wallet-' + channel + '-type', event => types.push(event.detail));
  function ask(side = 'long', quantity = '2', preview) {
    return !target.dispatchEvent(new CustomEvent('perp-atlas-bulk-wallet-' + channel, {
      cancelable: true, detail: JSON.stringify({ quantity, side, preview }),
    }));
  }
  const market = () => !target.dispatchEvent(new CustomEvent('perp-atlas-bulk-wallet-' + channel, {
    detail:'assessment-market',cancelable:true,
  }));
  return { ask, market, order, publicRisk, risk, modal, location, buy, sell, root, tabs, types };
}

test('BULK requires the current ticket, modal and position all to match the selected market', () => {
  for (const symbol of ['BTC','ETH','DOGE','1000PEPE','MARKET-NEW']) {
    const s = fixture('1',symbol);
    s.publicRisk.positions['SOL-USD'] = { quantity:-1 };
    assert.equal(s.ask(),true);
    assert.equal(s.ask('short'),false);
    s.modal.instrumentId = 'SOL-USD';
    assert.equal(s.ask(),false);
    s.modal.instrumentId = symbol + '-USD';
    s.order.baseSymbol = 'SOL';
    assert.equal(s.ask(),false);
    s.order.baseSymbol = symbol;
    s.location.pathname = '/trade/SOL-USD';
    assert.equal(s.ask(),false);
  }
  assert.equal(fixture('1','DOGE-USD').ask(),false);
});

test('BULK returns the active order type only with a verified ticket', () => {
  const s = fixture();
  assert.equal(s.ask('long', '2', true), true);
  assert.equal(s.ask('short', '2', true), false);
  assert.deepEqual(s.types, [], 'status previews are not order clicks');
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

test('opposite BULK actions require both an active market rule and exact native render', () => {
  const live = fixture('2','SOL',Date.now()+5000);
  live.order.size = '3';
  assert.equal(live.ask('short','3'),true);
  live.order.reduceOnly = true;
  assert.equal(live.ask('short','3'),false);
  const expired = fixture('2','SOL',Date.now()-1);
  expired.order.size = '3';
  assert.equal(expired.ask('short','3'),false);
  const rounded = fixture('2.000000000000000001','SOL',Date.now()+5000);
  rounded.order.size = '3';
  assert.equal(rounded.ask('short','3'),false);
});

test('the opted-in BULK account observation scopes its read-only market type to the verified ticket',()=>{
  const s=fixture('0','SOL',null,'watch');
  assert.equal(s.market(),true);
  s.tabs.activeTab='limit';
  assert.equal(s.market(),false);
  s.tabs.activeTab='market';
  s.modal.instrumentId='BTC-USD';
  assert.equal(s.market(),false);
  assert.deepEqual(s.types,[]);
});
