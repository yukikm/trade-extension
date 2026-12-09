// Unmocked BULK acceptance. A fresh profile contains only the local Perp Atlas build.
// Interactive mode lets the operator bind the actual visible native quantity input.
// For automation supply BULK_QUANTITY_SELECTOR targeting one native input.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil, openDailyEditor } = require('./extension-browser.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const inputSelector = process.env.BULK_QUANTITY_SELECTOR;
const requestedUnit = process.env.BULK_QUANTITY_UNIT;

async function verifyNativeOrderValue(page, state) {
  const nativeValue = page.getByRole('heading', { name: /^(注文価値|Order Value)$/i });
  await pauseUntil(async () => {
    const value = await nativeValue.evaluate((heading) => heading.nextElementSibling.textContent);
    return Number(value.replace(/[$,\s]/g, '')) === state.notional;
  }, 10000, 'BULK order value matching the extension');
}

async function verifyReduceOnly(page, panel) {
  const label = page.locator('label').filter({ hasText: /^(削減のみ|Reduce[ -]Only)$/i });
  const checkbox = label.locator('input[type=checkbox]');
  assert.equal(await checkbox.isChecked(), false);
  await label.click();
  assert.equal(await checkbox.isChecked(), true);
  await pauseUntil(
    () => panel.read((root) =>
      root.getElementById('status').textContent.includes('決済専用') &&
      root.getElementById('save').disabled &&
      root.getElementById('t1').textContent === '—'
    ),
    5000,
    'holding the reduce-only estimate'
  );
  await label.click();
  assert.equal(await checkbox.isChecked(), false);
}

async function verifyDaily(page, panel) {
  const editor = await openDailyEditor(page, panel);
  await editor.locator('#baseline').fill('50');
  await Promise.all([editor.waitForEvent('close'), editor.getByRole('button', { name: '試算に反映' }).click()]);
  const projection = await pauseUntil(() => panel.read(root => {
    const text = id => {
      const node = root.getElementById(id);
      return node.textContent + (node.querySelector('.private-amount')?.getAttribute('aria-label') ?? '');
    };
    if (root.getElementById('save').disabled || !text('daily-status').includes('50.00')) return null;
    return { daily: ['d1', 'd2'].map(text), tail: ['l1', 'l2'].map(text), status: text('daily-status') };
  }), 10000, 'the two daily results');
  if (projection.status.includes('保留')) {
    assert.deepEqual(projection.daily, ['—', '—']);
  } else {
    const value = text => Number(text.replace(/[$,+\s]/g, '').replace('−', '-'));
    for (const i of [0, 1]) {
      assert.ok(Math.abs(value(projection.daily[i]) - value(projection.tail[i]) - 50) < 0.011);
    }
  }
  return projection;
}

async function verifySavedPlan(context, panel, state, projection) {
  await panel.click('#save');
  await pauseUntil(() => panel.read((root) => root.getElementById('status').textContent.includes('保存しました')));
  const [plans] = await Promise.all([context.waitForEvent('page'), panel.click('#saved-plans')]);
  await plans.waitForURL('chrome-extension://**/dashboard.html*');
  const saved = plans.locator('.plan-item > .amount-scroll table tbody tr');
  await saved.first().waitFor();
  const amounts = await saved.evaluateAll((rows) =>
    rows.map((row) => Array.from(row.cells).slice(1).map((cell) =>
      Number(cell.textContent.replace(/[$,\s]/g, '').replace('−', '-'))
    ))
  );
  assert.deepEqual(amounts.slice(0, 2), [
    [state.takeProfit, state.compareTakeProfit],
    [state.stopLoss, state.compareStopLoss],
  ]);
  assert.equal(amounts.length, projection ? 3 : 2);
  if (process.argv.includes('--similar')) {
    const savedReplay = await plans.evaluate(async () => {
      const [record] = await (await import('./storage.js')).allPlans();
      return { mode: record.signalMode, reference: record.reference, evaluated: record.evaluated,
        split: record.results?.split, reason: record.historyReason };
    });
    assert.equal(savedReplay.mode, 'similar');
    assert.ok(savedReplay.reference && savedReplay.evaluated > 0, savedReplay.reason);
    assert.ok(savedReplay.split.earlier.count + savedReplay.split.later.count <= savedReplay.evaluated);
    await plans.locator('.plan-item summary').filter({ hasText: '期間別の成績' }).click();
    assert.match(await plans.locator('.plan-item .replay-periods').innerText(), /平均の開き/);
    console.log('PASS 本番の類似局面を保存・再表示', new Date(savedReplay.reference.time).toISOString(), savedReplay.evaluated);
  }
  if (projection) {
    const shown = await saved.nth(2).locator('td').allTextContents();
    const value = text => text.replace(/[+\s]/g, '').replace('−', '-');
    assert.deepEqual(shown.slice(1).map(value), projection.daily.map(value));
    console.log('PASS 下振れ後の当日損益を保存・再表示', projection);
  }
}

