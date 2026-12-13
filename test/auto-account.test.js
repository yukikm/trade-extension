import { test } from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { readFileSync } from 'node:fs';
import { readAutoAccount } from '../extension/auto-account.js';
import { installBulkGuardIdentity } from '../extension/bulk-guard.js';
import { installJupiterGuardIdentity } from '../extension/jupiter-guard-identity.js';
import { installVenueGuardIdentity } from '../extension/venue-guard-identity.js';
import { contextFromUrl } from '../extension/venue-context.js';
import { base58 } from '../extension/solana-base58.js';

const bytes = Uint8Array.from({ length: 32 }, (_, i) => i);
const owner = base58(bytes);
const other = '1'.repeat(32);
const sender = { tab: { id: 123 }, documentId: 'original', frameId: 0 };
const visible = {
  isConnected: true, checkVisibility: () => true, getClientRects: () => [1],
  closest: () => null, matches: () => false,
};
function rootFiber() {
  const node = { stateNode: {} };
  node.stateNode.current = node;
  return node;
}

// Run the actual serialized probes without access to extension or wallet APIs.
function screen(t, path, querySelectorAll) {
  const url = new URL('https://' + path);
  const context = contextFromUrl(url);
  const page = { location: url, document: { querySelectorAll }, id: sender.documentId };
  const calls = [];
  globalThis.chrome = { scripting: { executeScript({ target, world, func, args }) {
    calls.push({ target, world });
    const result = vm.runInNewContext('(' + func.toString() + ')(...args)', { ...page, args });
    return [{ result, documentId: page.id }];
  } } };
  t.after(() => { delete globalThis.chrome; });
  const read = (from = sender, symbol = globalThis.PerpAtlasHistoryMarket.fromUrl(url)) =>
    readAutoAccount(from, url, { ...context, symbol });
  return { page, calls, url, read };
}

test('A history label never authorizes a guard check or watch for a different market', () => {
  for (const [func, path, extra] of [
    [installBulkGuardIdentity, 'app.bulk.trade/trade/DOGE-USD', [null]],
    [installJupiterGuardIdentity, 'jup.ag/perps/short/USDC-DOGE', []],
    [installVenueGuardIdentity, 'www.phoenix.trade/DOGE', ['phoenix', 0, 0]],
    [installVenueGuardIdentity, 'gmtrade.xyz/trade/DOGE-USD', ['gmtrade', 0, 0]],
  ]) {
    const location = new URL('https://' + path);
    for (const mode of [undefined, 'check', 'watch']) {
      const args = [owner, crypto.randomUUID(), location.pathname, Date.now() + 5000, ...extra, 'DOGE2', mode];
      // Rejection must precede any DOM inspection or listener registration.
      assert.equal(vm.runInNewContext('(' + func.toString() + ')(...args)', { location, args }), false);
    }
  }
});

test('Pacifica uses only the unique active account in the same order document', async t => {
  const button = { ...visible, title: owner, parentElement: { classList: { contains: () => true } } };
  const candidates = [button];
  const { page, calls, read, url } = screen(t, 'app.pacifica.fi/trade/SOL',
    selector => selector.includes('Switch account') ? candidates : []);
  page.PerpAtlasOrderDecision = globalThis.PerpAtlasOrderDecision;
  page.PerpAtlasAccountSnapshot = { ticketMarketMatches: (venue, symbol) => venue === 'pacifica' && symbol === 'SOL' };
  vm.runInNewContext(readFileSync(new URL('../extension/live-guard-ui.js', import.meta.url), 'utf8'), page);
  assert.equal(await read(), owner);
  assert.deepEqual(calls[0], { target: { tabId: 123, documentIds: ['original'] }, world: 'ISOLATED' });
  candidates.push(button);
  assert.equal(await read(), null);
  candidates.pop();
  button.title = '12…45';
  assert.equal(await read(), null);
  button.title = other;
  assert.equal(await read(), other);
  page.id = 'replacement';
  assert.equal(await read(), null);
  page.id = sender.documentId;
  url.search = '?account=' + other;
  assert.equal(await read(), null);
  url.search = '';
  assert.equal(await read({ ...sender, frameId: 2 }), null);
  assert.equal(calls.length, 5);
  chrome.scripting.executeScript = async () => { throw Error('Document closed'); };
  assert.equal(await read(), null);
});

