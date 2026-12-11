// Installed MV3 extension, synthetic exchange responses and no external traffic.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { chromium } = require('playwright');
const { launchInstalled, launchOptions, workerInfo } = require('./extension-browser.cjs');

const owner = '11111111111111111111111111111111';
const mint = 'So11111111111111111111111111111111111111112';
const start = Date.UTC(2026, 9, 15);
const at = minute => start + minute * 60_000;
const iso = minute => new Date(at(minute)).toISOString();
const key = slot => ({ slot, slotIndex: 0, eventIndex: 1 });
const nativeRows = async (page, venue) => (await readJournal(page)).nativePositions.filter(p => p.venue === venue);

function jupiterCycle(minute) {
  const trade = (n, action, size, pnl) => ({
    owner, mint, positionPubkey: 'reused', side: 'long', txHash: 'jup-' + (minute + n), action,
    size, pnl, fee: '0.15', borrowFee: '0.10', price: '50', createdTime: at(minute + n) / 1000,
  });
  return [
    trade(0, 'Increase', '100', null),
    { ...trade(1, 'Increase', '0', null), collateralUsdDelta: '-5' },
    trade(5, 'Decrease', '100', '10'),
  ];
}

function phoenixPosition(i) {
  const id = 'position-' + i;
  return {
    positionId: id, userPubkey: owner, traderPdaIndex: 0, subaccountIndex: i,
    marketSymbol: 'SOL', side: 'long', status: 'closed', complete: true,
    openedAt: iso(i * 10), closedAt: iso(i * 10 + 5),
    openKey: key(i * 2 + 1), closeKey: key(i * 2 + 2),
    entrySize: '2', exitSize: '2', avgEntryPrice: '50', avgExitPrice: '55',
    fees: '0.30', fundingPayment: '0.10', realizedPnl: '10', netPnl: '9.80',
  };
}
function phoenixFills(i) {
  const p = phoenixPosition(i);
  return [
    { ...p.openKey, timestamp: p.openedAt, action: 'open', size: '2', price: '50', sizeAfter: '2', fees: '0.15', funding: '0.10' },
    { ...p.closeKey, timestamp: p.closedAt, action: 'close', size: '2', price: '55', sizeAfter: '0', fees: '0.15', funding: '0' },
  ];
}

async function fixtures(context, state) {
  await context.route(/^https?:/, async route => {
    const url = new URL(route.request().url());
    if (url.hostname === '127.0.0.1') return route.continue();
    const list = dataList => route.fulfill({ json: { dataList, count: dataList.length } });
    const rows = data => route.fulfill({ json: { data, hasMore: false, nextCursor: null } });
    if (url.hostname === 'perps-api.jup.ag' && url.pathname.startsWith('/v1/pyth/') &&
        url.searchParams.get('from') === String(at(0) / 1000)) {
      assert.equal(url.searchParams.get('symbol'), 'SOLUSD');
      assert.equal(url.href.includes(owner), false);
      const t = [25, 40, 70].map(n => at(n) / 1000), prices = [55, 50, 45];
      return route.fulfill({ json: { s: 'ok', t, o: prices, h: prices, l: prices, c: prices } });
    }
    if (url.hostname === 'perps-api.jup.ag' && url.searchParams.get('walletAddress') === owner) {
      if (state.empty) return list([]);
      const n = state.minute;
      if (url.pathname === '/v2/positions') return list([{
        positionPubkey: 'reused', assetMint: mint, asset: 'SOL', side: 'long', sizeUsd: '0',
        createdTime: at(n) / 1000, updatedTime: at(n + 5) / 1000,
      }]);
      if (url.pathname === '/v2/trades') {
        state.boundary = url.searchParams.get('createdAtAfter');
        return list([...jupiterCycle(n - 10), ...jupiterCycle(n)].filter(row =>
          row.createdTime >= Number(state.boundary) && !(state.missing && row.createdTime === at(n - 9) / 1000)).reverse());
      }
    }
    if (url.hostname === 'perp-api.phoenix.trade' && url.searchParams.get('traderPdaIndex') === '0') {
      const base = '/v1/users/' + owner + '/positions';
      if (url.pathname === base && state.empty) return rows([]);
      if (url.pathname === base) return rows(Array.from({ length: state.phoenixCount ?? 2 },
        (_, i) => ({ ...phoenixPosition(i), subaccountIndex: i ? 1 : 0 })).filter((_, i) => i !== state.omitPhoenix));
      if (url.pathname.startsWith(base + '/')) {
        const i = Number(/position-(\d+)\/trades$/.exec(url.pathname)?.[1]);
        state.phoenixReads?.push(i);
        if (state.pending) await state.pending.promise;
        if (state.error && i === 0) return route.fulfill({ status: 503 });
        if (Number.isSafeInteger(i)) return rows(phoenixFills(i));
      }
    }
    return route.abort();
  });
}

