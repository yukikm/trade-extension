// Installed MV3 extension, synthetic account fixtures. No wallet or external I/O.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const tickets = {
  phoenix: ['https://www.phoenix.trade/SOL', `
    <div data-testid="market-selector-controls"><button role="combobox">SOL 25x</button></div>
    <section role="tabpanel" id="desktop-content-orderEntry" data-state="active">
      <button id="margin">Cross</button>
      <div role="tablist"><button role="tab" aria-selected="true">Market</button>
        <button role="tab" aria-selected="false">Limit</button></div>
      <div role="radiogroup"><button role="radio" aria-checked="true">Long/Buy</button>
        <button role="radio" aria-checked="false">Short/Sell</button></div>
      <div data-disabled="false" data-state="default">
        <div><label for="order-size-input"><span>Order Size</span></label>
          <div data-input-frame-action="true"><button>SOL</button></div></div>
        <div data-input-frame-control="true"><span><input id="order-size-input" inputmode="decimal" value="1.5"></span></div>
      </div>
      <button role="checkbox" id="reduce" aria-checked="false">Reduce Only</button>
      <button role="checkbox" aria-checked="false">Take Profit / Stop Loss</button>
      <button id="entry">Place Order</button>
    </section>`],
  gmtrade: ['https://gmtrade.xyz/trade/SOL-USD', `
    <div class="trade-header"><div class="market-selector"><div class="token-info">
      <span class="token-symbol">SOL/USD[USDC-USDC]</span></div></div></div>
    <div class="tradeBox-exchangeForm">
      <div class="tradeBox-exchangeForm-marketTypeCom"><div class="tabs"><button class="tab tabSelected">Long</button></div>
        <div class="trade-type-tabs"><button class="trade-type-tab-selected">Market</button></div></div>
      <div class="tradeBox-exchangeForm-sizeInputCom"><div class="box"><label>Size</label><div class="item">
        <div class="item-input"><input inputmode="decimal" value="1.5"><div class="item-select--sizeUnit"><span>SOL</span></div></div>
      </div></div></div>
      <div class="tradeBox-exchangeForm-profitLossGtCom"><div class="profitLoss">
        <span class="profitLoss-label">Take Profit / Stop Loss</span>
        <div class="toggle-switch-wrapper"><div class="toggle-switch"><button class="toggle-switch-handle">Off</button></div></div>
      </div></div>
      <div class="tradeBox-exchangeForm-buttonDiv"><button type="submit" data-qa="confirm-trade-button" id="entry">Long SOL</button></div>
    </div>`],
};
async function run(venue, symbol) {
  const { account, guardFixtures } = await import('../test/venue-guard-fixtures.js');
  const phoenix = venue === 'phoenix';
  const tr = (ja,en) => phoenix ? ja : en;
  const browser = await launchInstalled(tr('ja-JP','en-US'), ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const { worker } = await workerInfo(browser);
    const [url, html] = tickets[venue].map(s => s.replaceAll('SOL', symbol));
    await browser.route(/^https?:/, route => route.request().url() === url ?
      route.fulfill({contentType:'text/html', body:'<main style="margin:120px 0 0 45vw">' + html + '</main>'}) : route.abort());
    await worker.evaluate(data => {
      let granted = false;
      chrome.permissions.contains = async () => granted;
      // Chrome itself checks for a transient user gesture, even for an
      // already-required host. Probe that path without granting new access.
      const request = chrome.permissions.request.bind(chrome.permissions);
      chrome.permissions.request = async ({origins}) => granted = origins.length === 1 &&
        origins[0] === 'https://gmx-solana-sqd.squids.live/*' &&
        await request({origins:['https://gmtrade.xyz/*']});
      globalThis.fetch = async (url, options) => {
        const { hostname, pathname } = new URL(url);
        if (granted && hostname === 'gmx-solana-sqd.squids.live' &&
            JSON.parse(options.body).variables.owner === data.summary.userPubkey)
          return Response.json({data:{tradeEvents:data.tradeEvents}});
        if (hostname !== 'perp-api.phoenix.trade') throw Error('Network disabled');
        if (pathname.includes('/trader/state/')) return Response.json(data.state);
        if (!pathname.includes('/positions')) throw Error('Network disabled');
        return Response.json({data:pathname.endsWith('/trades') ? data.fills : [data.summary], hasMore:false, nextCursor:null});
      };
    }, guardFixtures(Date.now()));
    const page = await browser.newPage();
    await page.goto(url);
    await page.evaluate(({account, phoenix}) => {
      window.clicks = 0;
      const button = document.querySelector('#entry');
      button.addEventListener('click', () => { window.clicks++; });
      const root = {stateNode:{}};
      root.stateNode.current = root;
      const node = button.__reactFiber$fixture = { stateNode:button, memoizedProps:{onClick:() => {}} };
      if (phoenix) {
        const model = window.model = {type:'submit-order', submitState:'placeOrder', isSubmissionSupported:true,
          isTwapReplacement:false, isTrading:false, tradingSide:'buy', onClick:() => {}};
        const bridge = window.bridge = {initialState:null, activeAuthority:account};
        node.return = { memoizedProps:{children:[null, {props:{model}}]},
          return:{memoizedProps:{value:{projectionStore:{}, activeAuthorityRef:{current:account}}},
            return:{memoizedProps:bridge, return:root}}};
      } else {
        const key = () => ({ _bn:{negative:0, words:[0], length:1} });
        const wallet = window.wallet = {publicKey:key(), connected:true, connecting:false, disconnecting:false};
        const owner = window.owner = {provider:{}, active:true, owner:key()};
        const model = window.model = {marketDirection:'Long', marketType:'Market', btnDisabled:false, isForbiddenTrade:false};
        node.return = {memoizedProps:{qa:'confirm-trade-button'},
          return:{memoizedProps:{className:'tradeBox-exchangeForm-buttonDiv'}, return:{
            dependencies:{firstContext:{memoizedValue:wallet, next:{memoizedValue:owner}}},
            memoizedState:{memoizedState:model}, return:root}}};
      }
    }, {account,phoenix});
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.setUnit(symbol);
    await panel.click('#pick-size');
    await page.locator('main input').click();
    await panel.read((root, [header, accountLabel, lossLabel, account]) => {
      const box = [...root.querySelectorAll('details')].find(el => el.querySelector('summary')?.textContent === header);
      box.open = true;
      for (const [label,value] of [[accountLabel,account],[lossLabel,'2.2']]) {
        const input = [...box.querySelectorAll('label')].find(el => el.textContent === label).querySelector('input');
        input.value = value;
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    }, [tr('休止ルール','Order safeguards'),tr('取引口座の公開アドレス','Public trading account address'),
      tr('待機を始める決済損失（USD）','Loss on close that triggers a pause (USD)'),account]);
    const seen = text => pauseUntil(() => panel.read((root, text) => root.textContent.includes(text), text), 8000, text);
    // A legacy saved daily limit must not prevent enabling this cooldown.
    const savedKey = 'perp-atlas/guard-settings/' + JSON.stringify([venue, account, 0, 0]);
    await worker.evaluate(async ({savedKey, venue, account}) => {
      const config = {account, pdaIndex:0, subaccount:0, dailyLimit:'100', lossThreshold:'2.2',
        cooldownMs:1800000, timeZone:new Date().getUTCHours() === 0 ? 'Asia/Tokyo' : 'UTC'};
      await chrome.storage.local.set({[savedKey]:{venue, config, revision:crypto.randomUUID(), version:3, savedAt:Date.now()}});
    }, {savedKey, venue, account});
    await panel.click(tr('保存した口座を選ぶ', 'Choose a saved account'));
    await pauseUntil(() => panel.read(root => {
      const select = [...root.querySelectorAll('select')].find(el => el.options[1]?.textContent.includes(' · v3'));
      if (!select || select.hidden) return false;
      select.value = '0';
      select.dispatchEvent(new Event('change',{bubbles:true}));
      return true;
    }));
    await seen(tr('保存済みの日次上限は適用されません', 'The saved daily limit does not apply'));
    await panel.click(tr('このタブで有効にする','Enable in this tab'));
    if (!phoenix) {
      await seen('Allow access to GMTrade history first.');
      await panel.click('Allow access to GMTrade history');
    }
    await seen(tr('待機条件に到達','Pause triggered'));
    assert.equal(await worker.evaluate(async key => (await chrome.storage.local.get(key))[key].config.dailyLimit, savedKey), '100');
    // A matching wallet alone cannot make a different order route pausable.
    const route = page.locator(phoenix ? '#margin' : '#entry');
    await route.evaluate((el, text) => el.textContent = text, phoenix ? 'Isolated' : 'Connect Wallet');
    await seen(tr('この注文操作は通過します。', 'This order can proceed.'));
    await route.evaluate((el, text) => el.textContent = text, phoenix ? 'Cross' : 'Long ' + symbol);
    await pauseUntil(() => panel.read((root, text) => !root.textContent.includes(text),
      tr('この注文操作は通過します。', 'This order can proceed.')));
    const submit = async expected => {
      await page.locator('#entry').click();
      assert.equal(await page.evaluate(() => clicks), expected, venue);
    };
    await submit(0);
    await page.evaluate(() => {
      const help = document.createElement('aside');
      help.setAttribute('role', 'dialog');
      help.setAttribute('aria-modal', 'false');
      help.textContent = 'Trading keyboard shortcuts';
      document.body.append(help);
    });
    await panel.click('#journal-toggle');
    await seen(tr('このタブで休止を記録中','Recording pauses in this tab'));
    await submit(0);
    await seen(tr('その後の判断は？','What did you decide?'));
    const records = () => worker.evaluate(async key => (await chrome.storage.local.get(key))[key]?.records, 'perp-atlas/interventions/' + venue + '/' + account);
    assert.equal((await records()).length, 1);
    assert.equal((await records())[0].quantity,'1.5');
    assert.equal((await records())[0].symbol, symbol);
    assert.equal((await records())[0].ruleVersion,3);
    assert.equal((await records())[0].dailyUntil,null);
    // An explicit new daily limit should work even without a cooldown.
    await panel.read((root, [dailyText, lossText]) => {
      for (const [label,value] of [[dailyText,'2.2'],[lossText,'']]) {
        const input = [...root.querySelectorAll('label')].find(el => el.textContent === label).querySelector('input');
        input.value = value;
        input.dispatchEvent(new Event('input',{bubbles:true}));
      }
    }, [tr('当日決済分の損失上限（USD）','Daily closed-position loss limit (USD)'),
      tr('待機を始める決済損失（USD）','Loss on close that triggers a pause (USD)')]);
    await panel.click(tr('この端末に条件を保存','Save settings on this device'));
    await seen(tr('変更を確定する','Confirm changes'));
    await panel.click(tr('変更を確定する','Confirm changes'));
    await seen(tr('本日決済の合計','Today’s closed positions'));
    await submit(0);
    await pauseUntil(async () => (await records())?.length === 2);
    const daily = (await records())[0];
    assert.equal(daily.ruleVersion,4);
    assert.equal(daily.dailyBasis,'closed-positions');
    assert.equal(daily.cooldownUntil,null);
    assert.ok(daily.dailyUntil > daily.at);
    // Scripted clicks allow exercising multiple fail-open branches against
    // the same unexpired observation without recording any synthetic action.
    await page.evaluate(phoenix => {
      const button = document.querySelector('#entry');
      const attempt = (change, restore) => {
        const before = clicks;
        change();
        button.click();
        if (clicks !== before + 1) throw Error('Unexpected pause: ' + change);
        restore();
      };
      if (phoenix) {
        const margin = document.querySelector('#margin'), reduce = document.querySelector('#reduce');
        attempt(() => margin.textContent = 'Isolated', () => margin.textContent = 'Cross');
        attempt(() => reduce.setAttribute('aria-checked','true'), () => reduce.setAttribute('aria-checked','false'));
        attempt(() => model.isTwapReplacement = true, () => model.isTwapReplacement = false);
      } else {
        attempt(() => model.marketDirection = 'Short', () => model.marketDirection = 'Long');
        attempt(() => wallet.disconnecting = true, () => wallet.disconnecting = false);
        attempt(() => owner.owner._bn.words[0] = 1, () => owner.owner._bn.words[0] = 0);
      }
      button.click();
      if (clicks !== 3) throw Error('A matching account should still pause');
      if (phoenix) bridge.activeAuthority = '1'.repeat(31) + '2';
      else wallet.publicKey._bn.words[0] = 1;
    }, phoenix);
    await submit(4);
    assert.equal((await records()).length, 2);
    console.log('PASS ' + venue + ' ' + symbol + ': installed cooldown, final-close daily limit, opt-in journal and native account/order changes');
  } finally {
    await browser.close();
  }
}
(async () => { for (const venue of ['phoenix', 'gmtrade']) for (const symbol of ['SOL','BTC','ETH']) await run(venue,symbol); })()
  .catch(error => { console.error(error); process.exitCode = 1; });