test('Pacifica history checks the rendered pair on numeric and mixed-case markets', async t => {
  const account = { ...visible, title: owner, parentElement: { classList: { contains: () => true } } };
  const buy = { ...visible, innerText: 'Buy 1000PePe', getAttribute: () => 'true' };
  const sell = { ...visible, innerText: 'Sell 1000PePe', getAttribute: () => 'false' };
  const group = { ...visible, querySelectorAll: () => [buy, sell] };
  const ticket = { ...visible, querySelectorAll: () => [group] };
  const { page, calls, read, url } = screen(t, 'app.pacifica.fi/trade/1000PEPE',
    selector => selector === '#placeorder-section' ? [ticket] : selector.includes('Switch account') ? [account] : []);
  page.PerpAtlasOrderDecision = globalThis.PerpAtlasOrderDecision;
  page.PerpAtlasHistoryMarket = globalThis.PerpAtlasHistoryMarket;
  for (const file of ['live-direction.js', 'live-guard-ui.js'])
    vm.runInNewContext(readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8'), page);
  assert.equal(await read(), owner);
  assert.equal(await read(sender, 'PEPE'), null);
  assert.equal(calls.length, 1, 'No probe on a different market');
  sell.innerText = 'Sell PEPE';
  assert.equal(await read(), null);
  buy.innerText = 'Buy PEPE';
  assert.equal(await read(), null);
  url.pathname = '/trade/pepe';
  assert.equal(await read(), owner);
});

test('BULK reads the authenticated main account without an entered size', async t => {
  const onBuy = () => {}, onSell = () => {};
  const buy = { ...visible, innerText: 'Buy / Long', __reactProps$1: { onClick: onBuy } };
  const sell = { ...visible, innerText: 'Sell / Short', __reactProps$1: { onClick: onSell } };
  const scope = { ...visible, querySelectorAll: () => [buy, sell] };
  const order = { onBuy, onSell, symbol: 'ETH-USD', baseSymbol: 'ETH', authenticated: true,
    isMobileView: false, isLoading: false, reduceOnly: false, tpslEnabled: false, size: '' };
  const risk = { isolatedPro: false, accountRisk: { owner }, crossAccountRisk: { owner } };
  const modal = { instrumentId: 'ETH-USD', subaccountAddress: null, isOrderConfirmationOpen: false, pendingOrder: null };
  const node = { child: { memoizedProps: modal }, memoizedState: { memoizedState: [risk] },
    return: { stateNode: scope, return: rootFiber() } };
  buy.__reactFiber$1 = { memoizedProps: order, return: { memoizedProps: { activeTab: 'limit', tabs: [] }, return: node } };
  const { read, url } = screen(t, 'app.bulk.trade/trade/ETH-USD', () => [scope]);
  assert.equal(await read(), owner);
  url.pathname = '/trade/kBonk-USD';
  assert.equal(await read(), null);
  order.symbol = 'KBONK-USD';
  order.baseSymbol = 'kBonk';
  assert.equal(await read(), null, 'The confirmation component must also match');
  modal.instrumentId = 'kBonk-USD';
  assert.equal(await read(), owner);
  risk.accountRisk.owner = other;
  assert.equal(await read(), null);
  risk.crossAccountRisk.owner = other;
  assert.equal(await read(), other);
  modal.subaccountAddress = owner;
  assert.equal(await read(), null);
  modal.subaccountAddress = null;
  order.authenticated = false;
  assert.equal(await read(), null);
});

test('Jupiter requires both the full committed address and its matching display', async t => {
  const label = { ...visible, innerText: owner.slice(0, 2) + '…' + owner.slice(-2) };
  const props = { address: owner, charsStart: 2, charsEnd: 2 };
  const button = { ...visible, querySelector: () => true, querySelectorAll: () => [label],
    __reactProps$fixture: { children: [null, { type: 'div', props: { children: [
      { props: { children: { props } } }, { type: 'span', props: { className: 'ph--caret-down-bold' } },
    ] } }] } };
  const { read, calls, url } = screen(t, 'jup.ag/perps/long/SOL-BTC', () => [button]);
  assert.equal(await read(), owner);
  assert.equal(calls[0].world, 'MAIN');
  url.pathname = '/perps/long/DOGE';
  assert.equal(await read(), null, 'Bare collateral is ambiguous');
  url.pathname = '/perps/short/USDC-DOGE';
  assert.equal(await read(), owner);
  url.pathname = '/perps/long/USDC-aBc-2026';
  assert.equal(await read(sender, 'ABC-2026'), owner);
  assert.equal(await read(sender, 'ABC'), null);
  label.checkVisibility = () => false;
  assert.equal(await read(), null);
  label.checkVisibility = () => true;
  props.address = other;
  assert.equal(await read(), null);
  props.address = '1'.repeat(33);
  label.innerText = '11…11';
  assert.equal(await read(), null, 'The worker also checks the decoded byte length');
  props.address = other;
  assert.equal(await read(), other);
});

test('Phoenix checks both authorities and Cross even on an empty disabled ticket', async t => {
  const button = { ...visible, disabled: true, innerText: 'Place Order' };
  const model = { type: 'submit-order', submitState: 'placeOrder', isSubmissionSupported: true,
    isTwapReplacement: false, isTrading: false, tradingSide: 'sell', onClick: () => {} };
  const value = { projectionStore: {}, activeAuthorityRef: { current: owner } };
  button.__reactFiber$1 = { stateNode: button, memoizedProps: { onClick: () => {} },
    return: { memoizedProps: { children: [{ props: { model } }] },
      return: { memoizedProps: { value, activeAuthority: owner, initialState: null }, return: rootFiber() } } };
  const margin = { ...visible, innerText: 'Cross' };
  const scope = { ...visible, querySelectorAll: () => [margin, button] };
  const { read, url } = screen(t, 'www.phoenix.trade/SOL', () => [scope]);
  assert.equal(await read(), owner);
  url.pathname = '/DOGE';
  assert.equal(await read(), owner);
  value.activeAuthorityRef.current = other;
  assert.equal(await read(), null);
  value.activeAuthorityRef.current = owner;
  margin.innerText = 'Isolated';
  assert.equal(await read(), null);
  margin.innerText = 'Cross';
  model.submitState = 'viewOnly';
  assert.equal(await read(), null);
});

test('GMTrade compares wallet and program owner, including leading zero bytes', async t => {
  function key() {
    const words = [];
    for (let n = BigInt('0x' + Buffer.from(bytes).toString('hex')); n; n >>= 26n)
      words.push(Number(n & ((1n << 26n) - 1n)));
    return { _bn: { negative: 0, words, length: words.length } };
  }
  const wallet = { publicKey: key(), connected: true, connecting: false, disconnecting: false };
  const trade = { provider: {}, active: true, owner: key() };
  const model = { marketDirection: 'Short', marketType: 'Limit', btnDisabled: true };
  const component = { dependencies: { firstContext: { memoizedValue: wallet, next: { memoizedValue: trade } } },
    memoizedState: { memoizedState: model }, return: rootFiber() };
  const button = { ...visible, disabled: true };
  button.__reactFiber$1 = { stateNode: button, memoizedProps: { onClick: () => {} },
    return: { memoizedProps: { qa: 'confirm-trade-button' },
      return: { memoizedProps: { className: 'tradeBox-exchangeForm-buttonDiv' }, return: component } } };
  const scope = { ...visible, querySelectorAll: () => [button] };
  const market = { ...visible, innerText: 'BTC/USD [USDC-USDC]' };
  const { read, url } = screen(t, 'gmtrade.xyz/trade/BTC-USD', selector => [selector.includes('token-symbol') ? market : scope]);
  assert.equal(await read(), owner);
  url.pathname = '/trade/DOGE-USD';
  assert.equal(await read(), null);
  market.innerText = 'Doge/USD [USDC-USDC]';
  assert.equal(await read(), owner);
  wallet.disconnecting = true;
  assert.equal(await read(), null);
  wallet.disconnecting = false;
  trade.owner._bn.words[0]++;
  assert.equal(await read(), null);
  trade.owner = key();
  market.innerText = 'SOL/USD [USDC-USDC]';
  assert.equal(await read(), null);
});
