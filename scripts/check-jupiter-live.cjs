// Read the wallet-disconnected Jupiter SOL order summary. Only the collateral
// field and TP/SL switch are operated; the order button is read, never clicked.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');

async function quotedSize(page, side) {
  const prefix = side === 'long' ? 'Long/Buy ' : 'Short/Sell ';
  return page
    .locator('button > [aria-live="polite"][aria-atomic="true"]:visible')
    .evaluateAll((nodes, prefix) => {
      const rows = nodes.map((node) => node.innerText.trim()).filter((s) => s.startsWith(prefix));
      if (rows.length !== 1) return null;
      const match = /^([\d,.]+) SOL$/.exec(rows[0].slice(prefix.length));
      return match ? Number(match[1].replaceAll(',', '')) : null;
    }, prefix);
}

async function check(context, side) {
  const page = await context.newPage();
  try {
    const response = await page.goto('https://jup.ag/perps/' + side + '/SOL', {
      waitUntil: 'domcontentloaded',
    });
    assert.ok(response?.ok());
    const panel = await panelDriver(page);
    const collateral = page.getByRole('textbox', { name: 'Collateral amount', exact: true });
    await collateral.waitFor();
    await page
      .locator('#perps-market-sidebar button[aria-label="Select SOL market"][aria-current="true"]')
      .waitFor();
    await panel.click('#pick-size');
    await collateral.click();
    async function estimate(previous) {
      return pauseUntil(
        async () => {
          const quoted = await quotedSize(page, side);
          const state = await panel.observation();
          return (
            quoted > 0 &&
            quoted !== previous?.quantity &&
            state?.ready &&
            state.quantity === quoted &&
            state.unit === 'SOL' &&
            state.side === side &&
            state
          );
        },
        30000,
        'Jupiter ' + side + ' position quote and extension estimate'
      ).catch(async (error) => {
        const status = await panel.read((root) =>
          ['size', 'status', 'market-info'].map((id) => root.getElementById(id)?.textContent).join(' / ')
        );
        throw Error(error.message + ' (' + status + ')');
      });
    }
    await pauseUntil(
      () =>
        panel.read((root) => {
          const value = root.getElementById('market-info').textContent;
          return (
            value.includes('観測') ||
            /取得できません|失敗|ありません|取得を保留|HTTP|再取得してください/.test(value)
          );
        }),
      25000,
      'Jupiter oracle response'
    );
    const info = await panel.read((root) => root.getElementById('market-info').textContent);
    if (!info.includes('観測')) {
      assert.equal(await panel.read((root) => root.getElementById('save').disabled), true);
      console.log('Oracle reference unavailable:', info);
      await panel.select('source', 'manual');
      await panel.read((root) => {
        const manual = root.getElementById('manual');
        manual.value = '60';
        manual.dispatchEvent(new Event('input', { bubbles: true }));
      });
    } else {
      assert.match(info, /Pyth.*5分足終値/);
    }
    let last;
    for (const value of ['1', '2']) {
      await collateral.fill(value);
      const result = await estimate(last);
      assert.ok(Math.abs(result.notional - result.quantity * result.entryPrice) <= 0.011);
      assert.ok(result.takeProfit > 0 && result.stopLoss < 0);
      console.log(
        'Jupiter',
        side,
        'collateral',
        value,
        'quoted SOL',
        result.quantity,
        'reference price',
        result.entryPrice
      );
      last = result;
    }
    const multiplier = side === 'long' ? 50 : 100;
    await page.getByRole('button', { name: 'Set leverage to ' + multiplier + 'x', exact: true }).click();
    const leveraged = await estimate(last);
    assert.ok(leveraged.quantity > last.quantity);
    await panel.click('#save');
    await pauseUntil(() =>
      panel.read((root) => root.getElementById('status').textContent.includes('保存しました'))
    );
    const [dashboard] = await Promise.all([context.waitForEvent('page'), panel.click('#saved-plans')]);
    await dashboard.waitForURL('chrome-extension://**/dashboard.html*');
    const record = dashboard
      .locator('.plan-item')
      .filter({ hasText: 'SOL ' + (side === 'long' ? 'ロング' : 'ショート') })
      .first();
    await record.waitFor().catch(async (error) => {
      throw Error(error.message + ' ' + dashboard.url() + ' ' +
        await dashboard.locator('#plan-list').innerText() + ' ' + await dashboard.locator('#status').innerText());
    });
    assert.ok((await record.innerText()).includes('注文欄 ' + leveraged.quantity + ' SOL'));
    const outcomes = await record
      .getByRole('table', { name: '保存時の条件付き損益（費用控除後）', exact: true }).locator('tbody tr')
      .evaluateAll((rows) =>
        rows.map((row) =>
          [...row.cells]
            .slice(1)
            .map((cell) => Number(cell.textContent.replace(/[$,\s]/g, '').replace('−', '-')))
        )
      );
    assert.deepEqual(outcomes, [
      [leveraged.takeProfit, leveraged.compareTakeProfit],
      [leveraged.stopLoss, leveraged.compareStopLoss],
    ]);
    await dashboard.close();
    await page.bringToFront();
    const limit = page.getByRole('tab', { name: 'Limit', exact: true });
    if (await limit.isEnabled()) {
      await limit.click();
      const price = page.getByRole('textbox', { name: 'Limit price', exact: true });
      const target = Number((last.entryPrice * (side === 'long' ? 0.995 : 1.005)).toFixed(2));
      await price.fill(String(target));
      await collateral.fill(side === 'short' ? '20' : '1');
      await panel.click('#pick-size');
      await collateral.click();
      await panel.select('source', 'field');
      await panel.click('#pick-price');
      await price.click();
      const limitState = await estimate();
      assert.equal(limitState.entryPrice, target);
      assert.equal(limitState.entrySource, 'field');
      console.log('Jupiter', side, 'native Limit price', target, 'quoted SOL', limitState.quantity);
      await page.getByRole('tab', { name: 'Market', exact: true }).click();
      await panel.select('source', 'market');
      await panel.click('#pick-size');
      await collateral.click();
    } else {
      console.log('Jupiter Limit tab disabled on the disconnected production form.');
    }
    const exits = page.getByRole('switch', { name: 'Add TP/SL', exact: true });
    await exits.click();
    await pauseUntil(
      () =>
        panel.read(
          (root) => root.getElementById('save').disabled && root.getElementById('n1').textContent === '—'
        ),
      5000,
      'held TP/SL'
    );
    await exits.click();
    await collateral.fill('');
    await pauseUntil(
      () =>
        panel.read(
          (root) => root.getElementById('save').disabled && root.getElementById('n1').textContent === '—'
        ),
      5000,
      'empty collateral'
    );
  } catch (error) {
    const panel = await panelDriver(page);
    const visible = await panel.read((root) => {
      const target = root.getElementById('pick-size');
      const rect = target.getBoundingClientRect();
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
      return [target.checkVisibility(), root.getElementById('toggle').getAttribute('aria-expanded'),
        hit?.tagName, hit?.getAttribute('role'), hit?.getAttribute('aria-label')];
    }).catch(() => null);
    throw Error(side + ' ' + page.url() + ' ' + JSON.stringify(visible) + ' ' + error.stack);
  } finally {
    await page.close();
  }
}

async function main() {
  const context = await chromium.launchPersistentContext('', { ...launchOptions(true), locale: 'en-US' });
  try {
    const { worker } = await workerInfo(context);
    // The exchange ticket is English. These checks exercise the Japanese extension UI.
    await worker.evaluate(() => chrome.storage.local.set({ 'perp-atlas/language': 'ja' }));
    await check(context, 'long');
    await check(context, 'short');
    console.log('PASS Jupiter SOL 本番の成行・売買方向、担保変更後の建玉数量、TP/SL中の保留');
  } finally {
    await context.close();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