async function main() {
  if (requestedUnit && !['SOL', 'USD'].includes(requestedUnit)) throw Error('BULK_QUANTITY_UNIT must be SOL or USD');
  const options = launchOptions(true, Boolean(inputSelector) && process.env.HEADED !== '1');
  const context = await chromium.launchPersistentContext('', options);
  let venueField, previous, unit;
  try {
    const page = await context.newPage();
    // No page.route, worker stubs, fixture data, wallet connection or order submission.
    const response = await page.goto(venue, { waitUntil: 'domcontentloaded', timeout: 35000 });
    if (!response?.ok() || new URL(page.url()).origin !== new URL(venue).origin) {
      throw Error('本番BULK画面を取得できませんでした (HTTP ' + (response?.status() ?? 'unknown') + ')。');
    }
    const { manifest } = await workerInfo(context);
    const panel = await panelDriver(page);
    const host = page.locator('aside[aria-label="Perp Atlas"]');
    await host.waitFor({ timeout: 15000 });
    console.log('Installed MV3', manifest.id, manifest.version, page.url().split(/[?#]/)[0]);
    if (inputSelector) {
      const welcome = page.getByRole('dialog').filter({ hasText: /ログイン|log in|sign in/i }).first();
      await welcome.waitFor({ timeout: 4000 }).catch((error) => {
        if (error.name !== 'TimeoutError') throw error;
      });
      if (await welcome.isVisible()) {
        await page.keyboard.press('Escape');
        await welcome.waitFor({ state: 'hidden' });
      }
      venueField = page.locator(inputSelector);
      await venueField.waitFor({ state: 'visible' });
      assert.equal(await venueField.count(), 1, 'BULK_QUANTITY_SELECTOR must match exactly one input');
      assert.ok(
        await venueField.evaluate(
          (node) =>
            node instanceof HTMLInputElement &&
            ['text', 'number'].includes(node.type) &&
            !node.disabled &&
            !node.readOnly &&
            !node.closest('aside[aria-label="Perp Atlas"]')
        ),
        'Select a visible, editable native order quantity input'
      );
      previous = await venueField.inputValue();
      unit = await venueField.evaluate((field) =>
        field.parentElement.parentElement.querySelector('[aria-haspopup="menu"]')?.innerText.trim()
      );
      assert.ok(['SOL', 'USD'].includes(unit), 'Cannot verify the native quantity unit');
      if (requestedUnit) assert.equal(unit, requestedUnit, 'Native BULK order field has a different unit');
      await panel.setUnit(unit === 'USD' ? 'SOL' : 'USD');
      await panel.click('#pick-size');
      await venueField.click();
      assert.equal(await panel.read((root) => root.getElementById('size').textContent), '数量欄をクリック');
      assert.equal((await panel.observation()).ready, false);
      await page.keyboard.press('Escape');
      await panel.setUnit(unit);
      const hasSide = await panel.read((root) => !!root.getElementById('side').value);
      if (!hasSide) await panel.select('side', 'long');
      await panel.click('注文数量欄を選択');
      await venueField.click();
      if (process.env.BULK_LIMIT_SELECTOR) {
        const limit = page.locator(process.env.BULK_LIMIT_SELECTOR);
        assert.equal(await limit.count(), 1, 'BULK_LIMIT_SELECTOR must match one native limit price input');
        assert.ok(
          await limit.evaluate(
            (n) =>
              n instanceof HTMLInputElement &&
              ['number', 'text'].includes(n.type) &&
              n.value.trim() !== '' &&
              Number.isFinite(Number(n.value.replaceAll(',', ''))) &&
              Number(n.value.replaceAll(',', '')) > 0
          ),
          'The native limit field must already contain a positive price'
        );
        await panel.select('source', 'field');
        await panel.click('#pick-price');
        await limit.click();
      }
    } else {
      console.log('本番注文画面で単位を確認し、「注文数量欄を選択」から数量欄をクリックしてください。');
      console.log('方向を選び、試算が出る正の数量を入力し、続いて数量を変えてください。注文送信は不要です。');
    }
    async function observation(prior) {
      return pauseUntil(
        async () => {
          const state = await panel.observation();
          if (
            !state ||
            !state.ready ||
            !Number.isFinite(state.quantity) ||
            state.quantity <= 0 ||
            state.quantity === prior?.quantity ||
            !Number.isFinite(state.notional) ||
            state.notional <= 0 ||
            !Number.isFinite(state.entryPrice) ||
            state.entryPrice <= 0 ||
            !Number.isFinite(state.takeProfit) ||
            !Number.isFinite(state.stopLoss)
          )
            return;
          const expected = state.unit === 'USD' ? state.quantity : state.quantity * state.entryPrice;
          if (Math.abs(state.notional - expected) > 0.02 + Math.abs(expected) * 1e-8) return;
          return state;
        },
        inputSelector ? 20000 : 120000,
        '実際の数量・入口価格から計算した損益。入力欄・売買方向・単位・価格ソースを確認してください。'
      );
    }
    if (venueField && process.argv.includes('--similar')) {
      await panel.read(root => { root.getElementById('signal-mode').closest('details').open = true; });
      await panel.select('signal-mode', 'similar');
      await panel.read(root => { root.getElementById('signal-mode').closest('details').open = false; });
    }
    if (venueField) await venueField.fill(unit === 'SOL' ? '0.5' : '100');
    const first = await observation();
    if (venueField && unit === 'USD') await verifyNativeOrderValue(page, first);
    if (venueField) await venueField.fill(unit === 'SOL' ? '1' : '200');
    const second = await observation(first);
    if (venueField && unit === 'USD') await verifyNativeOrderValue(page, second);
    if (venueField) {
      assert.deepEqual([first.quantity, second.quantity], unit === 'SOL' ? [0.5, 1] : [100, 200]);
      assert.equal(first.unit, unit);
      assert.equal(second.unit, unit);
      await verifyReduceOnly(page, panel);
      const resumed = await observation();
      assert.equal(resumed.quantity, second.quantity);
      const projection = process.argv.includes('--daily') ? await verifyDaily(page, panel) : null;
      await verifySavedPlan(context, panel, projection ? await observation() : resumed, projection);
      console.log('PASS 本番の単位不一致と決済専用で試算を保留し、通常注文の2サイズの損益を保存・再表示しました。');
    }
    assert.notEqual(second.notional, first.notional);
    assert.notEqual(second.takeProfit, first.takeProfit);
    assert.notEqual(second.stopLoss, first.stopLoss);
    for (const item of [first, second]) console.log(JSON.stringify(item));
    console.log('PASS 本番BULKの数量変更2回を実MV3パネルの損益まで確認しました。');
  } finally {
    try {
      if (venueField && previous !== undefined) await venueField.fill(previous, { timeout: 2000 });
    } finally {
      await context.close();
    }
  }
}

main().catch((err) => {
  console.error('本番受入を完了できませんでした。', err.message);
  process.exitCode = 1;
});
