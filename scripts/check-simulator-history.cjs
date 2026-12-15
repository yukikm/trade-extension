// Installed MV3 in a disposable offline profile. --public-beta uses the
// packaged ZIP, no session, and a simulated response from the public route.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { launchInstalled, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

const venue = 'https://app.bulk.trade/trade/SOL-USD';
const bar = 300_000;
// Every hour begins at 100. Two paths favour a tighter target or a wider
// stop. A third keeps falling and penalizes the very widest stop. Repeat
// these paths in both windows so the winner must change both percentages.
function hourlyBar(time) {
  const slot = Math.floor(time / bar) % 12;
  const phase = Math.floor(time / (12 * bar)) % 6;
  const path = phase === 0
    ? [[100,100.1,98.3,98.4], [98.4,98.5,97.8,97.9], [97.9,98,97.8,97.9]]
    : phase % 2
      ? [[100,100.8,99.9,100.7], [100.7,100.8,98.9,99], [99,99.1,98.9,99]]
      : [[100,100.1,98.9,99], [99,100.8,98.9,100.7], [100.7,100.8,100.1,100.2]];
  const price = path[2][3];
  return [time, ...(path[slot] ?? (slot === 3 ? [price,101,price,101] : [101,101,101,101])), 10];
}

function journal() {
  const start = Math.floor(Date.now() / bar) * bar - 30 * bar;
  const fill = { type: 'fill', venue: 'bulk', symbol: 'SOL-USD', account: 'fixture', quantity: 1, fee: '0.5' };
  // Eight wins of $3 and four losses of $3 after costs, plus an unrelated short.
  const events = Array.from({ length: 13 }, (_, i) => [
    { ...fill, id: 'open-' + i, time: start + 2 * i * bar, side: i === 12 ? 'sell' : 'buy', price: 100 },
    { ...fill, id: 'exit-' + i, time: start + (2 * i + 1) * bar, side: i === 12 ? 'buy' : 'sell', price: i < 8 ? 104 : 98 },
  ]).flat();
  return { version: 1, startsFlat: true, events };
}

