// Installed MV3 path with a synthetic Pacifica account and public-API responses.
const assert = require('node:assert/strict');
const { launchInstalled, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');
const venue = 'https://app.pacifica.fi/trade/SOL', account = '11111111111111111111111111111111';
const pacificaTicket = `<header><div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu"
  aria-expanded="false" title="${account}">Account</button></div></header><form id="placeorder-section" onsubmit="return false">
  <div role="group" data-segmented-control="direction"><button type="button" aria-pressed="true">Buy SOL</button>
  <button type="button" aria-pressed="false">Sell SOL</button></div><input placeholder="Amount">
  <div class="flex"><button type="submit" class="flex-1">Long / Buy</button></div>
  </form><button type="button">Cancel order</button>`;
const jupiterTicket = `<div id="app-root"><div><header><button><div class="ml-2 flex items-center">
  <span><span translate="no">11…11</span></span><span class="ph--caret-down-bold">▾</span></div></button></header></div></div>
  <aside id="perps-market-sidebar"><button aria-current="true" aria-label="Select SOL market">SOL</button></aside>
  <section><div role="radiogroup" aria-label="Trade side"><button role="radio" aria-label="Long">Long</button></div>
  <input inputmode="decimal" aria-label="Collateral amount" value="1">
  <button type="button"><span aria-live="polite" aria-atomic="true">Long/Buy 1 SOL</span></button>
  <button type="button">Close position</button></section>`;

async function checkPage() {
  const { chromium } = require('playwright');
  const { launchOptions } = require('./extension-browser.cjs');
  const browser = await chromium.launch(launchOptions(false, true, 'en-US'));
  const pages = new Map(), requests = [], replies = [], addresses = [], pending = [];
  let handle, holdReads = false, capExample = false;
  const id = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', updated = Date.now() - 5000;
  // Relay Chrome's documented message/scripting surfaces between actual DOM
  // pages and the production worker; all venue API responses are synthetic.
  globalThis.chrome = { runtime: { id, getURL:file => 'chrome-extension://' + id + '/' + file, onMessage: { addListener: fn => { handle = fn; } } },
    action: { onClicked: { addListener() {} } },
    tabs: { get: async id => ({ id, url: pages.get(id).url() }),
      query: async () => [...pages].map(([id, p]) => ({ id, url: p.url() })),
      sendMessage: (id, message) => pages.get(id).evaluate(m => {
        window.receivers.forEach(fn => fn(m));
        if (m.type === 'account-erased') { tracker.eraseAccount(m.account); return {invalidated:true}; }
      }, message) },
    scripting: { async executeScript({ target, func, args }) {
      const result = await pages.get(target.tabId).evaluate(({ fn, args }) => (0, eval)('(' + fn + ')')(...args),
        { fn: func.toString(), args });
      return [{ documentId: target.documentIds[0], result }];
    } } };
  // This adapter-only harness starts with an empty deletion journal. The
  // erasure suite exercises the persistent browser database and worker restart.
  globalThis.indexedDB = {open() {
    const req = {result:{transaction(store) {
      assert.equal(store,'journalMeta');
      const tx = {objectStore:()=>({get:()=>({result:undefined})})};
      queueMicrotask(()=>tx.oncomplete());
      return tx;
    }}};
    queueMicrotask(()=>req.onsuccess());
    return req;
  }};
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async (url, options) => {
    const u = new URL(url);
    addresses.push(u.searchParams.get('account') ?? u.searchParams.get('walletAddress'));
    if (holdReads) await new Promise(resolve => pending.push({ resolve, signal: options.signal }));
    if (u.hostname === 'api.pacifica.fi') {
      const data = u.pathname.endsWith('/positions') ? [{ symbol: 'SOL', amount: capExample ? '8' : '2', entry_price: '80', side: 'bid',
        isolated: false, created_at: updated, updated_at: updated }] : capExample && u.pathname.endsWith('/orders') ?
          [{ symbol:'SOL', order_id:82, side:'bid', order_type:'limit', reduce_only:false, initial_amount:'3',
            filled_amount:'1', cancelled_amount:'0', created_at:updated, updated_at:updated }] : [];
      return Response.json({ success: true, data, last_order_id: 100 });
    }
    assert.equal(u.hostname, 'perps-api.jup.ag');
    return Response.json({ dataList: [], count: 0 });
  };
  function release() { holdReads = false; for (const p of pending.splice(0)) p.resolve(); }
  async function pageFor(tab, exchange, url, html) {
    const page = await browser.newPage(); pages.set(tab, page);
    await page.route('**/*', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: html }));
    await page.goto(url);
    await page.exposeFunction('send', (type, args = {}) => new Promise(resolve => {
      const msg = { type, path: new URL(page.url()).pathname, ...args };
      requests.push({ tab, msg });
      handle(msg, { id, url: page.url(), frameId: 0, tab: { id: tab }, documentId: 'document-' + tab }, res => {
        replies.push({ tab, type, res }); resolve(res);
      });
    }));
    await page.evaluate(() => {
      window.receivers = new Set();
      window.chrome = { runtime: { onMessage: { addListener: fn => receivers.add(fn), removeListener: fn => receivers.delete(fn) } } };
    });
    for (const file of ['i18n-core', 'history-market', 'order-decision', 'live-direction', 'jupiter-binding',
      'position-change', 'live-guard-ui', 'position-cap', 'position-cap-ui', 'account-snapshot-ui'])
      await page.addScriptTag({ path: require('node:path').join(__dirname, '../extension/' + file + '.js') });
    await page.evaluate(({ exchange, account }) => {
      if (exchange === 'jupiter') document.querySelector('header button').__reactProps$fixture = { children: [null,
        { type: 'div', props: { children: [{ props: { children: { props: { address: account, charsStart: 2, charsEnd: 2 } } } },
          { type: 'span', props: { className: 'ph--caret-down-bold' } }] } }] };
      window.change = PerpAtlasPositionChange.create({ symbol: 'SOL', overlay: true });
      document.body.append(change.root); change.root.open = true;
      window.panelOpen = true;
      window.tracker = PerpAtlasAccountSnapshot.mount({ change, venue: exchange, symbol: 'SOL', active: () => true,
        panelOpen: () => panelOpen, send, getOrder:() => {
          const input = document.querySelector('[placeholder="Amount"]');
          return { ...PerpAtlasDirection.pacificaOrder(input), input, unit:'SOL', rawValue:input.value,
            positionOrder:{size:{kind:'base'}, ticket:{operation:'net'}} };
        } });
      PerpAtlasAccountSnapshot.observeNativeActions(exchange, () => { tracker.afterOrder(); void send('live-account-changed'); });
    }, { exchange, account });
    const accountPicker = page.locator('#change-account');
    assert.equal(await accountPicker.locator('fieldset').isVisible(), false);
    await accountPicker.locator(':scope > summary').click();
    return page;
  }
  const track = p => p.getByRole('button', { name: 'このタブで自動取得' }).click();
  const held = p => p.waitForFunction(() => document.querySelector('#change-held').disabled);
  const stopped = p => p.waitForFunction(() => !document.querySelector('#change-held').disabled &&
    ![...document.querySelectorAll('button')].find(b => b.textContent === 'このタブで自動取得').disabled);
  const snapshotReplies = () => replies.filter(r => r.type === 'live-account-snapshot');
  const setPacificaMarket = (p, symbol) => p.locator('[data-segmented-control] button').evaluateAll((buttons, s) => {
    buttons[0].textContent = 'Buy ' + s; buttons[1].textContent = 'Sell ' + s;
  }, symbol);
  try {
    await import('../extension/background.js');
    const a = await pageFor(1, 'pacifica', venue, pacificaTicket);
    const b = await pageFor(2, 'pacifica', venue, pacificaTicket);
    capExample = true;
    await a.locator('#placeorder-section').evaluate(form => {
      form.insertAdjacentHTML('beforeend', '<button type="button" aria-label="Order Type: Limit" aria-haspopup="menu">Limit</button>' +
        '<button type="button" role="switch" aria-label="Reduce Only" aria-checked="false"></button>' +
        '<button type="button" role="switch" aria-label="TP/SL" aria-checked="false"></button>');
    });
    await a.getByPlaceholder('Amount').fill('2');
    await track(a); await held(a);
    const cap = a.locator('#position-cap');
    await cap.locator('summary').first().click();
    await cap.locator('input').nth(0).fill('10');
    await cap.locator('input').nth(1).fill('0.01');
    await cap.locator('button').click();
    const report = cap.locator('[role="status"] .private-amount');
    assert.match(await report.getAttribute('aria-label'), /反例あり.*#82.*10 SOL.*今回.*12 SOL.*[+]10 \/ -10 USD/);
    await a.getByPlaceholder('Amount').fill('0.003');
    await pauseUntil(async () => (await report.getAttribute('aria-label')).includes('判定保留'));
    await a.getByRole('button',{name:'取得を停止'}).click();
    assert.equal(await report.count(), 0);
    assert.equal(await cap.locator('input').first().inputValue(), '');
    capExample = false;
    await a.locator('#change-held').fill('7');
    const beforeMarketMismatch = addresses.length;
    await setPacificaMarket(a, 'BTC');
    await track(a); await stopped(a); assert.equal(addresses.length, beforeMarketMismatch);
    await setPacificaMarket(a, 'SOL');
    await track(a); await held(a);
    assert.equal(await a.locator('#change-held').inputValue(), '2');
    assert.equal(await a.locator('#change-basis').inputValue(), '80');
    await a.getByPlaceholder('Amount').click(); await a.getByRole('button', { name: 'Sell SOL' }).click();
    assert.equal(await a.locator('#change-held').isDisabled(), true);
    assert.equal(requests.filter(r => r.msg.type === 'live-account-changed').length, 0);
    await b.getByRole('button', { name: 'Long / Buy' }).click(); await stopped(a);
    await track(a); await held(a);
    await b.locator('#placeorder-section').evaluate(form=>form.requestSubmit());
    await stopped(a);
    await track(a); await held(a);
    await b.locator('#placeorder-section').evaluate(form=>{
      form.insertAdjacentHTML('beforeend','<button type="submit">Send order</button>');
    });
    await b.getByRole('button',{name:'Send order'}).click();
    await stopped(a);
    assert.equal(await a.locator('#change-held').inputValue(), '7');
    const fromB = requests.filter(r => r.tab === 2);
    assert.ok(fromB.length && fromB.every(r => r.msg.type === 'live-account-changed' &&
      Object.keys(r.msg).sort().join(',') === 'path,type'));
    const erase = address => new Promise(resolve => handle({type:'erase-account-notice',venue:'pacifica',account:address,markets:['pacifica/SOL']},
      {id,frameId:0,tab:{id:9},url:chrome.runtime.getURL('dashboard.html')},resolve));
    await track(a); await held(a);
    await erase('So11111111111111111111111111111111111111112');
    assert.equal(await a.locator('#change-held').isDisabled(),true);
    await erase(account);
    await stopped(a);
    assert.equal(await a.locator('fieldset > label input').inputValue(),'');
    holdReads = true;
    await track(a);
    await pauseUntil(()=>pending.length,3000,'private lookup in progress before erasure');
    await erase(account);
    assert.equal(pending[0].signal.aborted,true);
    release();
    await stopped(a);
    await track(a); await held(a);
    await setPacificaMarket(a, 'BTC'); await stopped(a);
    await setPacificaMarket(a, 'SOL');
    for (const action of ['cancel', 'market', 'close lookup', 'collapse', 'destroy']) {
      const count = snapshotReplies().length;
      holdReads = true; await track(a);
      await pauseUntil(() => pending.length, 3000, 'in-flight private lookup');
      if (action === 'cancel') await b.getByRole('button', { name: 'Cancel order' }).click();
      if (action === 'market') await setPacificaMarket(a, 'BTC');
      if (action === 'close lookup') await a.locator('#change-account > summary').click();
      if (action === 'collapse') await a.evaluate(() => { window.panelOpen = false; tracker.pause(); });
      if (action === 'destroy') await a.evaluate(() => tracker.destroy());
      if (action !== 'market') await pauseUntil(() => pending[0].signal.aborted, 3000, 'worker aborted old request');
      release();
      await pauseUntil(() => snapshotReplies().length > count, 3000, 'old reply completed');
      assert.equal(snapshotReplies().at(-1).res.ok, false, action);
      await stopped(a);
      if (action === 'market') await setPacificaMarket(a, 'SOL');
      if (action === 'close lookup') await a.locator('#change-account > summary').click();
      if (action === 'collapse') {
        const n = requests.filter(r => r.msg.type === 'live-account-snapshot').length;
        await a.clock.install(); await a.clock.runFor(5500);
        assert.equal(requests.filter(r => r.msg.type === 'live-account-snapshot').length, n);
        await a.evaluate(() => { window.panelOpen = true; });
      }
    }
    const j = await pageFor(3, 'jupiter', 'https://jup.ag/perps/long/SOL', jupiterTicket);
    await j.locator('fieldset input').first().fill(account);
    const ticker = j.locator('[aria-live="polite"][aria-atomic]');
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 BTC');
    let n = addresses.length; await track(j); await stopped(j); assert.equal(addresses.length, n);
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 SOL');
    holdReads = true; await track(j); await pauseUntil(() => pending.length);
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 BTC'); release(); await stopped(j);
    assert.equal(snapshotReplies().at(-1).res.ok, false);
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 SOL'); await track(j);
    await j.waitForFunction(() => document.querySelector('fieldset [role="status"]').textContent.includes('Jupiter'));
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 BTC'); await stopped(j);
    await ticker.evaluate(n => n.textContent = 'Long/Buy 1 SOL');
    const j2 = await pageFor(4, 'jupiter', 'https://jup.ag/perps/short/SOL', jupiterTicket);
    const changedByJ2 = () => requests.filter(r => r.tab === 4 && r.msg.type === 'live-account-changed').length;
    const published = () => j.waitForFunction(() => document.querySelector('fieldset [role="status"]').textContent.includes('Jupiter'));
    const nativeDialog = (heading, action) => j2.evaluate(({heading, action}) => {
      document.querySelector('dialog')?.remove();
      const dialog = document.createElement('dialog');
      dialog.setAttribute('aria-labelledby', 'dialog-title');
      dialog.innerHTML = '<h2 id="dialog-title"></h2><form><button type="button"><span></span></button></form>' +
        '<button type="button">Close</button><button type="button">Cancel</button><button type="button">Dismiss</button>';
      dialog.querySelector('h2').textContent = heading;
      dialog.querySelector('span').textContent = action;
      if (action === 'Replace Order') dialog.querySelector('form button').type = 'submit';
      dialog.querySelector('form').onsubmit = event => event.preventDefault();
      document.body.append(dialog);
      dialog.showModal();
    }, { heading, action });
    const actionButton = name => j2.getByRole('dialog').getByRole('button', { name, exact: true });

    await track(j); await published();
    await j2.getByRole('button', { name: 'Close position', exact: true }).click(); await stopped(j);
    await track(j); await published();
    await nativeDialog('Close Position', 'Close Long');
    const before = changedByJ2();
    for (const label of ['Close', 'Cancel', 'Dismiss']) await actionButton(label).click();
    await actionButton('Close Long').evaluate(button => button.click());
    await nativeDialog('Display settings', 'Confirm'); await actionButton('Confirm').click();
    await j2.locator('dialog form').evaluate(form=>form.requestSubmit());
    assert.equal(changedByJ2(), before);
    assert.equal(await j.locator('fieldset .private-amount').count(), 1);
    await nativeDialog('Close Position', 'Close Long'); await actionButton('Close Long').click(); await stopped(j);
    assert.equal(await j.locator('fieldset .private-amount').count(), 0);
    await track(j); await published();
    await nativeDialog('Replace order','Save Changes');
    await j2.locator('dialog form').evaluate(form=>form.requestSubmit());
    await stopped(j);
    for (const [heading, name] of [['Close Position', 'Close Position'], ['Close Position', 'Close Short'],
      ['Edit limit order', 'Modify Order'], ['Modify order', 'Save Changes'], ['Replace order', 'Confirm'],
      ['Replace order', 'Replace Order']]) {
      const count = snapshotReplies().length;
      holdReads = true; await track(j); await pauseUntil(() => pending.length);
      await nativeDialog(heading, name); await actionButton(name).press('Enter');
      await pauseUntil(() => pending[0].signal.aborted, 3000, 'in-flight lookup invalidated by ' + name);
      release(); await pauseUntil(() => snapshotReplies().length > count);
      assert.equal(snapshotReplies().at(-1).res.ok, false, name);
      await stopped(j);
    }
    assert.ok(requests.filter(r => r.tab === 4).every(r => r.msg.type === 'live-account-changed' &&
      Object.keys(r.msg).sort().join(',') === 'path,type'));
    assert.ok(addresses.every(value => value === account));
    await a.evaluate(() => {
      const position = { side: 'long', quantity: '1', basis: '90', basisQuote: 'USD' };
      change.sync({ reference: '100', referenceQuote: 'USDC', orderSide: 'short', order: '1', fee: '0', slip: '0' });
      change.setHolding(position);
    });
    assert.equal(await a.locator('#change-reference').inputValue(), '');
    assert.equal(await a.locator('[data-change-value="realized"]').count(), 0);
    await a.locator('#change-reference').fill('97');
    await a.evaluate(() => change.setHolding({ side: 'long', quantity: '1', basis: '90', basisQuote: 'USDC' }));
    assert.match(await a.locator('#change-full [data-change-value="realized"]').getAttribute('aria-label'), /10.00 USDC/);
    await a.evaluate(() => change.setHolding(null)); assert.equal(await a.locator('#change-reference').inputValue(), '');
    console.log('PASS Pacifica and Jupiter ticket markets before/after reads and during use, currency checks, two-tab entry, cancellation, close/modify/replace confirmations and unrelated dismissals, collapse/destroy and worker cancellation');
  } finally { release(); await browser.close(); globalThis.fetch = originalFetch; delete globalThis.chrome; delete globalThis.indexedDB; }
}

