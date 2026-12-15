// Installed extension with a synthetic SOL ticket and synthetic settlement
// records. No real wallet, venue, exchange callback or external request.
const assert = require('node:assert/strict');
const { workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const launchGuardBrowser = require('./installed-guard-fixture.cjs');
const account = '1'.repeat(32);
const url = 'https://app.bulk.trade/trade/SOL-USD';
const key = 'perp-atlas/interventions/bulk/' + account;

async function fixture(browser) {
  const at = Date.now() - 10000;
  const hour = new Date(at).getUTCHours();
  const zone = hour < 6 || hour >= 18 ? 'Asia/Tokyo' : 'UTC';
  const fill = (slot, price, fee) => ({
    slot, price, fee, sequence:1, symbol:'SOL-USD', iso:false, taker:account, reasonCode:0,
    timestamp:String(BigInt(at + slot) * 1000000n), isBuy:slot === 1, amount:1,
  });
  const fills = [fill(1, 120, -0.1), fill(2, 100, -0.2)];
  const positions = [{ owner:account, symbol:'SOL-USD', iso:false, openTime:fills[0].timestamp,
    closeTime:fills[1].timestamp, closeSlot:2, sequence:1, quantity:1, totalVolume:2,
    avgOpenPrice:120, avgClosePrice:100, realizedPnl:-20, fees:-0.3, funding:0, closeReason:'normal' }];
  await browser.route(/^https?:/, async route => {
    const req = route.request(), target = new URL(req.url());
    if (req.url() === url) return route.fulfill({ contentType:'text/html', body:`
      <main id="orderForm" style="margin:100px 0 0 40vw">
        <label>Order size in SOL<input type="number" id="size" value="2"></label>
        <button id="buy">Buy / Long</button><button id="sell">Sell / Short</button>
        <button id="cancel">Cancel order</button>
      </main>` });
    if (target.host !== 'mainnet-api1.bulk.trade') return route.abort();
    if (target.pathname === '/api/v1/exchangeInfo')
      return route.fulfill({ json:[{ symbol:'SOL-USD', sizeDecimals:3, sizeIncrement:0.001 }] });
    if (target.pathname !== '/api/v1/account') return route.abort();
    const { user, type } = req.postDataJSON();
    assert.equal(user, account);
    if (type === 'fullAccount')
      return route.fulfill({ json:[{ fullAccount:{ owner:account, kind:'MasterEOA', positions:[], openOrders:[] } }] });
    const data = { fills, positions, fundingHistory:[] }[type];
    assert.ok(data, type);
    return route.fulfill({ json:{ data, page:{ coverage:'complete', startSlot:0, endSlot:3, asOfSlot:3,
      hasMore:false, nextCursor:null } } });
  });
  return zone;
}

async function ticket(browser) {
  const page = await browser.newPage();
  await page.goto(url);
  await page.evaluate(account => {
    const scope = document.getElementById('orderForm'), buy = document.getElementById('buy'), sell = document.getElementById('sell');
    window.clicks = 0;
    scope.addEventListener('click', event => { if (event.target.matches('#buy,#sell')) window.clicks++; });
    const onBuy = () => {}, onSell = () => {};
    const order = { onBuy, onSell, symbol:'SOL-USD', baseSymbol:'SOL', authenticated:true, isMobileView:false,
      isLoading:false, reduceOnly:false, tpslEnabled:false, size:'2', sizeUnit:'BASE', availableMargin:'100',
      isBuyMarginInsufficient:false, isSellMarginInsufficient:false };
    const risk = { owner:account, positions:{} };
    const modal = { instrumentId:'SOL-USD', subaccountAddress:null, isOrderConfirmationOpen:false, pendingOrder:null };
    const root = { stateNode:{} };
    root.stateNode.current = root;
    const riskFiber = { memoizedProps:{}, memoizedState:{ memoizedState:[{ isolatedPro:false, accountRisk:risk,
      crossAccountRisk:risk }, []] }, child:{ memoizedProps:modal }, return:{ stateNode:scope, return:root } };
    buy.__reactProps$test = { onClick:onBuy };
    sell.__reactProps$test = { onClick:onSell };
    buy.__reactFiber$test = { return:{ memoizedProps:order, return:{ memoizedProps:{ activeTab:'market', tabs:[] },
      return:riskFiber } } };
  }, account);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  return page;
}

async function run(locale, calibrated) {
  const browser = await launchGuardBrowser(locale, calibrated ? 'bulk' : null);
  const tr = (ja, en) => locale === 'ja-JP' ? ja : en;
  const errors = [];
  browser.on('weberror', event => errors.push(event.error().message));
  browser.setDefaultTimeout(8000);
  try {
    const { worker, manifest } = await workerInfo(browser);
    await worker.evaluate(language => chrome.storage.local.set({ 'perp-atlas/language': language }), locale.slice(0, 2));
    const zone = await fixture(browser);
    const records = () => worker.evaluate(async key => (await chrome.storage.local.get(key))[key]?.records ?? [], key);
    async function openTab() {
      const page = await ticket(browser);
      const panel = await panelDriver(page);
      async function seen(label) {
        try {
          await pauseUntil(() => panel.read((root, text) =>
            [...root.querySelectorAll('p,summary,button')].some(el => el.checkVisibility() && el.textContent.includes(text)), label), 12000, label);
        } catch (error) {
          const visible = await panel.read(root => [...root.querySelectorAll('p,summary')].filter(el => el.checkVisibility()).map(el => el.textContent));
          throw Error(`${error.message}. Visible status: ${visible.join(' | ')}`);
        }
      }
      const clicks = () => page.evaluate(() => window.clicks);
      await panel.setUnit('SOL');
      await panel.click('#pick-size');
      await page.locator('#size').click();
      await panel.read(root => { root.getElementById('daily').open = true; });
      await panel.click('#bulk-daily-settings');
      await panel.read((root, fields) => {
        for (const [label, value] of fields) {
          const input = [...root.querySelectorAll('label')].find(l => l.textContent === label).querySelector('input');
          input.value = value;
          input.dispatchEvent(new Event('input', { bubbles:true }));
        }
      }, [[tr('取引口座の公開アドレス', 'Public trading account address'), account],
        [tr('日付を区切るタイムゾーン', 'Time zone for daily limits'), zone],
        [tr('日次損失上限（USD）', 'Daily loss limit (USD)'), '10'],
        [tr('待機を始める決済損失（USD）', 'Loss on close that triggers a pause (USD)'), '10']]);
      await panel.click('#bulk-daily-only');
      await seen(tr('自動取得のみ', 'Tracking only'));
      assert.equal(await panel.read(root => root.getElementById('journal-toggle').checkVisibility()), false);
      await panel.click(tr('このタブで有効にする', 'Enable in this tab'));
      await seen(calibrated ? tr('待機条件に到達', 'Pause triggered')
        : tr('この経路で使える鮮度期限は未設定です。', 'This route has no measured freshness limit.'));
      async function fresh(after = 0) {
        await page.bringToFront();
        const paused = tr('待機条件に到達', 'Pause triggered');
        await pauseUntil(() => panel.read((root, paused, after) => {
          if (![...root.querySelectorAll('summary')].some(el => el.textContent.includes(paused))) return false;
          const point = label => Date.parse(root.textContent.match(new RegExp('(?:' + label + ') (\\d{4}-[0-9T:.\-]+Z)'))?.[1]);
          return point('History|履歴') > after && point('Valid until|有効期限') > Date.now() + 500;
        }, paused, after), 15000, 'a new source snapshot with an unexpired pause');
      }
      return { page, panel, seen, clicks, fresh };
    }
    const { page, panel, seen, clicks, fresh } = await openTab();
    if (!calibrated) {
      await panel.simulator();
      await seen(tr('休止条件に達しました。注文は自動で止まりません。',
        'A pause threshold was reached. Orders are not blocked automatically.'));
      await panel.manage();
      await panel.click('#journal-toggle');
      await seen(tr('このタブで休止を記録中です。', 'Recording pauses in this tab.'));
      await page.locator('#buy').click();
      assert.equal(await clicks(), 1);
      assert.deepEqual(await records(), [], 'passing an order must not create a pause record');
      return;
    }
    await fresh();
    // The primary simulator must still show an active pause.
    await panel.simulator();
    assert.ok(await panel.read((root, paused) => {
      const notice = root.getElementById('guard-notice');
      return notice.checkVisibility() && notice.textContent.includes(paused);
    }, tr('待機条件に到達', 'Pause triggered')));
    await page.locator('#buy').click();
    assert.equal(await clicks(), 0);
    assert.ok(await panel.read(root => root.getElementById('manage').checkVisibility()),
      'a pause reveals the affected account settings');
    assert.deepEqual(await records(), [], 'guard alone does not opt in');
    await panel.click('#journal-toggle');
    await seen(tr('このタブで休止を記録中です。', 'Recording pauses in this tab.'));
    const peer = await openTab();
    await peer.panel.click(tr('この端末に条件を保存', 'Save settings on this device'));
    await peer.seen(tr('この端末に保存しました（v1）。', 'Saved on this device (v1).'));
    await peer.seen(tr('待機条件に到達 · v1', 'Pause triggered · v1'));
    await seen(tr('待機条件に到達 · v1', 'Pause triggered · v1'));
    assert.equal(await panel.read(root => root.getElementById('journal-toggle').textContent),
      tr('休止の記録を停止', 'Stop recording pauses'), 'saving active rules must not silently disable the journal in a different tab');
    await peer.fresh();
    await peer.page.locator('#buy').click();
    assert.equal(await peer.clicks(), 0);
    assert.deepEqual(await records(), [], 'the other tab must opt in separately');
    await peer.panel.click('#journal-toggle');
    await peer.seen(tr('このタブで休止を記録中です。', 'Recording pauses in this tab.'));
    // A venue cancellation invalidates the other tab before the next source
    // update. Hold the synthetic publisher so this pass-through is observable.
    await worker.evaluate(() => setFixturePublication(false));
    await peer.page.locator('#cancel').click();
    await seen(tr('休止ルール · 根拠を確認中', 'Order safeguards · Checking data'));
    await page.locator('#buy').click();
    assert.equal(await clicks(), 1, 'a native entry must pass after the peer cancellation');
    assert.deepEqual(await records(), []);
    const invalidated = await worker.evaluate(() => Date.now());
    await worker.evaluate(() => setFixturePublication(true));
    // End peer polling while exercising this tab. Re-enable it before journal
    // deletion to check that both active tabs receive that notification.
    await peer.panel.click(tr('解除', 'Disable'));
    await fresh(invalidated);
    await page.locator('#buy').evaluate(el => el.click());
    assert.deepEqual(await records(), [], 'a scripted click must not create a journal entry');
    await fresh(invalidated);
    await page.locator('#sell').click();
    assert.equal(await clicks(), 1, 'fresh evidence pauses the trusted sell');
    await seen(tr('その後の判断は？', 'What did you decide?'));
    const first = await records();
    assert.equal(first.length, 1);
    assert.equal(first[0].side, 'short');
    assert.equal(first[0].ruleVersion, 1);
    assert.ok(first[0].dailyUntil && first[0].cooldownUntil);
    assert.equal(first[0].outcome, 'unanswered');
    await panel.click(tr('数量を減らした', 'Reduced size'));
    await seen(tr('回答を保存しました', 'Saved your answer'));
    assert.equal((await records())[0].outcome, 'reduced');
    await fresh();
    await page.locator('#buy').click();
    await seen(tr('その後の判断は？', 'What did you decide?'));
    assert.equal((await records()).length, 2);
    assert.equal(await clicks(), 1, 'only the entry made with invalidated evidence reached the ticket');

    const dashboard = await browser.newPage();
    await dashboard.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
    const box = dashboard.locator('#interventions');
    await box.getByText(tr('休止後の行動記録 · 2', 'Pause journal · 2'), { exact:true }).click();
    await box.getByText(tr(/数量を減らした 1 .*未回答 1/, /Reduced size 1 .*No answer 1/)).waitFor();
    await dashboard.setViewportSize({ width:375, height:900 });
    const answer = box.locator('tbody select').first();
    await answer.scrollIntoViewIfNeeded();
    await answer.focus();
    await answer.selectOption('skipped');
    await box.getByText(tr(/見送った 1 .*未回答 0/, /Skipped 1 .*No answer 0/)).waitFor();
    assert.ok(await answer.evaluate(el => el === document.activeElement), 'keyboard focus should follow the edited row');
    assert.ok(await answer.evaluate(el => {
      const box = el.closest('.review-scroll').getBoundingClientRect(), rect = el.getBoundingClientRect();
      return rect.left >= box.left - 1 && rect.right <= box.right + 1;
    }), 'the edited field should remain visible on a narrow screen');
    await panel.click(tr('続行した', 'Continued'));
    await seen(tr('回答を保存できません', 'Could not save your answer'));
    assert.equal((await records())[0].outcome, 'skipped', 'newer dashboard decision wins');
    await dashboard.reload();
    await box.locator('summary').click();
    await box.getByText(tr(/見送った 1 .*未回答 0/, /Skipped 1 .*No answer 0/)).waitFor();
    await dashboard.locator('#mode').selectOption('demo');
    await box.waitFor({ state:'hidden' });
    await dashboard.locator('#mode').selectOption('live');
    await box.locator('summary').click();
    await peer.panel.click(tr('このタブで有効にする', 'Enable in this tab'));
    await peer.seen(tr('待機条件に到達 · v1', 'Pause triggered · v1'));
    await peer.panel.click('#journal-toggle');
    await peer.seen(tr('このタブで休止を記録中です。', 'Recording pauses in this tab.'));
    await box.getByRole('button', { name:tr('この口座の行動記録を削除', 'Delete this account’s pause journal') }).click();
    assert.ok(await box.evaluate(el => el.scrollWidth <= el.clientWidth + 1), 'journal must fit a narrow screen');
    await box.getByRole('button', { name:tr('行動記録を削除する', 'Delete pause records'), exact:true }).click();
    await box.getByText(tr('休止後の行動記録 · 0', 'Pause journal · 0'), { exact:true }).waitFor();
    await seen(tr('履歴が削除されたため', 'Journal deleted'));
    await peer.seen(tr('履歴が削除されたため', 'Journal deleted'));
    assert.deepEqual(await records(), []);
    await peer.panel.click('#journal-toggle');
    await peer.seen(tr('このタブで休止を記録中です。', 'Recording pauses in this tab.'));
    await peer.panel.click(tr('解除', 'Disable'));
    await peer.panel.click(tr('このタブで有効にする', 'Enable in this tab'));
    await peer.seen(tr('待機条件に到達 · v1', 'Pause triggered · v1'));
    await peer.seen(tr('このタブで休止を記録する', 'Record pauses in this tab'));
    await peer.panel.click(tr('解除', 'Disable'));
    await fresh();
    await page.locator('#buy').click();
    assert.equal(await clicks(), 1, 'deleting the journal does not disable safeguards');
    assert.deepEqual(await records(), []);
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}

(async () => {
  for (const locale of ['en-US', 'ja-JP']) {
    await run(locale, false);
    await run(locale, true);
  }
})().then(() =>
  console.log('PASS intervention journal: opt-in, trusted pauses, no bypass, reporting, conflicts, demo isolation and deletion in both languages.')
).catch(error => { console.error(error); process.exitCode = 1; });
