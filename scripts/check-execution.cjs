// Exercise the released extension without a live account, network or orders.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');

async function checkPacificaReferenceChanges(browser, page) {
  const peer = await browser.newPage();
  const read = tab => tab.evaluate(async () => (await import('./storage.js')).getPlan('native-browser-example'));
  const replace = (tab, plan, value) => tab.evaluate(async ({ plan, value }) => {
    const { replaceEntryReference } = await import('./storage.js');
    await replaceEntryReference(plan, value, () => true);
  }, { plan, value });
  const changed = /The plan changed|計画が変わりました/;
  try {
    await peer.goto(page.url());
    // A legacy plan has no revision. Returning to an empty reference must
    // not allow this tab's original snapshot to overwrite a newer choice.
    const empty = await read(page);
    await replace(peer, await read(peer), '103');
    await replace(peer, await read(peer), null);
    await assert.rejects(replace(page, empty, '104'), changed);
    const cleared = await read(page);
    assert.equal(cleared.entryReference, undefined);
    assert.equal(cleared.entryReferenceRegisteredAt, undefined);
    await replace(page, cleared, '103');
    await page.reload();
    const registered = await read(page);
    const oldControl = await page.locator('.entry-reference summary').filter({hasText:'103'}).elementHandle();
    // A re-registration with the very same order ID is still a new choice.
    await replace(peer, await read(peer), null);
    await replace(peer, await read(peer), '103');
    await assert.rejects(replace(page, registered, null), changed);
    const latest = await read(page);
    assert.equal(latest.entryReference, '103');
    assert.notEqual(latest.pacificaOrderRevision, registered.pacificaOrderRevision);
    // Direct peer writes skip BroadcastChannel so focus must refresh even
    // when the ID text looks unchanged. The refreshed control can unlink it.
    await page.evaluate(() => window.dispatchEvent(new Event('focus')));
    await page.waitForFunction(el => !el.isConnected, oldControl);
    await page.locator('.entry-reference summary').filter({hasText:'103'}).click();
    await page.locator('.entry-reference button').click();
    await page.locator('.entry-reference input').waitFor({state:'attached'});
    assert.equal((await read(page)).entryReference, undefined);
  } finally {
    await peer.close();
  }
}

