// Synthetic Store CPI events only. The installed extension never needs an RPC
// account, a wallet or external permissions to exercise this import path.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
const { tx, unit, program, indexedEvents } = require('./gmtrade-rpc-fixture.cjs');

(async () => {
  const context = await launchInstalled('ja-JP', ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    context.setDefaultTimeout(9000);
    const errors = [];
    context.on('weberror', e => errors.push(e.error().message));
    await context.route(/^https?:/, route => route.abort());
    const { manifest } = await workerInfo(context, 'ja');
    const page = await context.newPage();
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?venue=gmtrade&symbol=SOL#journal');
    const body = page.locator('#review-body');
    const save = body.locator('[data-native-import="gmtrade"]');
    const records = [tx(1, 0, 2, 100), tx(2, 2, 1, 104, 4n * unit), tx(3, 1, 0, 102, 2n * unit + 1n), tx(4, 0, 2, 110)];
    const stored = () => readJournal(page);
    const manual = body.locator('.gmtrade-history > summary');
    await manual.click();
    assert.equal(await body.getByLabel('取引JSONを読み込む').isVisible(), false);
    await body.locator('.gmtrade-history .review-file-source > summary').click();
    await body.getByLabel('取引JSONを読み込む').setInputFiles({
      name: 'gmtrade.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify(records)),
    });
    await save.waitFor();
    assert.equal((await stored()).revision, null);
    await save.click();
    await body.getByText(/決済済み建玉を1件取り込み.*1件を除外/).waitFor();
    const first = await stored();
    assert.equal(first.events.length, 0);
    assert.equal(first.nativePositions.length, 1);
    const [p] = first.nativePositions;
    assert.equal(p.symbol, 'SOL');
    assert.equal(p.historySource, 'file');
    assert.equal(p.events.length, 3);
    assert.equal(p.netExact, null);
    assert.equal(p.costExact, null);
    assert.equal(p.grossExact, '6.00000000000000000001');
    assert.equal(p.afterCosts, '5.97000000000000000001');
    await save.click();
    await page.waitForFunction(async rev => (await (await import('./review-history.js')).loadStoredHistory()).revision !== rev, first.revision);
    assert.deepEqual((await stored()).nativePositions, first.nativePositions);
    const entry = body.getByRole('button', { name: '2026-12-01 00:03', exact: true });
    const detail = body.locator('.review-detail');
    async function checkDetail(en) {
      await entry.click();
      await detail.waitFor();
      assert.equal(await body.locator('.review-streaks, .exit-comparison').count(), 0);
      assert.equal(await body.getByRole('columnheader', { name: /純損益|net P&L/i }).count(), 0);
      assert.match(await detail.innerText(), en ? /Local transaction JSON/ : /ローカル取引JSON/);
      assert.match(await detail.innerText(), /\+\$6\.00/);
      assert.match(await detail.innerText(), /\$5\.97/);
      assert.match(await detail.innerText(), /2 SOL.*\$100\.00.*\$103\.00/);
      assert.match(await detail.innerText(), en ? /Net P&L is unavailable/ : /純損益は未確定/);
      const events = detail.locator('details').filter({ hasText: en ? 'Fill P&L' : '約定PnL' });
      assert.equal(await events.count(), 3);
      await events.nth(1).locator('summary').click();
      assert.match(await events.nth(1).innerText(), /1 SOL @ 104 USD/);
      if (en) assert.doesNotMatch(await detail.textContent(), /[ぁ-んァ-ヶ一-龥]/);
      for (const width of [375, 1280]) {
        await page.setViewportSize({ width, height: 900 });
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), width + 'px');
      }
    }
    await page.reload();
    await checkDetail(false);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
    await page.locator('html[lang="en"]').waitFor();
    await checkDetail(true);
    assert.deepEqual((await stored()).nativePositions, first.nativePositions);
    // A second fixture follows the finalized RPC import path for the same
    // position. Mock both permission and transport so no request can leave.
    await page.evaluate(({ records, position }) => {
      const rpc = 'https://api.mainnet-beta.solana.com';
      chrome.permissions.request = async ({ origins }) => origins.length === 1 && origins[0] === rpc + '/*';
      const original = window.fetch;
      window.fetch = async (url, init) => {
        if (url !== rpc) return original(url, init);
        const { method, params } = JSON.parse(init.body);
        if (method === 'getSignaturesForAddress' && params[0] === position && params[1].commitment === 'finalized')
          return Response.json({ jsonrpc: '2.0', id: 1, result: [...records].reverse().map(row => ({
            signature: row.transaction.signatures[0], slot: row.slot, err: null,
          })) });
        if (method === 'getTransaction' && params[1].commitment === 'finalized')
          return Response.json({ jsonrpc: '2.0', id: 1, result: records.find(row => row.transaction.signatures[0] === params[0]) });
        throw Error('Unexpected RPC method');
      };
    }, { records, position: p.position });
    const panel = save.locator('..');
    const preview = panel.getByRole('button',{name:'View history without saving',exact:true});
    await manual.click();
    await preview.waitFor();
    await panel.locator('select').first().selectOption('position');
    assert.equal(await preview.count(),0);
    await panel.getByLabel('Position address', { exact: true }).fill(p.position);
    await panel.getByRole('button', { name: 'Load history', exact: true }).click();
    await save.click();
    await body.getByRole('columnheader', { name: 'Total trade net P&L', exact: true }).waitFor();
    const verified = (await stored()).nativePositions;
    assert.equal(verified.length, 1);
    assert.equal(verified[0].historySource, 'rpc');
    assert.equal(verified[0].tradeNetExact, '5.97000000000000000001');
    assert.equal(verified[0].tradeCostExact, '0.03');
    assert.equal(verified[0].netExact, null);
    const exits = body.locator('details.exit-comparison');
    await exits.locator(':scope > summary').click();
    await exits.getByText(/0 of 1 comparable/).waitFor();
    assert.match(await exits.innerText(), /latest 1,000 candles/);
    await exits.getByRole('button', { name: /Load missing reference candles/ }).waitFor();
    await exits.locator(':scope > summary').click();
    await page.reload();
    await entry.click();
    assert.match(await detail.innerText(), /Trade net P&L \+\$5\.97/);
    assert.match(await detail.innerText(), /Excludes builder, swap and network fees/);
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
    await page.locator('html[lang="ja"]').waitFor();
    await body.getByRole('columnheader', { name: '取引純損益合計', exact: true }).waitFor();
    await entry.click();
    assert.match(await detail.innerText(), /取引純損益 \+\$5\.97/);
    assert.deepEqual((await stored()).nativePositions, verified);
    // Inspect a two-page owner history. The extension already has RPC access,
    // but an indexer-only preview must not silently disclose order addresses.
    const snapshot = async () => ({
      journal:await stored(),
      scans:await page.evaluate(async () => {
        const db = await (await import('./storage.js')).database();
        const names = ['scans','streams','pages'];
        return new Promise((resolve,reject) => {
          const tx = db.transaction(names);
          const reads = names.map(name => tx.objectStore(name).getAll());
          tx.oncomplete = () => resolve(reads.map(read => read.result));
          tx.onabort = () => reject(tx.error);
        });
      }),
    });
    const beforePreview = await snapshot();
    await page.evaluate(events => {
      window.previewLog = [];
      window.permitPreview = false;
      chrome.permissions.contains = async () => true;
      chrome.permissions.request = async ({origins}) => {
        window.previewLog.push(origins[0]);
        return window.permitPreview;
      };
      window.fetch = async (url,init) => {
        window.previewLog.push(url);
        const {owner,before} = JSON.parse(init.body).variables;
        return Response.json({data:{tradeEvents:events.filter(row => row.user === owner && row.id < before)
          .toReversed().slice(0,100)}});
      };
    },indexedEvents(102).map(e=>({...e,feesClaimableFundingFeeShortTokenAmount:'7'})));
    await manual.click();
    const owner = panel.getByLabel('公開口座アドレス');
    const viewOnly = panel.getByRole('button',{name:'保存せずに履歴を見る',exact:true});
    await owner.fill(program);
    await panel.getByLabel('表示対象').selectOption('all');
    assert.deepEqual(await page.evaluate(()=>window.previewLog),[]);
    await viewOnly.click();
    await body.getByText(/読み取り権限が必要/).waitFor();
    assert.deepEqual(await page.evaluate(()=>window.previewLog),['https://gmx-solana-sqd.squids.live/*']);
    await page.evaluate(()=>window.permitPreview = true);
    await viewOnly.click();
    await body.getByText(/閲覧のみ.*約定 100件.*決済済み建玉 50件/).waitFor();
    await panel.getByRole('button',{name:'さらに古い履歴を取得',exact:true}).click();
    await body.getByText(/閲覧のみ.*約定 102件.*決済済み建玉 51件/).waitFor();
    assert.equal(await save.isVisible(),false);
    assert.equal(await panel.locator('[data-history-resume]').isVisible(),false);
    const requests = await page.evaluate(()=>window.previewLog);
    assert.equal(requests.length,5);
    assert.ok(requests.every(url=>url.startsWith('https://gmx-solana-sqd.squids.live/')));
    assert.deepEqual(await snapshot(),beforePreview);
    await owner.fill('');
    assert.equal(await body.getByText(/閲覧のみ.*約定/).count(),0);
    await panel.getByLabel('表示対象').selectOption('recent');
    await page.reload();
    // Exercise incremental owner lookup separately. Only the newly closed
    // position should be offered for import, even on a repeated request.
    await page.evaluate(({ program, initial, updated }) => {
      const endpoint = 'https://gmx-solana-sqd.squids.live/gmx-solana-base:prod/api/graphql';
      chrome.permissions.request = async ({ origins }) => origins.length === 1 &&
        origins[0] === new URL(endpoint).origin + '/*';
      const original = window.fetch;
      let reads = 0;
      window.fetch = async (url, init) => {
        if (url !== endpoint) return original(url, init);
        if (JSON.parse(init.body).variables.owner !== program) throw Error('Wrong account');
        const events = [...(++reads === 1 ? initial : updated)];
        return Response.json({ data: { tradeEvents: events.reverse() } });
      };
    }, { program, initial:indexedEvents(2), updated:indexedEvents(4) });
    await manual.click();
    await panel.getByLabel('公開口座アドレス').fill(program);
    const changes = panel.getByRole('button', { name: '新しい決済を照会', exact: true });
    assert.equal(await changes.isVisible(), false);
    await panel.getByRole('button', { name: '履歴を照会', exact: true }).click();
    await save.click();
    await changes.waitFor();
    await changes.click();
    await body.getByText(/前回の決済以降/).waitFor();
    assert.equal((await stored()).nativePositions.length, 2);
    await save.click();
    await page.waitForFunction(async () => (await (await import('./review-history.js')).loadStoredHistory()).nativePositions.length === 3);
    await changes.click();
    await body.getByText(/新しい決済はありません/).waitFor();
    assert.equal(await save.isVisible(), false);
    assert.equal((await stored()).nativePositions.length, 3);
    // On an indexer-only grant the partial close retains its claim. The
    // explicit RPC button upgrades the same loaded page and persisted journal.
    const { paymentFixture } = await import('../test/fixtures/gmtrade-funding.js');
    const funding = paymentFixture(true);
    await page.evaluate(({owner,order,txs,indexed}) => {
      const rpc = 'https://api.mainnet-beta.solana.com';
      chrome.permissions.contains = async () => false;
      chrome.permissions.request = async () => true;
      window.fetch = async (url,init) => {
        const body = JSON.parse(init.body);
        if (url !== rpc && body.variables?.owner === owner)
          return Response.json({data:{tradeEvents:indexed.toReversed()}});
        if (url === rpc && body.params[1].commitment === 'finalized') {
          const trade = txs[1];
          if (body.method === 'getSignaturesForAddress' && body.params[0] === order)
            return Response.json({ jsonrpc: '2.0', id: 1, result:[{slot:trade.slot,signature:trade.transaction.signatures[0],err:null}]});
          if (body.method === 'getTransaction' && body.params[0] === trade.transaction.signatures[0])
            return Response.json({ jsonrpc: '2.0', id: 1, result:trade});
        }
        throw Error('Unexpected funding history request');
      };
    }, {owner:funding.event.user,order:funding.event.order,txs:funding.txs,indexed:funding.indexed});
    await panel.getByLabel('公開口座アドレス').fill(funding.event.user);
    await panel.getByRole('button', {name:'履歴を照会',exact:true}).click();
    const receipts = panel.getByRole('button',{name:'注文の資金調達の受払をSolana RPCで照合'});
    await receipts.waitFor();
    const fundingRows = body.locator('.gmtrade-funding');
    const pending = await fundingRows.textContent();
    assert.match(pending,/USD換算済み 0\/2/);
    assert.match(pending,/記録額・実支払未確認 · 20 USDC 最小単位/);
    assert.match(pending,/請求可能・受領未確認 · 7 USDC 最小単位/);
    await receipts.click();
    await body.getByText(/取得できた確定済み送金を照合/).waitFor();
    const result = body.locator('details').filter({hasText:'資金調達の受領 short'});
    assert.match(await result.first().textContent(),/0\.000007 USD/);
    const confirmed = await fundingRows.textContent();
    assert.match(confirmed,/USD換算済み 3\/3/);
    assert.match(confirmed,/支払（担保） · -0\.000011 USDC/);
    assert.match(confirmed,/支払（二次トークン） · -0\.000002 USDC/);
    assert.match(confirmed,/受取 · 0\.000007 USDC · 0\.000007 USD · 最低オラクル価格 1 USD \/ USDC/);
    assert.doesNotMatch(confirmed,/未確認|20 USDC/);
    await save.click();
    await page.waitForFunction(async owner => {
      const history = await (await import('./review-history.js')).loadStoredHistory();
      return history.nativePositions.some(p => p.account === owner && p.tradeNetExact === '5.969994');
    },funding.event.user);
    assert.deepEqual(errors, []);
    console.log('PASS GMTrade file, verified RPC trade costs, offline bilingual review and incremental indexer import');
  } finally {
    await context.close();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
