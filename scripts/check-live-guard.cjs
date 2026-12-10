// Browser regression using isolated synthetic account/order fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');
const address = '11111111111111111111111111111111';

async function pacifica(page) {
  await page.route('https://app.pacifica.fi/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
    <header><div class="desktop:shrink-0"><button id="switch" aria-haspopup="menu" aria-expanded="false" aria-label="Switch account" title="${address}">11…11</button></div></header>
    <main id="placeorder-section">
      <div role="group" data-segmented-control="direction">
        <button type="button" aria-pressed="false">Buy SOL</button><button type="button" aria-pressed="true">Sell SOL</button>
      </div>
      <button aria-label="Order Type: Market" aria-haspopup="menu">Market</button>
      <div><input id="qty" inputmode="decimal" placeholder="Amount" value="3"><div><span>SOL</span></div></div>
      <button id="reduce" role="switch" aria-label="Reduce Only" aria-checked="false">Reduce Only</button>
      <button role="switch" aria-label="TP/SL" aria-checked="false">TP/SL</button>
      <div class="flex"><button type="button" id="entry" class="flex-1">Short / Sell</button></div>
      <button type="button" id="cancel">Cancel order</button>
    </main><div id="mount"></div>`,
    })
  );
  await page.goto('https://app.pacifica.fi/trade/SOL');
  await page.clock.install();
  for (const file of ['order-decision.js', 'live-direction.js', 'live-binding.js', 'live-guard-ui.js'])
    await page.addScriptTag({ path: path.resolve(__dirname, '../extension', file) });
  await page.evaluate(() => {
    window.count = 0;
    window.saved = [];
    const key = document.getElementById('switch').title;
    document.getElementById('entry').onclick = document.getElementById('cancel').onclick = () => {
      window.count++;
    };
    const binding = PerpAtlasBinding.create();
    binding.pick('SOL');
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
          account: key,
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
      venue: 'pacifica',
      active: () => true,
      getOrder: () => binding.orderSnapshot(),
      onEntry: (entry) => {
        window.saved.push(entry);
        return true;
      },
    });
  });
  await page.locator('#qty').click();
  await page.getByText('休止ルール', { exact: true }).click();
  await page.getByLabel('取引口座の公開アドレス').fill(address);
  await page.getByLabel('待機を始める決済損失（USD）').fill('10');
  await page.getByRole('button', { name: 'このタブで有効にする' }).click();
  await page.waitForFunction(() => !!window.evidence);
  async function expectClick(selector, delta) {
    const count = await page.evaluate(() => window.count);
    await page.locator(selector).click();
    assert.equal(await page.evaluate(() => window.count), count + delta, selector);
  }
  async function refreshEvidence() {
    await page.clock.fastForward(5000);
    await page.waitForFunction(() => evidence.validUntil > Date.now());
  }
  await expectClick('#entry', 0); // 3 SOL sell against +2: reverses.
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
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => window.invalidations[0].account), address);
  await page.locator('#qty').fill('3');
  await expectClick('#entry', 1); // Previous position cannot pause a second order.
  await refreshEvidence();
  await page.locator('#qty').fill('2');
  await expectClick('#entry', 1);
  await refreshEvidence();
  await page.locator('#qty').fill('2.000000000000000001');
  await expectClick('#entry', 0);
  assert.deepEqual(await page.evaluate(() => window.saved), []);
  await page.evaluate(() => {
    window.ruleStatus = evidence.rules[0].status = 'inactive';
  });
  await expectClick('#entry', 1);
  assert.deepEqual(await page.evaluate(() => saved.map((row) => [row.purpose, row.side])), [
    ['reverse', 'short'],
  ]);
  const captured = await page.evaluate(() => {
    const e = saved[0];
    return {account:e.account, eventId:e.eventId, clickedAt:e.clickedAt, quantity:e.rawQuantity, timeZone:e.timeZone};
  });
  assert.equal(captured.account, address);
  assert.match(captured.eventId, /^[\da-f-]{36}$/);
  assert.ok(Number.isSafeInteger(captured.clickedAt));
  assert.equal(captured.quantity, '2.000000000000000001');
  assert.ok(captured.timeZone);
  await refreshEvidence();
  await page.locator('#entry').evaluate((el) => el.click());
  assert.equal(await page.evaluate(() => saved.length), 1); // Scripted click cannot save a plan.
  await page.locator('#qty').fill('2');
  await expectClick('#entry', 1);
  assert.equal(await page.evaluate(() => saved.length), 1);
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
  await expectClick('#entry', 1);
  assert.equal(await invalidations(), beforeSwitch);
  await set('#switch', 'title', address);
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
  await expectClick('#entry:first-child', 1); // Two matching submit paths are ambiguous.
  await page.locator('#entry:last-child').evaluate((el) => el.remove());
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
  await page.getByRole('button', { name: '解除', exact: true }).click();
  await expectClick('#entry', 1);
  await page.evaluate(() => guard.destroy());
}

async function bulkInvalidation(page) {
  await page.route('https://app.bulk.trade/**', route => route.fulfill({contentType:'text/html', body:
    '<main id="orderForm"><input id="quantity" value="2"><button>Buy / Long</button><button>Sell / Short</button></main><div id="mount"></div>'}));
  await page.goto('https://app.bulk.trade/trade/SOL-USD');
  for (const file of ['order-decision.js','bulk-guard-form.js','live-guard-ui.js'])
    await page.addScriptTag({path:path.resolve(__dirname,'../extension',file)});
  await page.evaluate(account => {
    const channel = crypto.randomUUID();
    window.bulkState = {invalidations:0, submissions:0, closing:false, reads:0};
    const state = window.bulkState;
    window.addEventListener('perp-atlas-bulk-wallet-' + channel, event => {
      if (!state.closing) event.preventDefault();
    });
    chrome.runtime = {sendMessage:async msg => {
      if (msg.type === 'live-guard-invalidate') { state.invalidations++; return {ok:true}; }
      if (msg.type !== 'live-guard') throw Error('unexpected guard request');
      if (++state.reads === 1) await new Promise(resolve => { window.releaseFirstRead = resolve; });
      return {ok:true, account, identityChannel:channel, observedAt:Date.now(), validUntil:Date.now()+5000,
        mode:'net', position:'0', rules:[{label:'待機',status:'active',until:Date.now()+60000}]};
    }};
    document.querySelector('#orderForm').addEventListener('click', e => {
      if (e.target.matches('button')) state.submissions++;
    });
    PerpAtlasGuard.mount({container:document.querySelector('#mount'), venue:'bulk', active:() => true,
      getOrder:() => ({input:document.querySelector('#quantity'), unit:'SOL', rawValue:'2', value:2,
        status:state.closing ? 'closing' : 'bound'})});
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
  await buy.click();
  assert.deepEqual(await counts(), [2,2]);
  await page.evaluate(() => { bulkState.closing = true; });
  await buy.click(); // Reduce Only passes even though native identity verification excludes this mode.
  assert.deepEqual(await counts(), [3,3]);
  await page.evaluate(() => { bulkState.closing = false; });
  await buy.click();
  assert.deepEqual(await counts(), [4,4]);
}

async function jupiterIdentity(page) {
  await page.route('https://jup.ag/**', (route) =>
    route.fulfill({
      contentType: 'text/html; charset=utf-8',
      body: `
    <div id="app-root"><div><header><button><div class="ml-2 flex items-center"><span><span translate="no">11…11</span></span>
      <span class="ph--caret-down-bold">▾</span></div></button></header></div></div>`,
    })
  );
  await page.goto('https://jup.ag/perps/long/SOL');
  const { installJupiterGuardIdentity } = await import('../extension/jupiter-guard-identity.js');
  const channel = 'abcd1234-1111-1111-1111-111111111111';
  await page.addScriptTag({ content: installJupiterGuardIdentity.toString() });
  const installed = await page.evaluate(
    ([address, channel]) =>
      installJupiterGuardIdentity(address, channel, location.pathname, Date.now() + 5000),
    [address, channel]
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
    const page = await browser.newPage();
    await pacifica(page);
    await bulkInvalidation(page);
    await jupiterIdentity(page);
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