(async () => {
  if (process.argv.includes('--page')) return checkPage();
  const browser = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    let reads = 0;
    const updated = Date.now() - 5000;
    await browser.route(/^https?:/, async route => {
      const url = new URL(route.request().url());
      if (url.href === venue) return route.fulfill({ contentType: 'text/html', body:
        '<style>#placeorder-section { margin-left: 50vw }</style>' + pacificaTicket.replace('<input placeholder="Amount">', `
          <button type="button" aria-label="Order Type: Limit" aria-haspopup="menu">Limit</button>
          <div><input placeholder="Amount" value="1"><div><span>SOL</span></div></div>
          <button type="button" role="switch" aria-label="Reduce Only" aria-checked="false"></button>
          <button type="button" role="switch" aria-label="TP/SL" aria-checked="false"></button>`) });
      if (url.host === 'api.pacifica.fi' && url.searchParams.get('account') === account) {
        reads++;
        const data = url.pathname.endsWith('/positions') ?
          [{ symbol: 'SOL', amount: '2', entry_price: '80', side: 'bid', isolated: false, created_at: updated - 5, updated_at: updated }] : [];
        return route.fulfill({ json: { success: true, data, last_order_id: 100 } });
      }
      return route.fulfill({ status: 503, body: 'offline' });
    });
    // The independent activity preview reads /positions too. Disable it
    // here to measure only the ticket's explicit tracking consent.
    const { worker } = await workerInfo(browser);
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/auto-history': false }));
    const page = await browser.newPage();
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit('SOL');
    await panel.click('#pick-size');
    await page.getByPlaceholder('Amount').click();
    await page.evaluate(() => document.body.insertAdjacentHTML('beforeend', `
      <table aria-label="Positions">
        <thead><tr><th>Token</th><th>Side</th><th>Size</th><th>Entry</th><th>Mark</th></tr></thead>
        <tbody><tr><td>SOL</td><td>Short</td><td>9 SOL</td><td>85</td><td>81</td></tr></tbody>
      </table>`));
    await panel.manage();
    await pauseUntil(() => panel.read(root => root.querySelector('#change-held').value === '9' &&
      root.querySelector('#change-full [data-change-value=realized]')?.ariaLabel.endsWith(' USDC')),
      3000, 'local screen estimate without a wallet query');
    await panel.click('#change-manual');
    await panel.read(root => {
      root.querySelector('#position-change').open = true;
      root.querySelector('#change-account').open = true;
      const manual = root.querySelector('#change-held');
      manual.value = '7';
      manual.dispatchEvent(new Event('input'));
    });
    assert.equal(reads, 0);
    await panel.click('Track in this tab');
    await pauseUntil(() => panel.read(root => root.querySelector('#change-held').disabled &&
      root.querySelector('#change-held').value === '2'), 10000, 'verified position on the ticket');
    assert.equal(await panel.read(root => root.querySelector('#change-basis').value), '80');
    assert.ok(await panel.read(root => root.getElementById('change-screen').hidden &&
      root.getElementById('change-manual').hidden), 'verified holdings take priority over the screen');
    assert.ok(reads >= 6);
    await panel.read(root => {
      const cap = root.querySelector('#position-cap');
      cap.open = true;
      const [limit, increment] = cap.querySelectorAll('input');
      limit.value = '4';
      increment.value = '1';
    });
    assert.match(await panel.read(root => root.querySelector('#position-cap').textContent),
      /Proved under model assumptions.*PositionCap v1.*position-cap.js/);
    await panel.click('Save and check while tracking');
    // Read before yielding to a timer. The bound size change must invalidate
    // the old verdict even if the next action immediately submits the ticket.
    const [before, after] = await panel.read(root => {
      const response = () => root.querySelector('#position-cap [role="status"] .private-amount')?.getAttribute('aria-label');
      const initial = response();
      const size = document.querySelector('[placeholder="Amount"]');
      size.value = '3';
      size.dispatchEvent(new Event('input', {bubbles:true}));
      return [initial, response()];
    });
    assert.match(before, /No counterexample in range.*Combined pass/);
    assert.match(after, /Counterexample.*Combined over cap.*5 SOL/);
    await page.locator('button[aria-label="Switch account"]').evaluate(b => b.title = 'So11111111111111111111111111111111111111112');
    await pauseUntil(() => panel.read(root => !root.querySelector('#change-held').disabled &&
      root.querySelector('#change-held').value === '7'), 2500, 'manual size restored after account switch');
    console.log('PASS installed snapshot consent, worker lookup, USDC holding and account switch');
  } finally { await browser.close(); }
})().catch(error => { console.error(error); process.exitCode = 1; });
