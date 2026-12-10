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
    <main id="placeorder-section">
      <div role="group" data-segmented-control="direction">
        <button type="button" aria-pressed="false">Buy ${symbol}</button><button type="button" aria-pressed="true">Sell ${symbol}</button>
      </div>
      <button aria-label="Order Type: Market" aria-haspopup="menu">Market</button>
      <div><input id="qty" inputmode="decimal" placeholder="Amount" value="3"><div><span>${symbol}</span></div></div>
      <button id="reduce" role="switch" aria-label="Reduce Only" aria-checked="false">Reduce Only</button>
      <button role="switch" aria-label="TP/SL" aria-checked="false">TP/SL</button>
      <div class="flex"><button type="button" id="entry" class="flex-1">Short / Sell</button></div>
      <button type="button" id="cancel">Cancel order</button>
    </main><div id="mount"></div>`,
    })
  );
  await page.goto('https://app.pacifica.fi/trade/' + symbol);
  await page.clock.install();
  for (const file of ['order-decision.js', 'live-direction.js', 'live-binding.js', 'live-guard-ui.js'])
    await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
  await page.evaluate(() => {
    const symbol = location.pathname.split('/').at(-1);
    window.count = 0;
    window.saved = [];
    const key = document.getElementById('switch').title;
    document.getElementById('entry').onclick = document.getElementById('cancel').onclick = () => {
      window.count++;
    };
    const binding = PerpAtlasBinding.create();
    binding.pick(symbol);
    chrome.runtime = {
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
          validUntil: Date.now() + (window.shortNextObservation ? 1500 : 5000),
          rules: [{ label: '損失後の待機', status: window.ruleStatus ?? 'active', until: Date.now() + 60000 }],
          position: '2',
          mode: 'net',
          coverage: 'fixture results',
        };
        window.shortNextObservation = false;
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
          if (window.failNextSave) {
            window.failNextSave = false;
            throw new Error('Simulated storage quota');
          }
          window.saved.push(entry);
          return true;
        });
        (window.saves ??= []).push(save);
        return save;
      },
    });
  });
  await page.locator('#qty').click();
  await page.getByText('休止ルール', { exact: true }).click();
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
  async function expectPreview(paused) {
    await page.clock.fastForward(1050);
    assert.equal(await page.locator('#mount summary').textContent(),
      paused ? '休止ルール · 待機条件に到達' : '休止ルール · 注文は通過');
    assert.equal(await page.locator('#mount canvas').isVisible(), paused);
  }
  await page.getByLabel('休止中に風景を表示').check();
  await expectPreview(true);
  await expectClick('#entry', 0); // Sell 3 units against +2: reverses.
  await page.locator('#qty').fill('3.');
  await expectClick('#entry', 0);
  await page.evaluate(() => {
    evidence.position = '0';
  });
  await page.locator('#qty').fill('.5');
  await expectClick('#entry', 0);
  const notify = account => page.evaluate(account => guardNotice({
    type:'guard-invalidated', venue:'pacifica', account, pdaIndex:0, subaccount:0,
  }), account);
  await notify('another-account');
  await expectClick('#entry', 0);
  await notify(address);
  await expectClick('#entry', 1); // Same account changed in another tab.
  await refreshEvidence();
  await expectClick('#cancel', 1);
  await page.locator('#qty').fill('1.999999999999999999');
  await expectPreview(false);
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => window.invalidations[0].account), address);
  await page.locator('#qty').fill('3');
  await expectClick('#entry', 1); // Previous position cannot pause a second order.
  await refreshEvidence();
  await page.locator('#qty').fill('2');
  await expectPreview(false);
  await expectClick('#entry', 1);
  await refreshEvidence();
  await page.locator('#qty').fill('2.000000000000000001');
  await expectClick('#entry', 0);
  assert.deepEqual(await page.evaluate(() => saved.map(row => row.purpose)), ['unknown','reduce','unknown','close']);
  await page.evaluate(() => {
    window.ruleStatus = evidence.rules[0].status = 'inactive';
  });
  await expectClick('#entry', 1);
  assert.deepEqual(await page.evaluate(() => saved.map((row) => [row.purpose, row.side])), [
    ['unknown','short'], ['reduce','short'], ['unknown','short'], ['close','short'], ['reverse', 'short'],
  ]);
  const captured = await page.evaluate(() => {
    const e = saved.at(-1);
    return {account:e.account, symbol:e.symbol, eventId:e.eventId, clickedAt:e.clickedAt, quantity:e.rawQuantity, timeZone:e.timeZone};
  });
  assert.equal(captured.account, address);
  assert.equal(captured.symbol, symbol);
  assert.match(captured.eventId, /^[\da-f-]{36}$/);
  assert.ok(Number.isSafeInteger(captured.clickedAt));
  assert.equal(captured.quantity, '2.000000000000000001');
  assert.ok(captured.timeZone);
  await refreshEvidence();
  await page.locator('#entry').evaluate((el) => el.click());
  assert.equal(await page.evaluate(() => saved.length), 5); // Scripted click cannot save a plan.
  await page.locator('#qty').fill('2');
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => saved.length), 6);
  await page.evaluate(() => {
    window.ruleStatus = 'active';
  });
  await refreshEvidence();
  await page.locator('#qty').fill('3');
  const set = (selector, key, value) =>
    page.locator(selector).evaluate((el, [k, v]) => el.setAttribute(k, v), [key, value]);
  await set('#reduce', 'aria-checked', 'true');
  await expectClick('#entry', 1);
  await set('#reduce', 'aria-checked', 'false');
  await refreshEvidence();
  const invalidations = () => page.evaluate(() => window.invalidations.length);
  const beforeSwitch = await invalidations();
  await set('#switch', 'title', '11111111111111111111111111111112');
  await expectPreview(false);
  await expectClick('#entry', 1);
  assert.equal(await invalidations(), beforeSwitch);
  await set('#switch', 'title', address);
  await expectPreview(true);
  await expectClick('#entry', 0); // B's known order leaves A's active rule and position usable.
  await set('#switch', 'title', 'z'.repeat(44)); // Base58 characters, but not a 32-byte address.
  await expectClick('#entry', 1);
  assert.equal(await invalidations(), beforeSwitch + 1);
  await refreshEvidence();
  await set('#switch', 'title', '11…11');
  await expectClick('#entry', 1);
  assert.equal(await invalidations(), beforeSwitch + 2);
  await set('#switch', 'title', address);
  await refreshEvidence();
  await set('#switch', 'aria-expanded', 'true');
  await expectClick('#entry', 1);
  await set('#switch', 'aria-expanded', 'false');
  await refreshEvidence();
  await page.locator('#entry').evaluate((el) => el.parentElement.append(el.cloneNode(true)));
  await expectPreview(false);
  await expectClick('#entry:first-child', 1); // Two matching submit paths are ambiguous.
  await page.locator('#entry:last-child').evaluate((el) => el.remove());
  await expectPreview(true);
  await page.evaluate(() => {
    evidence.validUntil = Date.now() - 1;
  });
  await expectClick('#entry', 1);
  // History cache expiry can make the last observation in a cycle shorter
  // than the standard four-second interval. Renew at the first available tick.
  await page.evaluate(() => { window.shortNextObservation = true; });
  await refreshEvidence();
  await page.clock.fastForward(2500);
  await expectClick('#entry', 0);
  await page.evaluate(() => {
    window.ruleStatus = evidence.rules[0].status = 'inactive';
    const button = document.getElementById('entry');
    const form = document.createElement('form');
    button.parentNode.before(form);
    form.append(button.parentNode);
    button.type = 'submit';
    window.submits = 0;
    form.onsubmit = e => { e.preventDefault(); window.submits++; };
  });
  const before = await page.evaluate(() => saved.length);
  await page.locator('#entry').press('Enter');
  await settle();
  assert.deepEqual(await page.evaluate(() => [submits,saved.at(-1).confirmation.activation,saved.length]),
    [1,'enter-click',before+1]);
  await page.locator('#entry').click({clickCount:2});
  await settle();
  const counts = await page.evaluate(() => [submits, new Set(saved.map(x => x.eventId)).size, saved.length]);
  assert.deepEqual(counts, [3,before+3,before+3]);
  await page.locator('#entry').click();
  await settle();
  assert.equal(await page.evaluate(() => saved.length), before+4, 'a separate rapid activation receives its own ID');
  // A later submit with no activating click has no proven handler mapping.
  await page.locator('#entry').evaluate(button => button.form.requestSubmit(button));
  assert.equal(await page.evaluate(() => saved.length), before+4);
  await refreshEvidence();
  await page.evaluate(() => { window.ruleStatus = evidence.rules[0].status = 'active'; });
  await page.locator('#entry').evaluate(button => {
    button.type = 'button';
    button.setAttribute('aria-haspopup', 'dialog');
    const modal = document.createElement('dialog');
    modal.innerHTML = '<form method="dialog"><button>Dismiss</button></form>';
    document.body.append(modal);
    button.onclick = () => modal.showModal();
  });
  await page.locator('#entry').press('Enter');
  await settle();
  await page.getByRole('button', {name:'Dismiss'}).click();
  assert.equal(await page.evaluate(() => saved.length), before+4);
  await page.evaluate(() => { window.ruleStatus = evidence.rules[0].status = 'inactive'; });
  await page.locator('#entry').evaluate(button => button.removeAttribute('aria-haspopup'));
  await page.locator('#entry').click();
  await settle();
  await page.getByRole('button', {name:'Dismiss'}).click();
  assert.equal(await page.evaluate(() => saved.length), before+4, 'a synchronous unlabelled opener is not a submitted plan');
  await page.locator('#entry').evaluate(button => {
    const replacement = button.cloneNode(true);
    button.replaceWith(replacement);
    replacement.removeAttribute('aria-haspopup');
    replacement.onclick = () => { window.count++; };
    window.failNextSave = true;
  });
  await refreshEvidence();
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => saved.length), before+4);
  assert.match(await page.locator('#mount').innerText(), /注文ボタン操作を保存できませんでした/);
  await page.getByRole('button', { name: '解除', exact: true }).click();
  await expectClick('#entry', 1);
  await page.evaluate(() => guard.destroy());
}

async function bulkInvalidation(page,symbol) {
  await page.route('https://app.bulk.trade/**', route => route.fulfill({contentType:'text/html', body:
    '<main id="orderForm"><input id="quantity" value="2"><button>Buy / Long</button><button>Sell / Short</button></main><div id="mount"></div>'}));
  await page.goto('https://app.bulk.trade/trade/' + symbol + '-USD');
  for (const file of ['order-decision.js','bulk-guard-form.js','live-guard-ui.js'])
    await page.addScriptTag({path:path.resolve(__dirname,'../extension',file)});
  await page.evaluate(account => {
    const channel = crypto.randomUUID();
    const symbol = location.pathname.split('/').at(-1).split('-')[0];
    window.bulkState = {invalidations:0, submissions:0, closing:false, reads:0, ruleStatus:'active', saved:[]};
    const state = window.bulkState;
    window.addEventListener('perp-atlas-bulk-wallet-' + channel, event => {
      if (!state.closing) event.preventDefault();
    });
    chrome.runtime = {sendMessage:async msg => {
      if (msg.type === 'live-guard-invalidate') { state.invalidations++; return {ok:true}; }
      if (msg.type !== 'live-guard') throw Error('unexpected guard request');
      if (++state.reads === 1) await new Promise(resolve => { window.releaseFirstRead = resolve; });
      return {ok:true, account, symbol, identityChannel:channel, observedAt:Date.now(), validUntil:Date.now()+5000,
        mode:'net', position:'0', rules:[{label:'待機',status:state.ruleStatus,until:Date.now()+60000}]};
    }};
    document.querySelector('#orderForm').addEventListener('click', e => {
      if (e.target.matches('button')) state.submissions++;
    });
    PerpAtlasGuard.mount({container:document.querySelector('#mount'), venue:'bulk', symbol, active:() => true,
      getOrder:() => ({input:document.querySelector('#quantity'), unit:symbol, rawValue:'2', value:2,
        status:state.closing ? 'closing' : 'bound'}),
      onEntry:async (entry,receipt,activation) => {
        if (!await activation) return {openedConfirmation:true};
        state.saved.push(entry);
        return true;
      }});
  }, address);
  await page.getByText('休止ルール',{exact:true}).click();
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
  await page.getByRole('button',{name:'Sell / Short'}).evaluate(el => el.disabled = true);
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 買いのみ休止');
  await page.evaluate(() => {
    const help = document.createElement('aside');
    help.setAttribute('role', 'dialog');
    help.setAttribute('aria-modal', 'false');
    help.textContent = 'Keyboard shortcuts';
    document.body.append(help);
  });
  await page.clock.fastForward(1050);
  assert.equal(await header.textContent(), '休止ルール · 買いのみ休止', 'unrelated non-modal help does not change the preview');
  await buy.click();
  assert.deepEqual(await counts(), [2,2], 'verified buy remains paused with help open');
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
    await page.evaluate(({address,channel,symbol}) => {
      document.querySelector('#perps-market-sidebar button').setAttribute('aria-label','Select BTC market');
      document.querySelector('#submit span').textContent = 'Long/Buy 0.050000000000000001 BTC';
      const binding = PerpAtlasBinding.create();
      binding.pick(symbol);
      chrome.runtime = {sendMessage:async msg => {
        if (msg.type === 'live-guard') return {ok:true, account:address, symbol, identityChannel:channel,
          observedAt:Date.now(), validUntil:Date.now()+5000, mode:'hedge',
          rules:[{label:'日次',status:'active',until:Date.now()+60000}]};
        if (msg.operation === 'start') return {ok:true, token:'fixture'};
        if (msg.operation === 'pause') { window.savedPause = msg; return {ok:true}; }
        throw Error('Unexpected guard request');
      }};
      PerpAtlasGuard.mount({container:document.body, venue:'jupiter', symbol,
        active:() => true, getOrder:() => binding.orderSnapshot()});
    }, {address,channel,symbol});
    await page.getByLabel('Collateral amount').click();
    await page.getByText('休止ルール', {exact:true}).click();
    await page.getByLabel('取引口座の公開アドレス').fill(address);
    await page.getByLabel('日次損失上限（USD）').fill('1');
    await page.getByRole('button',{name:'このタブで有効にする'}).click();
    assert.equal(await page.locator('summary').textContent(), '休止ルール · 待機条件に到達');
    await page.locator('#journal-toggle').click();
    await page.locator('#submit').click();
    assert.equal(await page.evaluate(() => window.savedPause?.quantity), '0.050000000000000001');
  }
  await page.evaluate(() => {
    document.querySelector(
      'header button'
    ).__reactProps$fixture.children[1].props.children[0].props.children.props.address =
      '11ZZZZZZZZZZZZZZZZZZZZZZZZZZZZ11';
  });
  assert.equal(await test(), false); // Same visible 2+2 characters, different full public key.
}

(async () => {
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
      'PASS native order guard: exact reversal, reductions, cancellation, account switches, stale evidence and Jupiter account identity.'
    );
  } finally {
    await browser.close();
  }
})().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