async function lookup(page, venue) {
  const summary = page.locator('#review-body summary').filter({ hasText: /Look up history by public address|公開アドレスで履歴を読む/ });
  await summary.waitFor();
  if (!await summary.evaluate(node => node.parentElement.open)) await summary.click();
  await page.getByLabel(/Public Solana address|Solana公開アドレス/).fill(owner);
  if (venue === 'phoenix') await page.getByLabel('Trader PDA index').fill('0');
  await page.getByRole('button', { name: /^(Load history|履歴を取得)$/ }).click();
  const save = page.locator('[data-native-import=' + venue + ']');
  await save.waitFor();
  return save;
}

async function save(page, button) {
  const revision = (await readJournal(page))?.revision;
  await button.click();
  await page.waitForFunction(async previous => {
    const file = await (await import('./review-history.js')).loadStoredHistory();
    return file && file.revision !== previous;
  }, revision);
  await page.getByRole('button',{name:/View saved history|保存した履歴を見る/}).waitFor();
  await page.locator('#review-body .review-streaks').waitFor();
}

async function changeLanguage(page, lang) {
  if (await page.locator('html').getAttribute('lang') !== lang) {
    page.once('dialog', dialog => dialog.accept());
    await Promise.all([page.waitForEvent('load'), page.locator('#language').click()]);
  }
  await page.locator('html[lang="' + lang + '"] #review-body .review-streaks').waitFor();
}