(async () => {
  for (const locale of ['en-US','ja-JP']) {
    const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND']);
    try {
      const {manifest} = await workerInfo(browser, locale);
      const page = await browser.newPage();
      page.setDefaultTimeout(11000);
      const errors=[];
      page.on('pageerror',e=>errors.push(String(e)));
      const url = 'chrome-extension://' + manifest.id + '/dashboard.html';
      await page.goto(url+'?mode=demo');
      await page.locator('#save:enabled').waitFor();
      const baseline = await page.locator('#top-mean').textContent();
      await page.locator('#execution-model > summary').click();
      const summary = page.locator('#execution-result strong');
      await summary.waitFor();
      assert.match(await summary.textContent(),/Synthetic example|合成例/);
      const current = await summary.textContent();
      await page.locator('#execution-minCount').fill('99999');
      assert.match(await summary.textContent(),/small sample|件数不足/);
      await page.locator('#execution-minCount').fill('30');
      assert.equal(await summary.textContent(),current);
      assert.equal(await page.locator('#top-mean').textContent(),baseline);
      await page.locator('#execution-lossPct').fill('0.01');
      assert.ok(Number(await page.locator('#execution-result tbody tr:last-child td').first().textContent()) > 0);
      await page.locator('#execution-lossPct').fill('10.00000000000000001');
      assert.equal(await summary.count(), 0);
      assert.match(await page.locator('#execution-result').textContent(), /omit the depth estimate|板の試算は含まれません/);
      await page.locator('#save').click();
      await page.locator('#save-msg:not(:empty)').waitFor();
      assert.match(await page.locator('#save-msg').textContent(),/without a depth estimate|板の試算は含まれていません/);
      assert.equal(await page.evaluate(async () => {
        const [plan] = await (await import('./storage.js')).allPlans();
        return Object.hasOwn(plan,'execution');
      }), false);
      await page.locator('#execution-lossPct').fill('10');
      const precise = '200.20000000000000001';
      await page.locator('#compareNotional').fill('200.2000000000000000000000000000001');
      assert.match(await page.locator('#execution-result').textContent(), /30 decimal places|30桁/);
      assert.equal(await summary.count(), 0);
      await page.locator('#compareNotional').fill(precise);
      const repriced = await summary.textContent();
      const periods = await page.locator('#execution-result tbody').textContent();
      await page.locator('#save').click();
      await page.locator('#save-msg:not(:empty)').waitFor();
      await page.locator('nav [data-page="plans"]').click();
      const saved = page.locator('.plan-item details').filter({hasText:/Saved depth|保存した板/});
      await saved.locator('summary').click();
      assert.ok((await saved.textContent()).includes(repriced));
      assert.ok((await saved.textContent()).includes(precise));
      assert.equal(await saved.locator('tbody').textContent(),periods);
      await page.locator('nav [data-page="analysis"]').click();
      // A details toggle is asynchronous. Saving immediately after closing
      // must not attach the previous calculation to the new plan.
      await page.evaluate(() => {
        document.querySelector('#execution-model').open = false;
        document.querySelector('#draft').requestSubmit();
      });
      await page.waitForFunction(async () => (await (await import('./storage.js')).allPlans()).length === 3);
      assert.equal(await page.evaluate(async () =>
        (await (await import('./storage.js')).allPlans()).filter(p => p.execution).length), 1);
      await page.locator('#execution-model > summary').click();
      await summary.waitFor();
      await page.locator('#position-change summary').click();
      await page.locator('#change-heldSide').selectOption('long');
      await page.locator('#change-orderSide').selectOption('short');
      for (const [key,value] of Object.entries({held:'0.499999999999999999',order:'1',basis:'100',fee:'0',slip:'0',reference:'100.01'}))
        await page.locator('#change-' + key).fill(value);
      const realized = page.locator('[data-change-value=realized]');
      assert.equal(await realized.textContent(), '<$0.01');
      await page.locator('#change-reference').fill('99.99');
      assert.equal(await realized.textContent(), '−<$0.01');
      await page.locator('#change-held').fill('0.5');
      assert.equal(await realized.textContent(), '-$0.01');
      await page.locator('#position-change summary').click();
      // Exercise local file import with a fixed market and two setups that
      // could not reach the repricing stage. Neither is a missing snapshot.
      const upload = await page.evaluate(async () => {
        const {mountExecution} = await import('./execution-ui.js');
        const panel = document.createElement('details');
        panel.open = true;
        const data = {exchange:'bulk',symbol:'SOL',mode:'live'};
        const draft = {side:'long',notional:100,compareNotional:200,feeBps:0,carryBpsPerHour:0};
        const step = 300000, times = [step, 2*step, 5*step, 6*step];
        const sim = {signals:3,missingSpot:1,pending:1,period:{holdoutStart:4*step},
          cases:[step,5*step].map(entryTime => ({time:entryTime-step,entryTime,exitTime:entryTime+step}))};
        const render = mountExecution(panel, () => render(data,{sim,draft},8*step,draft));
        const input = panel.querySelector('input[type=file]');
        render({...data,mode:'demo'},null,8*step,draft);
        const hiddenDuringReplay = input.parentElement.hidden;
        render(data,null,8*step,draft);
        const shownWithoutDraft = !input.parentElement.hidden;
        const pending = [];
        async function load(bytes) {
          const files = new DataTransfer();
          files.items.add(new File(bytes,'books.json'));
          input.files = files.files;
          const reading = input.onchange();
          pending.push(panel.textContent);
          await reading;
          return panel.textContent;
        }
        const json = JSON.stringify({version:1,venue:'bulk',symbol:'SOL',source:'fixture',
          rows:times.map(time => ({time,observedAt:time,bids:[[99,2]],asks:[[100,2]],markLow:99,markHigh:101}))});
        const valid = await load([json]);
        const [before,after] = json.split('fixture');
        const invalid = await load([before,new Uint8Array([0xff]),after]);
        render({...data,mode:'demo'},null,8*step,draft);
        return {valid,invalid,pending,hiddenDuringReplay,shownWithoutDraft,clearHidden:panel.querySelector('button').hidden};
      });
      assert.ok(upload.hiddenDuringReplay && upload.shownWithoutDraft && upload.clearHidden);
      for (const pending of upload.pending) assert.match(pending,/omit the depth estimate|板の試算は含まれません/);
      assert.match(upload.valid,/50\.00% \(2\/4\)/);
      assert.match(upload.valid,/Pending, excluded or unknown 2|未確定・除外・判定不能 2/);
      assert.match(upload.valid,/Missing snapshots 0|時点データ欠損 0/);
      assert.match(upload.invalid,/UTF-8/);
      assert.doesNotMatch(upload.invalid,/50\.00% \(2\/4\)/);
      await page.setViewportSize({width:360,height:800});
      assert.equal(await page.evaluate(()=>document.documentElement.scrollWidth <= innerWidth),true);
      await page.goto(url+'?venue=pacifica&symbol=SOL#plans');
      await page.locator('#plan-list').waitFor();
      await page.evaluate(async()=>{
        const {addPlan}=await import('./storage.js');
        await addPlan({id:'native-browser-example',status:'no-estimate',capture:{purpose:'open'},time:Date.now()-1000,
          dataMode:'live-order',mode:'live',symbol:'SOL',account:'A'.repeat(44),venue:'pacifica',
          inputUnit:'SOL',inputValue:2,side:'long'});
      });
      await page.reload();
      await checkPacificaReferenceChanges(browser, page);
      await page.locator('.entry-reference summary').click();
      const id='123456789123456789';
      await page.locator('.entry-reference input').fill(id);
      await page.locator('.entry-reference button').click();
      await page.locator('.entry-reference summary').filter({hasText:id}).waitFor();
      await page.reload();
      await page.locator('.entry-reference summary').filter({hasText:id}).click();
      await page.locator('.entry-reference button').click();
      await page.locator('.entry-reference input').waitFor({state:'attached'});
      assert.equal(await page.evaluate(async()=> (await (await import('./storage.js')).getPlan('native-browser-example')).entryReference),undefined);
      assert.deepEqual(errors,[]);
      console.log('PASS',locale,'depth, stress, sample gate, saved plan, reference registration and removal');
    } finally { await browser.close(); }
  }
})().catch(error=>{ console.error(error); process.exitCode=1; });
