// Browser regression using isolated synthetic account/order fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');
const address = '11111111111111111111111111111111';

async function pacifica(page,symbol) {
  await page.route('https://app.pacifica.fi/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
    <header><div class="desktop:shrink-0"><button id="switch" aria-haspopup="menu" aria-expanded="false" aria-label="Switch account" title="${address}">11…11</button></div></header>
    <form id="placeorder-section" onsubmit="window.submissions++; return false">
      <div role="group" data-segmented-control="direction">
        <button type="button" aria-pressed="false">Buy ${symbol}</button><button type="button" aria-pressed="true">Sell ${symbol}</button>
      </div>
      <button aria-label="Order Type: Market" aria-haspopup="menu">Market</button>
      <div><input id="qty" inputmode="decimal" placeholder="Amount" value="3"><div><span>${symbol}</span></div></div>
      <button id="reduce" role="switch" aria-label="Reduce Only" aria-checked="false">Reduce Only</button>
      <button role="switch" aria-label="TP/SL" aria-checked="false">TP/SL</button>
      <div class="flex"><button type="button" id="entry" class="flex-1">Short / Sell</button></div>
      <button type="button" id="cancel">Cancel order</button>
      <button type="submit" id="renamed">Send order</button>
    </form><div id="mount"></div>`,
    })
  );
  await page.goto('https://app.pacifica.fi/trade/' + symbol);
  await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
  await page.clock.install();
  for (const file of ['i18n-core.js','order-decision.js', 'live-direction.js', 'live-binding.js', 'live-guard-ui.js','account-snapshot-ui.js'])
    await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
  await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
  await page.evaluate(() => {
    const symbol = location.pathname.split('/').at(-1);
    window.count = 0;
    window.submissions = window.peerChanges = 0;
    PerpAtlasAccountSnapshot.observeNativeActions('pacifica', () => { window.peerChanges++; });
    window.saved = [];
    const key = document.getElementById('switch').title;
    document.getElementById('entry').onclick = document.getElementById('cancel').onclick = () => {
      window.count++;
    };
    const binding = PerpAtlasBinding.create();
    window.readTicket = () => binding.orderSnapshot();
    binding.pick(symbol);
    chrome.runtime = {connect:window.fixtureGuardConnect,
      onMessage: {addListener:fn => { window.guardNotice = fn; }, removeListener:() => {}},
      sendMessage: async (msg) => {
        if (msg.type === 'live-guard-invalidate') {
          (window.invalidations ??= []).push(msg);
          return {ok:true};
        }
        if (msg.type !== 'live-guard' || msg.account !== key) throw Error('unexpected request');
        window.evidence = {
          ok: true,
          account: key, symbol,
          observedAt: Date.now(),
          validUntil: Date.now() + 5000,
          rules: [{ label: '損失後の待機', status: window.ruleStatus ?? 'active', until: Date.now() + 60000 }],
          position: '2',
          mode: 'net',
          coverage: 'fixture results',
        };
        return window.evidence;
      },
    };
    window.guard = PerpAtlasGuard.mount({
      container: document.getElementById('mount'),
      venue: 'pacifica', symbol,
      active: () => true,
      getOrder: () => binding.orderSnapshot(),
      onEntry: (entry, receipt, activation) => {
        const save = activation.then(direct => {
          if (!direct) return {openedConfirmation:true};
          window.saved.push(entry);
          return true;
        });
        (window.saves ??= []).push(save);
        return save;
      },
    });
  });
  await page.locator('#qty').click();
  await page.getByText('損失額の通知と口座設定', { exact: true }).click();
  await page.getByLabel('取引口座の公開アドレス').fill(address);
  await page.getByLabel('待機を始める決済損失（USD）').fill('10');
  await page.getByRole('button', { name: 'このタブで有効にする' }).click();
  await page.waitForFunction(() => !!window.evidence);
  const settle = () => page.evaluate(() => Promise.allSettled(window.saves ?? []));
  async function expectClick(selector, delta) {
    const count = await page.evaluate(() => window.count);
    await page.locator(selector).click();
    await settle();
    assert.equal(await page.evaluate(() => window.count), count + delta, selector);
  }
  async function refreshEvidence() {
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => evidence.validUntil > Date.now());
  }
  await page.getByLabel('休止中に風景を表示').check();
  const entry = page.locator('#entry');
  assert.deepEqual(await page.evaluate(() => ['entry','cancel','reduce'].map(id =>
    PerpAtlasGuard.matchesEntry('pacifica',readTicket(),document.getElementById(id)))),[true,false,false]);
  await page.locator('#renamed').click();
  await settle();
  assert.deepEqual(await page.evaluate(() => [readTicket().status,submissions,peerChanges,window.invalidations?.length,saved.length]),
    ['bound',1,1,1,0], 'A renamed submitter passes, records no plan, and expires local and peer observations');
  await refreshEvidence();
  await entry.evaluate(button=>{ button.type = 'submit'; });
  await entry.click();
  await settle();
  assert.deepEqual(await page.evaluate(() => [submissions,invalidations.length,saved.length]),[2,2,0],
    'A known click and its native submit expire the local guard only once');
  await entry.evaluate(button=>{ button.type = 'button'; window.count = 0; });
  await refreshEvidence();
  await entry.evaluate(button => {
    const modal = document.createElement('dialog');
    modal.innerHTML = '<form method="dialog"><button>Dismiss</button></form>';
    document.body.append(modal);
    button.onclick = () => { window.count++; modal.showModal(); };
  });
  for (const ruleStatus of ['active','inactive']) {
    await page.evaluate(status => { window.ruleStatus = evidence.rules[0].status = status; }, ruleStatus);
    await refreshEvidence();
    await entry.press('Enter');
    await page.getByRole('button', {name:'Dismiss'}).click({timeout:2000});
    await settle();
    await refreshEvidence();
    assert.equal(await page.locator('#mount summary').textContent(), '休止ルール · 注文は通過');
    assert.equal(await page.locator('#mount canvas').isVisible(), false);
    assert.equal(await page.evaluate(() => saved.length), 0, 'an unmarked confirmation opener passes without saving');
  }
  assert.equal(await page.evaluate(() => count), 2);
  await entry.evaluate(button => { button.onclick = () => { window.count++; }; });
  await page.evaluate(() => { window.ruleStatus = 'active'; });
  await refreshEvidence();
  for (const quantity of ['1.999999999999999999', '2', '2.000000000000000001']) {
    await page.locator('#qty').fill(quantity);
    await expectClick('#entry', 1);
  }
  const beforeCancel = await page.evaluate(() => window.invalidations?.length ?? 0);
  await expectClick('#cancel', 1);
  assert.equal(await page.evaluate(() => window.invalidations.length), beforeCancel + 1);
  await expectClick('#entry', 1); // Cancellation can change exposure before the next poll.
  await refreshEvidence();
  await page.context().setOffline(true);
  await page.waitForFunction(() => !navigator.onLine);
  await expectClick('#entry', 1);
  await page.context().setOffline(false);
  await page.waitForFunction(() => navigator.onLine);
  await expectClick('#entry', 1); // A reconnect must acquire fresh evidence.
  await refreshEvidence();
  const beforeOther = await page.evaluate(() => invalidations.length);
  await page.locator('#switch').evaluate(button => { button.title = '11111111111111111111111111111112'; });
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => invalidations.length), beforeOther, 'an unrelated account entry keeps the observation');
  await page.locator('#switch').evaluate((button, account) => { button.title = account; }, address);
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => invalidations.length), beforeOther + 1, 'a possible change of the observed account invalidates its position');
  assert.equal(await page.evaluate(() => saved.length), 0);
  await page.getByRole('button', { name: '解除', exact: true }).click();
  await expectClick('#entry', 1);
  await page.evaluate(() => guard.destroy());
}

async function bulkInvalidation(page,symbol) {
  await page.route('https://app.bulk.trade/**', route => route.fulfill({contentType:'text/html', body:
    '<main id="orderForm"><input id="quantity" value="2"><button>Buy / Long</button><button>Sell / Short</button></main><div id="mount"></div>'}));
  await page.goto('https://app.bulk.trade/trade/' + symbol + '-USD');
  await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
  for (const file of ['order-decision.js','bulk-guard-form.js','live-guard-ui.js'])
    await page.addScriptTag({path:path.resolve(__dirname,'../extension',file)});
  await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
  await page.evaluate(account => {
    const channel = crypto.randomUUID();
    const symbol = location.pathname.split('/').at(-1).split('-')[0];
    window.bulkState = {invalidations:0, submissions:0, closing:false, reads:0, ruleStatus:'active', saved:[], openedConfirmations:0};
    const state = window.bulkState;
    window.addEventListener('perp-atlas-bulk-wallet-' + channel, event => {
      if (!state.closing) event.preventDefault();
    });
    chrome.runtime = {connect:window.fixtureGuardConnect, sendMessage:async msg => {
      if (msg.type === 'live-guard-invalidate') { state.invalidations++; return {ok:true}; }
      if (msg.type !== 'live-guard') throw Error('unexpected guard request');
      if (++state.reads === 1) await new Promise(resolve => { window.releaseFirstRead = resolve; });
      return {ok:true, account, symbol, identityChannel:channel, pdaIndex:0, subaccount:state.wrongScope ? 1 : 0,
        observedAt:Date.now(), validUntil:Date.now()+5000,
        guardLedger:{revision:'fixture'}, mode:'net', position:'0', rules:[{label:'待機',status:state.ruleStatus,until:Date.now()+60000}]};
    }};
    document.querySelector('#orderForm').addEventListener('click', e => {
      if (e.target.matches('button')) {
        state.submissions++;
        if (state.openDialog) setTimeout(() => {
          const dialog=document.createElement('dialog');
          document.body.append(dialog);dialog.showModal();
        }, 400);
      }
    });
    // Headless tabs need not receive a genuine lifecycle freeze. Capture the
    // registered callbacks to simulate that browser notification separately
    // from a page dispatching a synthetic event.
    const listen=document.addEventListener;
    const lifecycle=window.lifecycle={};
    document.addEventListener=function(name,fn,...rest) {
      if (name==='freeze' || name==='resume') lifecycle[name]=fn;
      return listen.call(this,name,fn,...rest);
    };
    PerpAtlasGuard.mount({container:document.querySelector('#mount'), venue:'bulk', symbol, active:() => true,
      getOrder:() => ({input:document.querySelector('#quantity'), unit:symbol, rawValue:'2', value:2,
        status:state.closing ? 'closing' : 'bound'}),
      onEntry:async (entry,receipt,activation) => {
        const direct = await activation;
        state.routeResult = entry.guardRoute ?? null;
        state.receiptCandidate = entry.clickLedger;
        if (!direct) { state.openedConfirmations++; return {openedConfirmation:true}; }
        state.saved.push(entry);
        return true;
      }});
    document.addEventListener=listen;
  }, address);
  await page.getByText('損失額の通知と口座設定',{exact:true}).click();
  await page.getByLabel('取引口座の公開アドレス').fill(address);
  await page.getByLabel('日次損失上限（USD）').fill('1');
  await page.getByRole('button',{name:'このタブで有効にする'}).click();
  await page.waitForFunction(() => !!window.releaseFirstRead);
  const buy = page.getByRole('button',{name:'Buy / Long'});
  const counts = () => page.evaluate(() => [bulkState.submissions, bulkState.invalidations]);
  await buy.click();
  assert.deepEqual(await counts(), [1,1]);
  await page.evaluate(() => releaseFirstRead());
  await buy.click(); // A pre-click response with a matching wallet channel is stale.
  assert.deepEqual(await counts(), [2,2]);
  await page.clock.fastForward(5000);
  await page.waitForFunction(() => bulkState.reads === 2);
  const header = page.locator('#mount summary');
  assert.equal(await header.textContent(), '休止ルール · 待機条件に到達');
  if (symbol === 'SOL') {
    await page.evaluate(()=>{
      document.dispatchEvent(new Event('freeze'));
      document.dispatchEvent(new Event('resume'));
    });
    await buy.click();
    assert.deepEqual(await counts(),[2,2],'synthetic lifecycle events cannot disable a valid guard');
    await page.evaluate(()=>{
      lifecycle.freeze({isTrusted:true});
      lifecycle.resume({isTrusted:true});
    });
    await buy.click();
    assert.deepEqual(await counts(),[3,4],'suspension retires the active lease');
    await page.evaluate(() => { bulkState.wrongScope = true; });
    await page.clock.fastForward(5000);
    await page.getByText('口座の範囲が異なるため注文操作は通過します。',{exact:true}).waitFor();
    await buy.click();
    assert.deepEqual(await counts(),[4,5],'a fresh response with a mismatched account scope cannot pause');
    await page.evaluate(() => {
      Object.assign(bulkState,{wrongScope:false, submissions:2, invalidations:2});
    });
    await page.clock.fastForward(5000);
    assert.equal(await header.textContent(), '休止ルール · 待機条件に到達');
  }
  await page.getByRole('button',{name:'Sell / Short'}).evaluate(el => el.disabled = true);
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 買いのみ休止');
  await page.evaluate(() => {
    const help = document.createElement('aside');
    help.setAttribute('role', 'dialog');
    help.setAttribute('aria-modal', 'false');
    help.id = 'keyboard-help';
    help.textContent = 'Keyboard shortcuts';
    document.body.append(help);
  });
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 買いのみ休止', 'unrelated non-modal help does not change the preview');
  await buy.click();
  assert.deepEqual(await counts(), [2,2], 'verified buy remains paused with help open');
  await page.evaluate(() => document.querySelector('#orderForm').append(document.getElementById('keyboard-help')));
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 買いのみ休止');
  await buy.click();
  assert.deepEqual(await counts(), [2,2], 'verified buy also remains paused with help inside its own form');
  await page.evaluate(() => { bulkState.closing = true; });
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 注文は通過');
  await buy.click(); // Reduce Only passes even though native identity verification excludes this mode.
  assert.deepEqual(await counts(), [3,3]);
  await page.evaluate(() => { bulkState.closing = false; });
  await buy.click();
  assert.deepEqual(await counts(), [4,4]);
  await page.evaluate(() => { bulkState.ruleStatus = 'inactive'; });
  await page.clock.fastForward(5000);
  await page.waitForFunction(() => bulkState.reads >= 3);
  await buy.click();
  await page.waitForFunction(() => bulkState.saved.length === 1);
  assert.deepEqual(await counts(), [5,5], 'verified buy passes and is recorded once with help open');
  for (const scenario of ['plain','stopped','delayed-modal']) {
    await page.evaluate(scenario=>{
      bulkState.openDialog=scenario==='delayed-modal';
      delete bulkState.routeResult;
      if (scenario==='stopped') [...document.querySelectorAll('#orderForm button')].find(b=>b.textContent.trim()==='Buy / Long').addEventListener('click',e=>e.stopImmediatePropagation(),{once:true});
    },scenario);
    await page.clock.fastForward(4500);
    await buy.click();
    await page.waitForFunction(()=>'routeResult' in bulkState);
    if (scenario==='delayed-modal') {
      await page.clock.fastForward(500);
      const modal = page.locator('dialog[open]');
      await modal.waitFor();
      await modal.evaluate(el => { el.close(); bulkState.openDialog = false; });
    }
    assert.equal(await page.evaluate(()=>bulkState.routeResult),null);
    assert.deepEqual(await page.evaluate(()=>bulkState.receiptCandidate), {revision:'fixture'});
  }
  const savedBeforeDialogs = await page.evaluate(() => bulkState.saved.length);
  // A linked dialog opener and its own button are both native actions. Opening
  // an unmarked inline confirmation after a permitted click also saves no plan.
  await page.clock.fastForward(5000);
  await buy.evaluate(button => {
    const dialog = document.createElement('div');
    dialog.id = 'trade-confirmation';
    dialog.setAttribute('role','dialog');
    dialog.setAttribute('aria-modal','false');
    dialog.hidden = true;
    dialog.innerHTML = '<button type="button">Cancel preview</button>';
    button.parentElement.append(dialog);
    dialog.querySelector('button').onclick = () => { dialog.hidden = true; };
    button.onclick = () => { dialog.hidden = false; };
    button.setAttribute('aria-controls',dialog.id);
  });
  const cancel = page.getByRole('button',{name:'Cancel preview'});
  await buy.click();
  await cancel.click();
  assert.equal(await page.evaluate(() => bulkState.saved.length),savedBeforeDialogs);
  await buy.evaluate(button => button.removeAttribute('aria-controls'));
  await buy.click();
  await page.getByText('確認画面を開きました。最終確定は未確認です。',{exact:true}).waitFor();
  await cancel.click();
  assert.equal(await page.evaluate(() => bulkState.saved.length),savedBeforeDialogs);

  // The ticket remains connected while its next confirmation opens in a
  // portal. A framework may insert that dialog or reveal one already mounted.
  for (const preMounted of [false,true]) {
    const before = await page.evaluate(() => bulkState.openedConfirmations);
    await page.clock.fastForward(5000);
    await buy.evaluate((button,preMounted) => {
      const portal = document.createElement('div');
      portal.setAttribute('role','dialog');
      portal.setAttribute('aria-label','Confirmation portal');
      portal.innerHTML = '<button type="button">Cancel preview</button>';
      portal.querySelector('button').onclick = () => portal.remove();
      if (preMounted) { portal.hidden = true; document.body.append(portal); }
      button.onclick = () => { portal.hidden = false; document.body.append(portal); };
    },preMounted);
    await buy.click();
    const portal = page.getByRole('dialog',{name:'Confirmation portal'});
    await portal.waitFor();
    await page.waitForFunction(before => bulkState.openedConfirmations === before + 1,before);
    await portal.getByRole('button',{name:'Cancel preview'}).click();
    assert.equal(await page.evaluate(() => bulkState.saved.length),savedBeforeDialogs);
  }
  await page.clock.fastForward(5000);
  await buy.evaluate(button => {
    button.onclick = () => {
      const old = button.closest('#orderForm');
      // Ordinary redraw of a permitted order, without any confirmation.
      const next = old.cloneNode(true);
      next.querySelector('#keyboard-help').remove();
      next.querySelector('#trade-confirmation').remove();
      old.replaceWith(next);
    };
  });
  await buy.click();
  await page.waitForFunction(before => bulkState.saved.length === before + 1,savedBeforeDialogs);
  await page.clock.fastForward(5000);
  await buy.evaluate(button => {
    button.onclick = () => {
      const next = document.createElement('main');
      next.id = 'orderForm';
      next.innerHTML = '<div role="dialog" aria-label="Confirm order"><button>Confirm order</button><button>Cancel</button></div>';
      button.closest('#orderForm').replaceWith(next);
    };
  });
  await buy.click();
  await page.getByRole('dialog',{name:'Confirm order'}).waitFor();
  await page.getByText('確認画面を開きました。最終確定は未確認です。',{exact:true}).waitFor();
  assert.equal(await page.evaluate(() => bulkState.saved.length),savedBeforeDialogs+1);

}

async function jupiterIdentity(page, symbol) {
  await page.route('https://jup.ag/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
    <div id="app-root"><div><header><button><div class="ml-2 flex items-center"><span><span translate="no">11…11</span></span>
      <span class="ph--caret-down-bold">▾</span></div></button></header></div></div>
      <aside id="perps-market-sidebar"><button aria-current="true" aria-label="Select ${symbol} market">${symbol}</button></aside>
      <section>
        <div role="radiogroup" aria-label="Trade side">
          <button role="radio" aria-label="Long" aria-checked="true">Long/Buy</button>
          <button role="radio" aria-label="Short" aria-checked="false">Short/Sell</button>
        </div>
        <button role="tab" aria-selected="true">Market</button>
        <input inputmode="decimal" aria-label="Collateral amount" value="1">
        <button role="switch" aria-label="Add TP/SL" aria-checked="false">Add TP/SL</button>
        <button type="button" id="submit"><span aria-live="polite" aria-atomic="true">Long/Buy 0.05 ${symbol}</span></button>
      </section>`,
    })
  );
  await page.goto('https://jup.ag/perps/long/' + (symbol === 'SOL' ? symbol : 'SOL-' + symbol));
  await page.addScriptTag({ path:path.resolve(__dirname, '../extension/history-market.js') });
  const { installJupiterGuardIdentity } = await import('../extension/jupiter-guard-identity.js');
  const channel = 'abcd1234-1111-1111-1111-111111111111';
  await page.addScriptTag({ content: installJupiterGuardIdentity.toString() });
  await page.addScriptTag({ path: path.resolve(__dirname, '../extension/jupiter-binding.js') });
  assert.equal(await page.evaluate(([address,channel,symbol]) =>
    installJupiterGuardIdentity(address,channel,location.pathname,Date.now()+5000,symbol === 'SOL' ? 'ETH' : 'SOL'),
    [address,channel,symbol]), false);
  const matches = () => page.evaluate(() =>
    PerpAtlasJupiter.isEntryAction(document.querySelector('input'), document.querySelector('#submit')));
  assert.equal(await matches(),true);
  await page.locator('#submit span').evaluate(el => el.textContent = 'Long/Buy 0.05 USDC');
  assert.equal(await matches(),false);
  await page.locator('#submit span').evaluate((el,market) => el.textContent = 'Long/Buy 0.05 ' + market, symbol);
  await page.locator('#perps-market-sidebar button').evaluate(el => el.setAttribute('aria-label','Select USDC market'));
  assert.equal(await matches(),false);
  const installed = await page.evaluate(
    ([address, channel, symbol]) =>
      installJupiterGuardIdentity(address, channel, location.pathname, Date.now() + 5000, symbol),
    [address, channel, symbol]
  );
  assert.equal(installed, true);
  const test = () =>
    page.evaluate(
      (channel) =>
        !window.dispatchEvent(new Event('perp-atlas-jupiter-wallet-' + channel, { cancelable: true })),
      channel
    );
  assert.equal(await test(), false);
  await page.evaluate((address) => {
    document.querySelector('header button').__reactProps$fixture = {
      children: [
        null,
        {
          type: 'div',
          props: {
            children: [
              { props: { children: { props: { address, charsStart: 2, charsEnd: 2 } } } },
              { type: 'span', props: { className: 'ph--caret-down-bold' } },
            ],
          },
        },
      ],
    };
  }, address);
  assert.equal(await test(), true);
  if (symbol === 'BTC') {
    // The approximate size shown by Jupiter is distinct from collateral.
    // Keep the visible digits even if Number would round them away.
    for (const file of ['order-decision.js','live-binding.js','live-guard-ui.js'])
      await page.addScriptTag({path:path.resolve(__dirname,'../extension',file)});
    await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await page.evaluate(({address,channel,symbol}) => {
      document.querySelector('#perps-market-sidebar button').setAttribute('aria-label','Select BTC market');
      document.querySelector('#submit span').textContent = 'Long/Buy 0.050000000000000001 BTC';
      const binding = PerpAtlasBinding.create();
      binding.pick(symbol);
      chrome.runtime = {connect:window.fixtureGuardConnect, sendMessage:async msg => {
        if (msg.type === 'live-guard') {
          const identityChannel = crypto.randomUUID(), until = Date.now()+5000;
          installJupiterGuardIdentity(address, identityChannel, location.pathname, until, symbol);
          return window.guardEvidence = {ok:true, account:address, symbol, identityChannel,
            observedAt:Date.now(), validUntil:until, mode:'hedge',
            rules:[{label:'日次',status:window.ruleStatus ?? 'active',until:Date.now()+60000}]};
        }
        if (msg.type === 'live-guard-invalidate') return {ok:true};
        if (msg.operation === 'start') return {ok:true, token:'fixture'};
        if (msg.operation === 'pause') { window.savedPause = msg; return {ok:true}; }
        throw Error('Unexpected guard request');
      }};
      window.plans = [];
      PerpAtlasGuard.mount({container:document.body, venue:'jupiter', symbol,
        active:() => true, getOrder:() => binding.orderSnapshot(),
        onEntry:async (action,receipt,activation) => {
          if (!await activation) return {openedConfirmation:true};
          if (window.failSave) throw Error('Simulated storage quota');
          plans.push(action);
          return true;
        }});
      const button = document.getElementById('submit');
      const form = document.createElement('form');
      button.before(form);
      form.append(button);
      window.submits = 0;
      form.onsubmit = event => { event.preventDefault(); window.submits++; };
      form.addEventListener('click', event => { if (event.target.closest('#submit')) form.requestSubmit(); });
    }, {address,channel,symbol});
    await page.getByLabel('Collateral amount').click();
    await page.getByText('損失額の通知と口座設定', {exact:true}).click();
    await page.getByLabel('取引口座の公開アドレス').fill(address);
    await page.getByLabel('日次損失上限（USD）').fill('1');
    await page.getByRole('button',{name:'このタブで有効にする'}).click();
    assert.equal(await page.locator('summary').textContent(), '休止ルール · 待機条件に到達');
    await page.locator('#journal-toggle').click();
    await page.locator('#submit').click();
    assert.equal(await page.evaluate(() => window.savedPause?.quantity), '0.050000000000000001');
    assert.equal(await page.evaluate(() => submits), 0);
    const submit = page.locator('#submit');
    await page.evaluate(() => { window.ruleStatus = guardEvidence.rules[0].status = 'inactive'; });
    async function refresh() {
      await page.clock.fastForward(5000);
      await page.waitForFunction(() => guardEvidence.validUntil > Date.now());
    }
    await submit.press('Enter');
    await page.waitForFunction(() => plans.length === 1);
    assert.deepEqual(await page.evaluate(() => [submits,plans[0].confirmation.activation,plans[0].displayedQuantity]),
      [1,'enter-click','0.050000000000000001']);
    await refresh();
    await submit.evaluate(button => button.form.requestSubmit());
    assert.deepEqual(await page.evaluate(() => [submits,plans.length]), [2,1], 'standalone submit has no matching order activation');
    await refresh();
    await submit.click();
    await page.waitForFunction(() => plans.length === 2);
    assert.deepEqual(await page.evaluate(() => [submits,new Set(plans.map(plan => plan.eventId)).size]), [3,2]);
    await refresh();
    await submit.evaluate(button => {
      const replacement = button.cloneNode(true);
      button.replaceWith(replacement);
      window.failSave = true;
    });
    await submit.click();
    await page.getByText('注文ボタン操作を保存できませんでした。', {exact:true}).waitFor();
    assert.deepEqual(await page.evaluate(() => [submits,plans.length]), [4,2]);

  }
  await page.evaluate(() => {
    document.querySelector(
      'header button'
    ).__reactProps$fixture.children[1].props.children[0].props.children.props.address =
      '11ZZZZZZZZZZZZZZZZZZZZZZZZZZZZ11';
  });
  assert.equal(await test(), false); // Same visible 2+2 characters, different full public key.
}

async function main() {
  const browser = await chromium.launch(launchOptions(false));
  try {
    for (const symbol of ['SOL', 'BTC', 'ETH']) {
      const page = await browser.newPage();
      await pacifica(page, symbol);
      await bulkInvalidation(page, symbol);
      await jupiterIdentity(page, symbol);
      await page.close();
    }
    console.log(
      'PASS native order guard: Pacifica confirmation openers, unrelated help, account invalidation and verified button activations.'
    );
  } finally {
    await browser.close();
  }
}

module.exports = {checkPacificaGuard: pacifica};
if (require.main === module) main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