async function checkJupiter(page, state) {
  const body = page.locator('#review-body');
  const importButton = await lookup(page, 'jupiter');
  assert.equal((await readJournal(page)).revision, null, 'Preview must not write to the journal');
  // Queue the save behind a different tab's history lock and switch accounts.
  await page.evaluate(() => new Promise(resolve => {
    navigator.locks.request('perp-review.history.v1', () => new Promise(unlock => {
      window.releaseFixture = unlock;
      resolve();
    }));
  }));
  await importButton.click();
  await page.getByText('Saving on this device…', { exact: true }).waitFor();
  await page.getByLabel('Public Solana address').fill(mint);
  await importButton.waitFor({ state: 'detached' });
  await page.evaluate(async () => {
    window.releaseFixture();
    await navigator.locks.request('perp-review.history.v1', () => {});
  });
  assert.equal((await readJournal(page)).revision, null, 'A queued import must not survive a change of account');
  await save(page, await lookup(page, 'jupiter'));
  const original = await nativeRows(page, 'jupiter');
  assert.equal(original.length, 1, 'A prior USD zero crossing on this PDA is not verified');
  assert.equal(original[0].netExact, '9.55');
  assert.equal(original[0].borrowExact, '0.3');
  assert.equal(original[0].entryQty, null);
  assert.equal(original[0].events[1].type, 'collateral');
  assert.equal((await readJournal(page)).events.length, 0);
  await body.getByRole('button', { name: 'View saved history' }).click();
  const indexed = await page.evaluate(async start => {
    const { clickCandleActivity, clickHistory } = await import('./click-history.js');
    return { candle: await clickCandleActivity('jupiter', start, start + 600_000),
      summary: await clickHistory('jupiter', 'SOL') };
  }, at(10));
  assert.equal(indexed.summary.netLabel, '+$9.55');
  assert.equal(indexed.candle.count, 2);
  assert.equal(indexed.candle.items[0].sizeUsd, 100);
  assert.equal(indexed.candle.items[0].quantity, undefined);
  assert.ok(indexed.candle.items[1].matchKey);
  await body.getByRole('button', { name: '2026-10-15 00:15', exact: true }).click();
  const detail = body.locator('.review-detail');
  await detail.waitFor();
  assert.match(await detail.innerText(), /Net P&L \+\$9\.55 .* Fees excluding borrow \$0\.15 .* Borrow fees \$0\.30/);
  assert.match(await detail.innerText(), /Add collateral/);
  const exits = body.locator('details.exit-comparison');
  await exits.locator(':scope > summary').click();
  await exits.getByRole('button', { name: /Load missing reference candles/ }).click();
  await exits.getByText(/1 of 1 comparable/).waitFor();
  assert.match(await exits.innerText(), /Pyth reference price/);
  assert.match(await exits.locator('[data-exit-stats] tbody tr').nth(1).innerText(), /\+\$9\.89/);
  assert.match(await detail.innerText(), /Jupiter public SOL reference candle/);
  await exits.locator(':scope > summary').click();
  assert.doesNotMatch(await detail.innerText(), /[ぁ-んァ-ヶ一-龥]|NaN|undefined/);
  await save(page, await lookup(page, 'jupiter'));
  assert.deepEqual(await nativeRows(page, 'jupiter'), original);
  state.minute = 20;
  const updates = page.getByRole('button', { name: 'Verify and import updates' });
  const before = (await readJournal(page)).revision;
  state.missing = true;
  await updates.click();
  await page.getByText(/Could not verify continuity/).waitFor();
  assert.equal((await readJournal(page)).revision, before);
  state.missing = false;
  await save(page, updates);
  assert.equal(state.boundary, String(at(10) / 1000));
  await page.getByText(/New closes · 1/).waitFor();
  assert.equal((await nativeRows(page, 'jupiter')).length, 2);
  state.minute = 30;
  await save(page, await lookup(page, 'jupiter'));
  assert.equal((await nativeRows(page, 'jupiter')).length, 3);
  await body.locator('.review-streaks > summary').click();
  const wins = body.locator('[data-streak-stats] tbody tr').first();
  await wins.getByRole('button', { name: 'After wins' }).waitFor();
  assert.match(await wins.innerText(), /\+\$9\.55/);
  await changeLanguage(page, 'ja');
  await body.getByRole('button', { name: '2026-10-15 00:35', exact: true }).click();
  assert.match(await detail.innerText(), /担保/);
  const account = body.getByRole('combobox', { name: '口座', exact: true });
  const nativeLabel = '取引所履歴 · ' + owner;
  assert.equal(await account.locator('option:checked').textContent(), nativeLabel);

  // A normalized file for the same owner and market is a separate source.
  const events = ['buy', 'sell'].map((side, i) => ({
    venue: 'jupiter', account: owner, symbol: 'SOL', type: 'fill', id: 'json-' + i,
    side, quantity: '2', price: String(50 + i), fee: '0', time: at(30 + 5 * i),
  }));
  await body.getByLabel('正規化済みの履歴JSON').setInputFiles({
    name: 'jupiter.json', mimeType: 'application/json',
    buffer: Buffer.from(JSON.stringify({ version: 1, startsFlat: true, events })),
  });
  await body.getByText(/2件の明細を保存しました/).waitFor();
  assert.equal(await page.evaluate(async () => (await import('./click-history.js')).clickHistory('jupiter', 'SOL')), null);
  const jsonLabel = 'JSON · ' + owner;
  assert.equal(await account.locator('option:checked').textContent(), jsonLabel);
  await body.getByText(/決済済み 1件 ／ 対象期間 1件/).waitFor();
  await account.selectOption({ label: nativeLabel });
  await body.getByText(/決済済み 3件 ／ 対象期間 3件/).waitFor();
  await account.selectOption({ label: jsonLabel });
  page.once('dialog', dialog => dialog.accept());
  await body.getByRole('button', { name: '表示口座の履歴を消去' }).click();
  await body.getByText('口座の取込履歴を削除しました。').waitFor();
  assert.equal((await readJournal(page)).events.length, 0);
  assert.equal((await nativeRows(page, 'jupiter')).length, 3);

  // Deletion is confirmed, then waits for another writer. Reopening the
  // journal before completion must not leave the deleted closes on screen.
  await account.selectOption({ label: nativeLabel });
  await page.evaluate(() => new Promise(resolve => {
    navigator.locks.request('perp-review.history.v1', () => new Promise(unlock => {
      window.releaseFixture = unlock;
      resolve();
    }));
  }));
  try {
    page.once('dialog', dialog => dialog.accept());
    await body.getByRole('button', { name: '表示口座の履歴を消去' }).click();
    await page.waitForFunction(async () => (await navigator.locks.query()).pending
      .some(lock => lock.name === 'perp-review.history.v1'));
    await page.locator('[data-page="plans"]').click();
    await body.locator('.review-streaks').waitFor({ state: 'detached' });
    await page.locator('[data-page="journal"]').click();
    await body.getByText(/決済済み 3件 ／ 対象期間 3件/).waitFor();
  } finally {
    await page.evaluate(() => window.releaseFixture());
  }
  await body.getByText('この取引所の履歴はまだありません。').waitFor();
  assert.equal((await nativeRows(page, 'jupiter')).length, 0);
  await save(page, await lookup(page, 'jupiter'));

  // Link by the USD fill transaction, then verify a new import leaves the
  // native snapshot untouched and the manual association removable.
  const plan = {
    id: 'fixture-jup', mode: 'live', dataMode: 'live-order', venue: 'jupiter', account: owner,
    symbol: 'SOL', side: 'long', time: at(29), savedAt: at(29), inputUnit: 'SOL', inputValue: 2,
    notional: 100, entryPrice: 50, takeProfitPrice: 55, stopLossPrice: 45,
    holdMinutes: 15, feeBps: 0, slippageBps: 0, carryBpsPerHour: 0, exits: { takeProfit: 10, stopLoss: -10 },
  };
  await page.evaluate(async plan => (await import('./storage.js')).addPlan(plan), plan);
  await page.reload();
  const latest = body.getByRole('button', { name: '2026-10-15 00:35', exact: true });
  await latest.click();
  await detail.getByLabel('入口の明細ID').selectOption('jup-30');
  await detail.getByLabel('保存済みの計画').selectOption(plan.id);
  await detail.getByRole('button', { name: 'この明細と計画を照合して保存' }).click();
  await detail.getByText(/本人が照合した入口明細 jup-30/).waitFor();
  assert.match(await detail.innerText(), /原資産の数量は推定せず/);
  assert.match(await detail.innerText(), /-\$0\.45/);
  const linked = await readJournal(page);
  assert.equal(linked.orderLinks[0].nativeEntryId, 'jup-30');
  assert.equal(linked.nativePositions[0].events[0].planId, undefined);
  await save(page, await lookup(page, 'jupiter'));
  await latest.click();
  await detail.getByRole('button', {name: '明細 jup-30 と計画の照合を解除'}).click();
  await detail.getByLabel('入口の明細ID').waitFor();
  assert.deepEqual((await readJournal(page)).orderLinks, []);
}