async function check(extensionPath) {
  const beta = Boolean(extensionPath);
  const explanationOrigin = beta ? 'https://perp-atlas-explanations.perp-atlas.workers.dev'
    : (await import('../extension/explanation-endpoint.js')).explanationOrigin;
  const { explanationSpec } = await import('../extension/explanation-contract.js');
  const {ZEC:spec} = (await import('../extension/spot-series.js')).knownSpotSeries;
  const unexpected = [], comparisons = [];
  const context = await launchInstalled('ja-JP', [], { offline: true, extensionPath });
  let sparse = false, failOnce = false;
  try {
    context.setDefaultTimeout(7000);
    await context.route(/^https?:/, async route => {
      const request = route.request();
      const url = new URL(request.url());
      if (beta && url.href === explanationOrigin + '/v2/public/explanations' && request.method() === 'POST') {
        const input = request.postDataJSON();
        const schema = explanationSpec(input);
        const headers = await request.allHeaders();
        if (schema && request.serviceWorker() && !headers.authorization && !headers.cookie && !headers.referer &&
            /^[0-9a-f-]{36}$/.test(headers['x-request-id'])) {
          comparisons.push(input);
          if (failOnce) {
            failOnce = false;
            return route.fulfill({ status:503, json:{code:'source_unavailable'} });
          }
          return route.fulfill({ json: { explanation: {
            focus:schema.focus[0], evidence:schema.required, caveat:schema.caveat[0], next:schema.next[0],
          } } });
        }
      }
      if (request.method() !== 'GET' || url.origin === explanationOrigin) {
        unexpected.push(url.href);
        return route.abort();
      }
      if (url.href === venue.replace('SOL','ZEC')) return route.fulfill({ contentType:'text/html', body:'<h1>ZEC-USD</h1>' });
      if (url.href === venue) return route.fulfill({ contentType: 'text/html', body: '<h1>SOL-USD</h1>' });
      const spot = url.hostname === 'api.geckoterminal.com';
      if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
        return route.abort();
      const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
        : Number(url.searchParams.get('endTime')) + 1;
      const rows = Array.from({ length: 48 }, (_, i) => [(end - (48 - i) * bar) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
      if (sparse) {
        // The hourly test has enough price bars, but no valid volume
        // baseline can be established for a similar-market replay.
        const values = Array.from({length:864}, (_,i) => {
          const time = end - (864 - i) * bar;
          return spot ? [time / 1000, 100, 101, 99, 101, 0] : hourlyBar(time);
        });
        const meta = {base:{address:spec.token,coingecko_coin_id:spec.coin},
          quote:{address:spec.counter,coingecko_coin_id:spec.counterCoin}};
        return route.fulfill({json:spot ? {meta,data:{attributes:{ohlcv_list:values}}} : values});
      }
      return route.fulfill({ json: spot ? { data: { attributes: { ohlcv_list: rows } } } : rows });
    });
    const { manifest, worker } = await workerInfo(context, 'ja');
    if (beta) {
      assert.equal(manifest.id, (await import('./beta-identity.js')).betaExtensionId);
      assert.equal(manifest.version, require('../package.json').version);
    }
    const page = await context.newPage();
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor();
    await replaceJournal(page, journal());
    if (!beta) await worker.evaluate(origin => chrome.storage.session.set({
      'perp-atlas/explanation-session': { origin, token: 'a'.repeat(43), expiresAt: Date.now() + 60000 },
    }), explanationOrigin);
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await panel.observation())?.ready);
    const stats = () => panel.read(root => [...root.querySelectorAll('#order-history-preview .private-amount')]
      .map(node => node.getAttribute('aria-label')));
    assert.deepEqual(await stats(), ['12件', '66.7%', '+$1.00']);
    assert.doesNotMatch(await panel.read(root => root.getElementById('order-history-preview').textContent), /fixture|66\.7|1\.00/);
    // Stops are triggered by the low of every candle, then filled at
    // the next open. All net losses, independent of the 12 real closes.
    assert.deepEqual(await panel.read(root => ['signal-mode','exit-mode','replay-rate','replay-count','replay-mean']
      .map(id => root.getElementById(id).value ?? root.getElementById(id).textContent)),
      ['similar','bracket','0.0%','33件中 0勝 33敗 · 同じ元本で試算','-$0.22']);
    assert.match(await panel.read(root => root.getElementById('ten-summary').innerText), /10回中4回/);
    await panel.read(root => { root.getElementById('ten-plan').open = true; root.getElementById('ten-targets').focus(); });
    await page.keyboard.press('Home');
    assert.match(await panel.read(root => root.getElementById('ten-total').textContent), /^-\$/);
    await page.keyboard.press('End');
    assert.match(await panel.read(root => root.getElementById('ten-total').textContent), /^\+\$/);
    await panel.read(root => { root.getElementById('ten-plan').open = false; });
    // Reproduce Chrome loading about:srcdoc on insertion despite the correct
    // extension src. Exercise both one-use handoffs with the actual MV3 worker.
    await panel.read(root => {
      const observer = new MutationObserver(() => {
        const frame = root.querySelector('#panel-detail iframe');
        if (!frame || frame.hasAttribute('data-empty-at-insert')) return;
        frame.setAttribute('data-empty-at-insert','');
        frame.setAttribute('srcdoc','');
      });
      observer.observe(root, { childList:true, subtree:true });
    });
    const recovered = () => panel.read(root =>
      !!root.querySelector('#panel-detail iframe[data-empty-at-insert]:not([srcdoc])'));
    const matches = await panel.openDetail('#order-history', '#save:enabled');
    assert.ok(await recovered(), 'trade details recovered from an empty srcdoc');
    await matches.locator('#similar-outcomes[open]').waitFor();
    assert.ok(await matches.locator('#similar-heading').evaluate(n => n === document.activeElement));
    assert.match(await matches.locator('#similar-trades').innerText(), /\$3\.00/);
    await panel.closeDetail(matches);
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(comparisons, [], 'reviewing matches must not send a comparison');
    const label = beta ? 'AIで利確・損切を比較' : '利確・損切を比較';
    assert.equal(await panel.read(root => root.getElementById('order-ai').textContent), label);
    for (const id of ['order-history-ai','order-ai']) {
      assert.ok(await panel.read((root,id) => root.getElementById(id).checkVisibility(),id));
      await panel.read((root,id) => root.getElementById(id).click(),id);
      assert.equal(await panel.read(root => !!root.getElementById('panel-detail')), false,
        'a synthetic click cannot authorize a comparison');
    }
    // All 33 baseline entries cross both of the tightest thresholds in
    // one candle. Their order cannot be recovered, even for the model.
    const ambiguous = await panel.openDetail('#order-ai', '#bracket-report');
    await ambiguous.locator('#bracket-summary').filter({hasText:'比較できる取引が足りません'}).waitFor();
    assert.equal(await ambiguous.locator('#bracket-report .ai-result').count(),0);
    await panel.closeDetail(ambiguous);
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(comparisons, [], 'ambiguous exits must stay local');
    const frame = await panel.openDetail('#order-history-ai', '#save:enabled');
    assert.ok(await recovered(), 'AI comparison recovered from an empty srcdoc');
    const question = frame.locator('#explain-history .ai-question');
    await question.waitFor();
    const preview = frame.locator('#explain-history .ai-body');
    if (beta) {
      const result = preview.locator('.ai-result');
      await result.waitFor();
      assert.match(await result.innerText(), /12件.*\+\$1\.00/);
      assert.doesNotMatch(await preview.innerText(), /接続コード|利用枠を照会する|この内容で説明を作る/);
      assert.deepEqual(comparisons, [{
        version:2, task:'history_compare', locale:'ja', scope:'mixed', basis:'similar_setups',
        facts:['actual_positive','simulated_negative','actual_10_29','variable_size','fixed_size','different_cost_scope'],
        limits:['different_populations'],
      }]);
    } else {
      assert.ok(await question.evaluate(node => node === document.activeElement));
      assert.equal(await question.getAttribute('aria-expanded'), 'true');
      await preview.getByRole('button', { name: '利用枠を照会する' }).waitFor();
      assert.match(await preview.innerText(), /12件.*\+\$1\.00/);
      const outgoing = await preview.locator('pre').textContent();
      assert.equal(JSON.parse(outgoing).task, 'history_compare');
      assert.doesNotMatch(outgoing, /fixture|SOL|1\.00/);
    }
    const used = new URL(frame.url());
    await panel.closeDetail(frame);
    await panel.select('side', 'short');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(await stats(), ['1件', '100.0%', '+$1.00']);
    assert.equal(await panel.read(root => root.getElementById('order-history-ai').checkVisibility()), false,
      'one personal match cannot enable a personal AI comparison');
    assert.equal(await panel.read(root => root.getElementById('order-ai').textContent), label);
    await panel.select('side', 'long');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(await stats(), ['12件', '66.7%', '+$1.00']);
    // If the ledger changes between the estimate and the explanation, even
    // one remaining account may belong to someone else. Require selection.
    const other = await context.newPage();
    if (beta) {
      used.pathname = '/dashboard.html';
      await other.goto(used.href);
      await other.locator('#status').filter({ hasText: '有効期限' }).waitFor();
      assert.equal(comparisons.length, 1, 'reopening an old receipt cannot submit again');
    }
    await other.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await other.locator('#save:enabled').waitFor();
    const next = journal();
    next.events = next.events.map(event => ({ ...event, account: 'another-account' }));
    await replaceJournal(other, next);
    await other.close();
    await page.bringToFront();
    const changed = await panel.openDetail('#order-history-ai', '#save:enabled');
    const selector = changed.locator('#similar-account');
    await selector.waitFor();
    assert.equal(await selector.inputValue(), '');
    assert.ok(await selector.evaluate(node => document.activeElement === node));
    assert.equal(await changed.locator('#explain-history .ai-question').count(), 0);
    await panel.closeDetail(changed);
    if (beta) assert.equal(comparisons.length, 1, 'a different history must not be submitted');
    sparse = true;
    await page.goto(venue.replace('SOL','ZEC'));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const zec = await panelDriver(page);
    await zec.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.ok(await zec.read(root => root.getElementById('hourly-test').checkVisibility() &&
      root.getElementById('replay-rule').textContent.includes('出来高') &&
      !root.getElementById('order-ai').checkVisibility() && root.getElementById('replay-stats').hidden));
    const before = await zec.observation();
    await zec.click('#hourly-test');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.deepEqual(await zec.observation(), before);
    assert.ok(await zec.read(root => root.getElementById('signal-mode').value === 'hourly' &&
      root.getElementById('replay-rule').textContent.includes('毎時00分') &&
      root.getElementById('replay-count').textContent.includes('/72件を検証') &&
      root.getElementById('replay-stats').checkVisibility() && root.getElementById('order-ai').checkVisibility()));
    assert.equal(await zec.read(root => root.getElementById('order-ai').textContent),label);
    await zec.read(root => root.getElementById('order-ai').click());
    assert.equal(await zec.read(root => !!root.getElementById('panel-detail')),false);
    // Change the visible TP before an input handler can refresh the
    // pending estimate. Even a real click cannot use this stale receipt.
    await zec.read(root => { root.getElementById('target').value = '3'; });
    await zec.click('#order-ai');
    await pauseUntil(() => zec.read(root => root.getElementById('action-status').textContent.includes('注文試算が変わりました')));
    assert.equal(await zec.read(root => !!root.getElementById('panel-detail')),false);
    await zec.read(root => { root.getElementById('target').value = '2'; });
    assert.equal(comparisons.length,beta ? 1 : 0);
    const exits = await zec.openDetail('#order-ai','#bracket-report');
    const report = exits.locator('#bracket-report');
    await report.waitFor();
    assert.equal(new URL(exits.url()).hash, '#brackets');
    const summary = report.locator('#bracket-summary');
    await summary.waitFor();
    assert.match(await summary.innerText(), /利確 0\.5%・損切 1\.5%/);
    assert.deepEqual(await summary.locator('tbody tr').first().locator('td').allInnerTexts(), ['2% / 1%', '0.5% / 1.5%']);
    const comparison = await summary.locator('tbody tr').filter({hasText:'1回平均'}).locator('td').allInnerTexts();
    assert.match(comparison[0], /^-\$/);
    assert.match(comparison[1], /^\+\$/);
    assert.match(await report.locator('.validation').innerText(), /前半.*後半.*後半はプラス/s);
    if (beta) {
      await report.locator('.ai-result').waitFor();
      assert.deepEqual(comparisons[1], {
        version:2, task:'bracket_compare', locale:'ja', scope:'public', basis:'matched_entries',
        facts:['selection_candidate','training_net_positive','later_net_positive','current_net_negative',
          'later_mean_higher','later_wins_more','later_worst_same','timing_some','target_more','stop_fewer','time_same','later_10_29'],
        limits:['held_out'],
      });
    } else assert.equal(await report.locator('.ai-result').count(),0);
    assert.doesNotMatch(await report.innerText(), /接続コード|利用枠を照会する|この内容で説明を作る/);
    const grid = report.locator('#bracket-grid');
    await grid.locator('summary').click();
    await grid.locator('tbody tr').first().waitFor();
    assert.match(await grid.locator('thead').innerText(), /利確\s*\/\s*損切.*前半.*後半/s);
    const rows = await grid.locator('tbody tr').evaluateAll(list =>
      list.map(row => [...row.cells].map(cell => cell.innerText)));
    assert.equal(rows.length,25);
    assert.equal(new Set(rows.map(row => row[0])).size,25);
    assert.match(rows[0][0], /0\.5%\s*\/\s*1\.5%/);
    assert.ok(rows[0].slice(1,3).every(value => value.includes('+$')), 'both periods profitable');
    const original = rows.find(row => /(?:^|\s)2%\s*\/\s*1%/.test(row[0]));
    assert.ok(original?.slice(1,3).every(value => value.includes('-$')), 'current exits lose in both periods');
    await grid.getByRole('button',{name:/両期間プラス/}).click();
    const green = grid.locator('tbody tr:visible');
    assert.ok(await green.count() > 0 && await green.count() < rows.length);
    assert.ok(await green.evaluateAll(list => list.every(row =>
      [...row.cells].slice(1,3).every(cell => cell.innerText.startsWith('+$')))));
    await grid.getByRole('button',{name:/全条件/}).click();
    assert.equal(await green.count(),rows.length);
    for (const width of [375,1440]) {
      await page.setViewportSize({width,height:820});
      await pauseUntil(() => exits.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        2500,'no horizontal overflow at ' + width);
    }
    const consumed = new URL(exits.url());
    await zec.closeDetail(exits);
    assert.deepEqual(await zec.observation(),before,'reviewing exit scenarios must not change order inputs');
    consumed.pathname = '/dashboard.html';
    const reused = await context.newPage();
    await reused.goto(consumed.href);
    await reused.locator('#status').filter({hasText:'有効期限'}).waitFor();
    assert.equal(await reused.locator('#bracket-grid:visible').count(),0);
    await reused.close();
    await page.bringToFront();
    await pauseUntil(async () => (await zec.observation())?.ready);
    if (beta) {
      assert.equal(comparisons.length,2,'reopening the exit search must not generate again');
      // The historical-details button uses the same search. An outage
      // cannot hide the local results or initiate another paid request.
      failOnce = true;
      await zec.click('#order-analysis');
      const fallback = await zec.openDetail('#order-explain','#bracket-report');
      const retry = fallback.getByRole('button',{name:'AI解説を再試行'});
      await retry.waitFor();
      assert.match(await fallback.locator('#bracket-summary').innerText(), /0\.5%.*1\.5%/s);
      assert.equal(await fallback.locator('#bracket-grid tbody tr').count(),25);
      assert.equal(comparisons.length,3);
      await retry.click();
      await fallback.locator('#bracket-report .ai-result').waitFor();
      assert.deepEqual(comparisons.slice(2),[comparisons[1],comparisons[1]]);
      await zec.closeDetail(fallback);
      await zec.click('← 注文条件に戻る');
      await pauseUntil(async () => (await zec.observation())?.ready);
    }
    await zec.click('#hourly-test');
    await pauseUntil(async () => (await zec.observation())?.ready);
    assert.ok(await zec.read(root => root.getElementById('signal-mode').value === 'similar' &&
      !root.getElementById('order-ai').checkVisibility() && root.getElementById('replay-stats').hidden));
    assert.deepEqual(unexpected, []);
    assert.equal(comparisons.length, beta ? 4 : 0);
    console.log(beta ? 'PASS packaged beta, one-click history and TP/SL comparisons, 25 pairs, categorical inputs only, no login or quota, one-use receipts'
      : 'PASS sparse-market hourly TP/SL search, 25 pairs, ten-trade scenario, private match details, history preview, side change and account replacement');
  } finally { await context.close(); }
}

(async () => {
  if (process.argv.length === 2) return check();
  assert.deepEqual(process.argv.slice(2), ['--public-beta']);
  const dir = mkdtempSync(join(tmpdir(), 'perp-atlas-public-comparisons-'));
  try {
    const archive = 'perp-atlas-' + require('../package.json').version + '-beta.zip';
    execFileSync('python3', ['-m', 'zipfile', '-e', join(__dirname, '../dist', archive), dir]);
    await check(dir);
  } finally { rmSync(dir, {recursive:true, force:true}); }
})().catch(error => { console.error(error); process.exitCode = 1; });