async function checkPhoenix(page, state) {
  const body = page.locator('#review-body');
  const button = await lookup(page, 'phoenix');
  const previous = await readJournal(page);
  state.pending = Promise.withResolvers();
  try {
    await Promise.all([page.waitForRequest(/positions\/position-\d+\/trades/), button.click()]);
    await page.getByLabel('Trader PDA index').fill('1');
    await button.waitFor({ state: 'detached' });
  } finally {
    state.pending.resolve();
    state.pending = null;
  }
  state.error = true;
  await (await lookup(page, 'phoenix')).click();
  await body.getByText(/HTTP 503/).waitFor();
  assert.deepEqual(await readJournal(page), previous, 'A cancelled lookup or failed fill request must not save any positions');
  state.error = false;
  await save(page, button);
  const records = await nativeRows(page, 'phoenix');
  assert.deepEqual(records.map(p => p.subaccount).sort(), ['PDA 0 / 0', 'PDA 0 / 1']);
  assert.ok(records.every(p => Number(p.netExact) === 9.8 && p.fundingExact === '-0.1'));
  await save(page, await lookup(page, 'phoenix'));
  assert.deepEqual(await nativeRows(page, 'phoenix'), records);
  await changeLanguage(page, 'en');
  const account = body.getByRole('combobox', { name: 'Account', exact: true });
  const prefix = 'Exchange history · ' + owner + ' / PDA 0 / ';
  await account.selectOption({ label: prefix + '0' });
  const exits = body.getByText('Compare exits by holding time', { exact: true }).locator('..');
  assert.match(await exits.textContent(), /Phoenix settles in USDC. Estimates assume 1 USDC = 1 USD/);
  await body.getByRole('button', { name: '2026-10-15 00:05', exact: true }).click();
  const detail = body.locator('.review-detail');
  assert.match(await detail.innerText(), /\$9\.80/);
  assert.doesNotMatch(await detail.innerText(), /[ぁ-んァ-ヶ一-龥]|NaN|undefined/);
  page.once('dialog', dialog => dialog.accept());
  await body.getByRole('button', { name: 'Delete this account’s history' }).click();
  await body.getByText('Deleted the imported account history.').waitFor();
  assert.deepEqual((await nativeRows(page, 'phoenix')).map(p => p.subaccount), ['PDA 0 / 1']);
  assert.equal((await nativeRows(page, 'jupiter')).length, 1);
  const summary = await page.evaluate(async () => (await import('./click-history.js')).clickHistory('phoenix', 'SOL'));
  assert.equal(summary.netLabel, '+$9.80');
  await account.selectOption({ label: prefix + '1' });
  await body.getByRole('button', { name: '2026-10-15 00:15', exact: true }).waitFor();

  // Expand the fixture to multiple sequential closes per subaccount.
  state.phoenixCount = 4;
  await save(page, await lookup(page, 'phoenix'));
  state.phoenixCount = 5;
  state.phoenixReads = [];
  const before = await readJournal(page);
  assert.equal(before.nativePositions.filter(p=>p.venue==='phoenix').length,4);
  state.omitPhoenix = 3;
  await lookup(page, 'phoenix');
  const update = body.getByRole('button', { name: 'Verify and import updates' });
  await update.click();
  await body.getByText(/Could not verify continuity/).waitFor();
  assert.deepEqual(await readJournal(page), before);
  assert.deepEqual(state.phoenixReads, []);
  delete state.omitPhoenix;
  await lookup(page, 'phoenix');
  await save(page, update);
  await body.getByText(/Reused saved fills for 2 positions/).waitFor();
  assert.deepEqual(state.phoenixReads.sort(), [0, 3, 4], 'One stored overlap per subaccount and one new close');
  assert.equal((await nativeRows(page, 'phoenix')).length, 5);
  assert.equal(await update.count(), 0, 'An old preview cannot run a second incremental update');
}

async function emptyLookup(page, state, venue) {
  state.empty = true;
  const summary = page.locator('#review-body summary').filter({ hasText: /Look up history by public address/ });
  if (!await summary.evaluate(node => node.parentElement.open)) await summary.click();
  await page.getByLabel('Public Solana address').fill(owner);
  await page.getByRole('button', { name: 'Load history', exact: true }).click();
  await page.getByText('History loaded.', { exact: true }).waitFor();
  assert.ok(await page.locator('[data-history-resume]').isHidden());
  const checkpoint = await page.evaluate(async ([venue, account]) =>
    (await import('./history-pages.js')).scanProgress(['live', venue, account, venue === 'phoenix' ? '0' : '', 'account-api']),
    [venue, owner]);
  assert.equal(checkpoint.complete, true, venue + ' exhausted with zero records');
  state.empty = false;
}

async function expandRange(page, state) {
  state.phoenixCount = 101;
  const button = await lookup(page, 'phoenix');
  const select = page.getByLabel('Import range');
  await select.selectOption('100');
  await save(page, button);
  await page.getByText(/Saved closed positions · 100/).waitFor();
  await select.selectOption('all');
  await save(page, button);
  await page.getByText(/Saved closed positions · 101/).waitFor();
  assert.equal((await nativeRows(page, 'phoenix')).length, 101);
}

async function deleteStagedHistory(page) {
  const group = page.getByRole('combobox', { name: 'Account', exact: true });
  await group.selectOption({ label: 'Exchange history · ' + owner + ' / PDA 0 / 0' });
  await page.evaluate(async account => {
    const { openHistoryScan } = await import('./history-pages.js');
    for (const index of ['0', '1']) {
      const scan = await openHistoryScan(['live', 'phoenix', account, index, 'account-api']);
      await scan.read('fees', null, async () => ['pending'], () => ({ next: 'cursor', count: 1 }));
    }
  }, owner);
  page.once('dialog', dialog => dialog.accept());
  await page.getByRole('button', { name: 'Delete this account’s history' }).click();
  await page.getByText('Deleted the imported account history.').waitFor();
  const counts = await page.evaluate(async account => {
    const db = await (await import('./storage.js')).database();
    const counts = [];
    for (const index of ['0', '1']) {
      const scope = ['live', 'phoenix', account, index, 'account-api'];
      const tx = db.transaction(['scans', 'pages', 'streams']);
      const requests = ['scans', 'pages', 'streams'].map(name =>
        tx.objectStore(name).count(name === 'scans' ? scope : IDBKeyRange.bound([scope], [scope, []])));
      await new Promise((resolve, reject) => { tx.oncomplete = resolve; tx.onabort = () => reject(tx.error); });
      counts.push(requests.map(req => req.result));
    }
    return counts;
  }, owner);
  assert.deepEqual(counts, [[0, 0, 0], [1, 1, 1]]);
}

(async () => {
  let server, browser, context, origin;
  const web = process.argv.includes('--web');
  try {
    if (web) {
      server = spawn(process.execPath, [require.resolve('./demo.js')], {
        env: { ...process.env, PORT: '0' }, stdio: ['ignore', 'pipe', 'inherit'],
      });
      const [line] = await once(server.stdout, 'data');
      origin = new URL(String(line).trim().split(' ').at(-1)).origin;
      browser = await chromium.launch(launchOptions(false, true, 'en-US'));
      context = await browser.newContext({ locale: 'en-US' });
    } else {
      context = await launchInstalled('en-US', ['--host-resolver-rules=MAP * ~NOTFOUND']);
      const { manifest } = await workerInfo(context, 'en');
      origin = 'chrome-extension://' + manifest.id;
    }
    const errors = [], state = { minute: 10 };
    context.setDefaultTimeout(12000);
    context.on('weberror', event => errors.push(event.error().message));
    await fixtures(context, state);
    const page = await context.newPage();
    for (const [venue, test] of [['jupiter', checkJupiter], ['phoenix', checkPhoenix]]) {
      await page.goto(origin + '/dashboard.html?venue=' + venue + '&symbol=SOL#journal');
      if (!web) await test(page, state);
      if (venue === 'phoenix') {
        await expandRange(page, state);
        await deleteStagedHistory(page);
      }
      await page.goto(origin + '/dashboard.html?venue=' + venue + '&symbol=SOL&lang=en#journal');
      if (await page.locator('html').getAttribute('lang') !== 'en') await changeLanguage(page, 'en');
      await emptyLookup(page, state, venue);
      assert.deepEqual(errors, []);
      console.log('PASS ' + venue + ' ' + (web ? 'localhost' : 'installed') +
        ' dashboard empty lookup' + (venue === 'phoenix' ? ', range expansion and staged-page deletion' : ''));
    }
  } finally {
    await context?.close();
    await browser?.close();
    server?.kill();
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
