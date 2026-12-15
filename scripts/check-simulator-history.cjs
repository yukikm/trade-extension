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

// Eight tradable :00 entries and nine each at :15, :30 and :45. Each
// reaches the stop and fills on the following candle. Anchor the clusters
// inside the 72h window so the expected counts do not depend on wall time.
function monBars(end) {
  const rows = Array.from({length:864}, (_,i) => [end - (864-i)*bar, 0.02, 0.02, 0.02, 0.02, 0]);
  const first = 12 - (rows[0][0] / bar) % 12;
  for (let hour = first; hour < rows.length; hour += 8 * 12) {
    for (let i = hour === first ? 3 : 0; i < 12; i += 3) {
      const time = rows[hour+i][0];
      rows[hour+i] = [time, 0.02, 0.02, 0.0197, 0.0197, 10];
      rows[hour+i+1] = [time+bar, 0.0197, 0.02, 0.0197, 0.02, 10];
    }
  }
  rows.at(-1)[5] = 10; // A current price, too late for a completed trade.
  return rows;
}

async function checkSparseMarkets(page, beta, extensionId) {
  async function plan(symbol, fixedPrice) {
    await page.goto(venue.replace('SOL',symbol));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    await panel.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('10');
    if (fixedPrice) {
      await panel.read(root => root.getElementById('entry').focus());
      await page.keyboard.type(fixedPrice);
    }
    await pauseUntil(async () => (await panel.observation())?.ready, 10000, symbol + ' plan');
    return panel;
  }
  const mon = await plan('MON');
  assert.deepEqual(await mon.read(root => ['side','manual-size','target','stop','hold'].map(id =>
    root.getElementById(id).value)), ['long','10','2','1','15']);
  assert.match(await mon.read(root => root.getElementById('replay-rule').innerText), /先物.*15分ごと/);
  assert.match(await mon.read(root => root.getElementById('replay-count').innerText), /^35\/288件を検証 · 0勝 35敗/);
  assert.ok(await mon.read(root => root.getElementById('replay-stats').checkVisibility() &&
    root.getElementById('replay-verdict').dataset.outcome === 'loss'));
  const detail = await mon.openDetail('#order-ai','#bracket-report');
  const report = detail.locator('#bracket-report');
  const comparison = await checkComparison(report,beta);
  assert.match(await report.locator('.eyebrow').innerText(), /MON.*15分ごと/);
  assert.deepEqual(comparison[0],['ロング','15分ごと','15分','2%','1%']);
  assert.deepEqual(comparison[1],['ショート','15分ごと','5分','2%','1%']);
  assert.match(await report.innerText(), /8件.*(?:偶然|参考|少な)/s);
  await mon.closeDetail(detail);

  // A user-selected hourly rule stays hourly even though automatic mode
  // found more fills. Switching views must retain the manually entered price.
  await mon.read(root => root.getElementById('entry').focus());
  await page.keyboard.type('0.021');
  await mon.manage();
  await mon.read(root => {
    root.getElementById('order-rules').open = true;
    root.getElementById('timing-test').open = true;
  });
  await mon.select('signal-mode','hourly');
  await mon.simulator();
  await pauseUntil(() => mon.read(root => root.getElementById('replay-count').innerText.startsWith('8/72件を検証')),
    5000, 'MON explicit hourly replay');
  assert.equal((await mon.observation()).entryPrice, 0.021);

  // Now the positive training leader is the user's own plan. Avoid
  // presenting identical settings as an improvement.
  await mon.manage();
  await mon.select('signal-mode','quarterHourly');
  await mon.select('hold','5');
  await mon.simulator();
  await mon.select('side','short');
  await pauseUntil(() => mon.read(root => root.getElementById('replay-verdict').dataset.outcome === 'gain' &&
    !root.getElementById('order-ai').disabled), 5000, 'MON profitable short');
  const own = await mon.openDetail('#order-ai','#bracket-report');
  await checkSamePlan(own.locator('#bracket-report'),beta,'plan');
  await mon.closeDetail(own);

  // Interrupt a pending history load after the fixed-price estimate is
  // ready. Headless Chromium keeps background pages visible, so dispatch
  // the two visibility changes in the installed content script's world.
  const session = await page.context().newCDPSession(page);
  let contextId, pending;
  session.on('Runtime.executionContextCreated', ({context}) => {
    if (context.origin === 'chrome-extension://' + extensionId) contextId = context.id;
  });
  await session.send('Runtime.enable');
  await page.context().route(url => url.searchParams.get('symbol') === 'DOGE-USD',
    route => { pending = route; }, {times:1});
  const doge = await plan('DOGE','0.1');
  await pauseUntil(() => contextId && pending, 5000, 'DOGE pending history');
  const visibility = hidden => session.send('Runtime.evaluate', {contextId, expression:
    (hidden ? 'Object.defineProperty(document,"hidden",{configurable:true,value:true});' : 'delete document.hidden;') +
    'document.dispatchEvent(new Event("visibilitychange"));'});
  await visibility(true);
  await pending.abort();
  await visibility(false);
  await session.detach();
  await pauseUntil(() => doge.read(root => root.getElementById('replay-rule').innerText.includes('約定')),
    5000, 'DOGE history resumed after tab switch');
  assert.equal((await doge.observation()).entryPrice, 0.1);
  assert.ok(await doge.read(root => root.getElementById('replay-verdict').checkVisibility() &&
    root.getElementById('replay-verdict').dataset.outcome === 'insufficient' &&
    !root.getElementById('replay-stats').checkVisibility() && !root.getElementById('order-ai').checkVisibility()),
    'zero volume must not yield fabricated fills or a strategy comparison');

  // A failed request for a known spot pool must not discard valid perp bars.
  const btc = await plan('BTC');
  assert.match(await btc.read(root => root.getElementById('replay-rule').innerText), /先物.*毎時00分/);
  assert.match(await btc.read(root => root.getElementById('replay-count').innerText), /\/72件を検証/);
  assert.ok(await btc.read(root => root.getElementById('order-ai').checkVisibility()));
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

// The selection prompt contains early ranks, signs and count ranges.
// No venue, ticker, personal history, raw amounts or later results.
function checkSelection(input, profitable) {
  assert.deepEqual(input, {
    version:2, locale:'ja', task:'strategy_select', scope:'public', basis:'early_period', limits:['training_only'],
    facts:profitable ? [
      'option_1_mean_positive_rank_1','option_1_win_rank_1_worst_rank_1','option_1_count_30_plus_rank_2',
      'option_2_mean_positive_rank_2','option_2_win_rank_1_worst_rank_2','option_2_count_30_plus_rank_1',
    ] : [
      'option_1_mean_negative_rank_1','option_1_win_rank_1_worst_rank_1','option_1_count_10_29_rank_2',
      'option_2_mean_negative_rank_1','option_2_win_rank_1_worst_rank_1','option_2_count_10_29_rank_1',
    ],
  });
}

// Read rendered text only. The selection and validation periods remain
// available in the folded details, never in the primary result.
const technical = /前半|後半|ホールドアウト|学習期間|訓練期間|接続コード|利用枠を照会する|この内容で説明を作る/;
async function checkResult(report, withAI, outcome) {
  const validation = report.locator('#strategy-validation');
  if (outcome !== 'insufficient')
    await validation.locator(withAI ? '.ai-result' : '.local-result').waitFor();
  const heading = validation.locator('h1');
  await heading.waitFor();
  assert.equal(await heading.getAttribute('data-outcome'),outcome);
  assert.equal(await report.locator('details[open]').count(),0);
  assert.doesNotMatch(await report.innerText(),technical);
  if (outcome !== 'insufficient') assert.match(await validation.innerText(),/費用|手数料/);
  return validation;
}

async function checkSamePlan(report, withAI, outcome) {
  const validation = await checkResult(report,withAI,outcome);
  const positive = outcome === 'plan';
  assert.match(await validation.locator('h1').innerText(),positive ? /あなたのプラン.*黒字/ : /あなたのプラン.*赤字/);
  const text = await validation.innerText();
  assert.match(text,/あなたのプランと同じ/);
  assert.match(text,positive ? /過去8件の試算/ : /過去7件の試算/);
  assert.match(text,positive ? /勝率\s*100%/ : /勝率\s*0%/);
  assert.match(text,positive ? /1回平均.*\+<\$0\.01/s : /1回平均.*-\$0\.22/s);
  assert.equal(await validation.locator('table.strategy-pick').count(),0);
}

async function checkComparison(report, withAI) {
  const validation = await checkResult(report,withAI,'improved');
  assert.match(await validation.locator('h1').innerText(),/条件を変えると黒字/);
  assert.match(await validation.innerText(),/同じ相場\d+件で.*比較/);
  const table = validation.locator('table.strategy-pick');
  await table.waitFor();
  assert.deepEqual((await table.locator('thead th').allInnerTexts()).slice(1),
    ['あなたのプラン',withAI ? 'AIの候補' : '比較候補']);
  const rows = await table.locator('tbody tr').evaluateAll(rows =>
    rows.map(row => [...row.cells].map(cell => cell.innerText)));
  assert.deepEqual(rows.map(row => row[0]),['売買方向','入る時刻','最長保有','利確幅','損切幅','勝率','1回平均']);
  assert.deepEqual(rows[5].slice(1),['0%','100%']);
  assert.deepEqual(await table.locator('tbody .changed').allInnerTexts(),
    rows.slice(0,5).filter(([,a,b]) => a !== b).map(row => row[2]));
  assert.match(rows[6][1],/^-<?\$/);
  assert.match(rows[6][2],/^\+<?\$/);
  assert.match(await validation.locator('.profit-change').innerText(),/1回平均の損益が\$[\d.]+改善|1回あたりの改善額は1セント未満/);
  return [1,2].map(c => rows.slice(0,5).map(row => row[c]));
}

async function checkStrategies(report, withAI) {
  const columns = await checkComparison(report,withAI);
  assert.deepEqual(columns[0],['ロング','毎時00分','15分','2%','1%']);
  assert.deepEqual(columns[1],withAI ? ['ロング','毎時15分','5分','2%','1%'] :
    ['ショート','毎時30分','60分','2%','1%']);
  const pick = columns[1].join(' ');
  const validation = report.locator('#strategy-validation');
  const rationale = validation.locator('details.reason');
  await rationale.locator('summary').click();
  assert.match(await rationale.innerText(),/前半.*(?:70%|7割).*後半.*(?:30%|3割)/s);
  assert.match(await rationale.innerText(), /後半もプラス/);
  assert.match(await validation.locator('.periods').innerText(),/前半.*後半/s);
  await rationale.locator('summary').click();
  const summary = report.locator('#strategy-summary');
  await summary.locator(':scope > summary').click();
  const text = await summary.innerText();
  assert.match(text,/800通りを試算、785通りを集計/);
  for (const label of ['ロング','毎時00分','15分','件','勝率','1回平均','+$','-$']) assert.ok(text.includes(label),text);
  const method = summary.locator('summary').filter({hasText:'試した条件と集計方法'});
  await method.click();
  const explanation = await method.locator('..').innerText();
  assert.match(explanation,/前半.*7割.*後半.*3割/s);
  assert.match(explanation,/全期間10件.*前半5件.*後半3件/s);
  assert.match(explanation,/手数料.*滑り.*保有費用/s);
  await method.click();
  await summary.locator(':scope > summary').click();
  return pick;
}

async function checkStrategyGrid(report) {
  const grid = report.locator('#strategy-grid');
  await grid.locator(':scope > summary').click();
  const visible = grid.locator('tbody tr:visible');
  await visible.first().waitFor();
  assert.match(await grid.locator('thead').innerText(),/全期間.*前半.*後半/s);
  assert.equal(await visible.count(),12);
  const first = await visible.first().innerText();
  await grid.getByRole('button',{name:'次へ'}).click();
  assert.notEqual(await visible.first().innerText(),first);
  await grid.getByRole('button',{name:'前へ'}).click();
  assert.equal(await visible.first().innerText(),first);
  const filters = {
    side:['long','short'], entry:['0','5','15','30'], hold:['5','15','30','60'], profit:['both','positive'],
  };
  const field = key => grid.locator('#strategy-' + key);
  for (const [key,values] of Object.entries(filters)) {
    const actual = await field(key).locator('option').evaluateAll(options => options.map(o => o.value));
    assert.deepEqual(actual.sort(),['',...values].sort());
    await field(key).selectOption('');
  }
  // Check the cross product rather than merely checking the filter labels.
  for (const [side,label] of [['short','ショート'],['long','ロング']]) {
    await field('side').selectOption(side);
    for (const entry of filters.entry) {
      await field('entry').selectOption(entry);
      for (const hold of filters.hold) {
        await field('hold').selectOption(hold);
        const rows = await visible.evaluateAll(rows => rows.map(row => row.cells[0].innerText));
        assert.ok(rows.length && rows.length <= 25,[side,entry,hold,rows.length]);
        const needle = label + ' · 毎時' + entry.padStart(2,'0') + '分 · 最長' + hold + '分';
        assert.ok(rows.every(text => text.includes(needle) && /利確 .*%.*損切 .*%/.test(text)),[needle,rows[0]]);
      }
    }
  }
  for (const key of ['side','entry','hold']) await field(key).selectOption('');
  for (const profit of filters.profit) {
    await field('profit').selectOption(profit);
    const rows = await visible.evaluateAll(list => list.map(row => [...row.cells].map(cell => cell.innerText)));
    assert.ok(rows.length > 0);
    const columns = profit === 'positive' ? [1] : [2,3];
    assert.ok(rows.every(row => columns.every(index => row[index].includes('+$'))));
  }
}

// The nested exit-only replay must retain the original 25-way matched
// comparison. Opening or filtering it must never request another model call.
async function checkBrackets(report) {
  await report.locator('#bracket-only > summary').click();
  const summary = report.locator('#bracket-only #bracket-summary');
  await summary.waitFor();
  assert.match(await summary.innerText(), /利確 0\.5%・損切 1\.5%/);
  assert.deepEqual(await summary.locator('tbody tr').first().locator('td').allInnerTexts(), ['2% / 1%', '0.5% / 1.5%']);
  const comparison = await summary.locator('tbody tr').filter({hasText:'1回平均'}).locator('td').allInnerTexts();
  assert.match(comparison[0], /^-\$/);
  assert.match(comparison[1], /^\+\$/);
  assert.match(await report.locator('#bracket-only .validation').innerText(), /前半.*後半.*後半はプラス/s);
  const grid = report.locator('#bracket-grid');
  await grid.locator(':scope > summary').click();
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
}

async function check(extensionPath) {
  const beta = Boolean(extensionPath);
  const explanationOrigin = beta ? 'https://perp-atlas-explanations.perp-atlas.workers.dev'
    : (await import('../extension/explanation-endpoint.js')).explanationOrigin;
  const { explanationSpec } = await import('../extension/explanation-contract.js');
  const { ZEC, ETH, BTC } = (await import('../extension/spot-series.js')).knownSpotSeries;
  const unexpected = [], comparisons = [];
  const firstSelection = Promise.withResolvers();
  const context = await launchInstalled('ja-JP', [], { offline: true, extensionPath });
  let sparse = false, missingEarly = false, failOnce = false, spotLimited = false;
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
          if (input.task === 'strategy_select') await firstSelection.promise;
          if (failOnce) {
            failOnce = false;
            return route.fulfill({ status:503, json:{code:'source_unavailable'} });
          }
          // Deliberately select a different finalist from the offline
          // mean leader. A successful render must honor the model choice.
          const coverage = input.task === 'strategy_select' && sparse;
          return route.fulfill({ json: { explanation: {
            focus:coverage ? 'choose_2' : schema.focus[0], evidence:schema.required,
            caveat:schema.caveat[0], next:coverage ? 'prioritize_coverage' : schema.next[0],
          } } });
        }
      }
      if (request.method() !== 'GET' || url.origin === explanationOrigin) {
        unexpected.push(url.href);
        return route.abort();
      }
      for (const symbol of ['SOL','ZEC','ETH','MON','DOGE','BTC']) {
        if (url.href === venue.replace('SOL',symbol))
          return route.fulfill({ contentType:'text/html', body:'<h1>' + symbol + '-USD</h1>' });
      }
      const spot = url.hostname === 'api.geckoterminal.com';
      if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
        return route.abort();
      const end = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000
        : Number(url.searchParams.get('endTime')) + 1;
      if (spot && ['MON','DOGE'].includes(url.searchParams.get('query')))
        return route.fulfill({json:{data:[],included:[]}});
      if (spot && url.pathname.includes(BTC.pool)) {
        spotLimited = true;
        return route.fulfill({status:429,headers:{'Retry-After':'60'},json:{}});
      }
      const contract = url.searchParams.get('symbol');
      if (contract === 'MON-USD') return route.fulfill({json:monBars(end)});
      if (contract === 'DOGE-USD') return route.fulfill({json:Array.from({length:864}, (_,i) =>
        [end - (864-i)*bar, 0.1, 0.1, 0.1, 0.1, 0])});
      if (contract === 'BTC-USD') return route.fulfill({json:Array.from({length:864}, (_,i) =>
        hourlyBar(end - (864-i)*bar))});
      const rows = Array.from({ length: 48 }, (_, i) => [(end - (48 - i) * bar) / (spot ? 1000 : 1), 100, 101, 99, 101, 10]);
      if (sparse || missingEarly) {
        // The hourly test has enough price bars, but no valid volume
        // baseline can be established for a similar-market replay.
        const spec = missingEarly ? ETH : ZEC;
        const values = missingEarly ? (spot ? rows : rows.slice(-8)) : Array.from({length:864}, (_,i) => {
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
      ['similar','bracket','0.0%','33件中 0勝 33敗 · 当時の価格で試算','-$0.22']);
    assert.ok(await panel.read(root => root.getElementById('order-ai').checkVisibility() &&
      !root.getElementById('order-history').checkVisibility() && !root.getElementById('save').checkVisibility() &&
      root.getElementById('replay-verdict').checkVisibility() && !root.querySelector('#ten-plan,#ratio')));
    const toggle = async id => {
      await panel.read((root,id) => root.querySelector('#' + id + ' > summary').focus(),id);
      await page.keyboard.press('Enter');
    };
    assert.match(await panel.read(root => root.getElementById('replay-verdict').innerText), /赤字|損失|マイナス/);
    assert.deepEqual(comparisons, [], 'a complete local verdict must not send a model request');
    await panel.manage();
    await toggle('order-actual');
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
    const label = beta ? 'AIで他の条件を検証する' : '他の条件を検証する';
    assert.equal(await panel.read(root => root.getElementById('order-ai').textContent), label);
    for (const id of ['order-history-ai','order-ai']) {
      if (id === 'order-ai') await panel.simulator();
      assert.ok(await panel.read((root,id) => root.getElementById(id).checkVisibility(),id));
      await panel.read((root,id) => root.getElementById(id).click(),id);
      assert.equal(await panel.read(root => !!root.getElementById('panel-detail')), false,
        'a synthetic click cannot authorize a comparison');
    }
    await panel.manage();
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
    await panel.simulator();
    await panel.select('side', 'short');
    await pauseUntil(async () => (await panel.observation())?.ready);
    assert.deepEqual(await stats(), ['1件', '100.0%', '+$1.00']);
    await panel.manage();
    assert.equal(await panel.read(root => root.getElementById('order-history-ai').checkVisibility()), false,
      'one personal match cannot enable a personal AI comparison');
    assert.equal(await panel.read(root => root.getElementById('order-ai').textContent), label);
    await panel.simulator();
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
    await panel.manage();
    const changed = await panel.openDetail('#order-history-ai', '#save:enabled');
    const selector = changed.locator('#similar-account');
    await selector.waitFor();
    assert.equal(await selector.inputValue(), '');
    assert.ok(await selector.evaluate(node => document.activeElement === node));
    assert.equal(await changed.locator('#explain-history .ai-question').count(), 0);
    await panel.closeDetail(changed);
    if (beta) assert.equal(comparisons.length, 1, 'a different history must not be submitted');
    // The broad search can test wider stops here. The tightest pair
    // crosses both barriers in every candle, so the nested matched
    // comparison must still withhold its results.
    await panel.simulator();
    const notice = await panel.read(root => {
      const node = root.getElementById('order-ai-notice');
      return node.checkVisibility() ? node.innerText : '';
    });
    if (beta) assert.match(notice,/OpenAI/);
    else assert.equal(notice,'');
    assert.doesNotMatch(notice,technical);
    const losing = await panel.openDetail('#order-ai', '#bracket-report');
    if (beta) {
      const loading = losing.locator('#strategy-validation');
      await loading.waitFor();
      assert.match(await loading.innerText(),/AI/);
      assert.doesNotMatch(await losing.locator('#bracket-report').innerText(),technical);
      firstSelection.resolve();
    }
    await checkSamePlan(losing.locator('#bracket-report'),beta,'loss');
    await losing.locator('#strategy-summary > summary').click();
    await losing.locator('#strategy-summary').filter({hasText:'利益が出た条件はありません'}).waitFor();
    if (beta) {
      await losing.locator('#strategy-validation .ai-result').waitFor();
      checkSelection(comparisons[1], false);
    }
    await losing.locator('#bracket-only > summary').press('Enter');
    await losing.locator('#bracket-summary').filter({hasText:'比較できる取引が足りません'}).waitFor();
    await panel.closeDetail(losing);
    assert.equal(comparisons.length,beta ? 2 : 0,'opening the local-only exit comparison must stay offline');
    sparse = true;
    await page.goto(venue.replace('SOL','ZEC'));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const zec = await panelDriver(page);
    await zec.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await zec.observation())?.ready);
    // A fallback is automatic only when enough completed hourly cases exist.
    await pauseUntil(() => zec.read(root => root.getElementById('replay-rule').textContent.includes('毎時00分') &&
      root.getElementById('replay-count').textContent.includes('/72件を検証') &&
      root.getElementById('replay-stats').checkVisibility() && root.getElementById('order-ai').checkVisibility()));
    assert.ok(await zec.read(root => !root.querySelector('#hourly-test') &&
      root.getElementById('replay-rule').textContent.includes('似た相場') &&
      root.getElementById('replay-verdict').checkVisibility() &&
      root.getElementById('manual-size').value === '2'), 'explain the broader sample while retaining the plan');
    const before = await zec.observation();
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
    assert.equal(comparisons.length,beta ? 2 : 0);
    const exits = await zec.openDetail('#order-ai','#bracket-report');
    const report = exits.locator('#bracket-report');
    await report.waitFor();
    assert.equal(new URL(exits.url()).hash, '#brackets');
    await report.locator('#strategy-summary').waitFor();
    assert.equal(await report.locator('#strategy-summary').evaluate(e => e.open),false);
    const pick = await checkStrategies(report, beta);
    if (beta) checkSelection(comparisons[2], true);
    await report.locator('#strategy-summary > summary').click();
    const changes = report.locator('#strategy-summary .differences');
    await changes.locator('summary').click();
    const pairedRows = await changes.locator('tbody tr').allInnerTexts();
    assert.equal(pairedRows.length,3);
    assert.match(pairedRows[0],/ロング → ショート.*件.*-\$.*\+\$/s);
    assert.match(pairedRows[1],/毎時00分 → 毎時30分.*件/s);
    assert.match(pairedRows[2],/15分 → 60分.*件/s);
    await changes.locator('summary').click();
    await checkStrategyGrid(report);
    await checkBrackets(report);
    assert.equal(comparisons.length,beta ? 3 : 0,'one click must send only one training shortlist');
    for (const width of [375,1440]) {
      await page.setViewportSize({width,height:820});
      await pauseUntil(() => exits.evaluate(() => document.documentElement.scrollWidth <= innerWidth),
        2500,'no horizontal overflow at ' + width);
    }
    const consumed = new URL(exits.url());
    await zec.closeDetail(exits);
    assert.deepEqual(await zec.observation(),before,'reviewing strategies must not change order inputs');
    consumed.pathname = '/dashboard.html';
    const reused = await context.newPage();
    await reused.goto(consumed.href);
    await reused.locator('#status').filter({hasText:'有効期限'}).waitFor();
    assert.equal(await reused.locator('#bracket-grid:visible, #strategy-summary:visible').count(),0);
    await reused.close();
    await page.bringToFront();
    await pauseUntil(async () => (await zec.observation())?.ready);
    if (beta) {
      assert.equal(comparisons.length,3,'reopening the strategy search must not generate again');
      // The historical-details button uses the same search. An outage
      // cannot hide the local results or initiate another paid request.
      failOnce = true;
      await zec.manage();
      await zec.click('#order-analysis');
      const fallback = await zec.openDetail('#order-explain','#bracket-report');
      const retry = fallback.getByRole('button',{name:'AI分析を再試行'});
      await retry.waitFor();
      await checkStrategies(fallback.locator('#bracket-report'),false);
      assert.equal(comparisons.length,4,'only one failed request before manual retry');
      await retry.click();
      const retried = await checkStrategies(fallback.locator('#bracket-report'),true);
      assert.deepEqual(comparisons.slice(3),[comparisons[2],comparisons[2]]);
      assert.equal(retried,pick,'the retry must use the same candidates');
      await zec.closeDetail(fallback);
      await zec.click('← 保有・計画に戻る');
      await pauseUntil(async () => (await zec.observation())?.ready);
    }
    // Enough matching spot signals, but no executed perp bars in the early
    // period. The model cannot be asked to choose from later results alone.
    missingEarly = true;
    await page.goto(venue.replace('SOL','ETH'));
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const eth = await panelDriver(page);
    await eth.read(root => root.getElementById('manual-size').focus());
    await page.keyboard.type('2');
    await pauseUntil(async () => (await eth.observation())?.ready);
    assert.equal(await eth.read(root => root.getElementById('replay-verdict').dataset.outcome), 'insufficient',
      'a thin replay should not suggest that the plan has a reliable result');
    const insufficient = await eth.openDetail('#order-ai','#bracket-report');
    const thin = await checkResult(insufficient.locator('#bracket-report'),false,'insufficient');
    assert.equal(await thin.locator('table.strategy-pick').count(),0);
    assert.match(await thin.innerText(),/不足|少な|足りません/);
    await insufficient.locator('#strategy-summary > summary').click();
    await insufficient.locator('#strategy-summary').filter({hasText:'比較できる取引が足りません'}).waitFor();
    assert.equal(await insufficient.locator('#strategy-validation .ai-result').count(),0);
    await eth.closeDetail(insufficient);
    assert.equal(comparisons.length, beta ? 5 : 0);
    sparse = missingEarly = false;
    await checkSparseMarkets(page, beta, manifest.id);
    assert.ok(spotLimited, 'BTC spot request received HTTP 429');
    assert.deepEqual(unexpected, []);
    assert.equal(comparisons.length, beta ? 7 : 0, 'only the two MON plans requested strategy comparisons');
    if (beta) assert.equal(comparisons.at(-1).task, 'strategy_select');
    console.log('PASS matched win rate and net P&L, own-plan gains and losses, insufficient data, folded methods');
    console.log('PASS BULK MON 35/288 quarter-hour replay and strategy report, DOGE without fills, BTC spot HTTP 429');
    console.log(beta ? 'PASS packaged beta, one-click history and strategy search, training-only AI shortlist, offline TP/SL comparison, single-use receipts and manual retry'
      : 'PASS local long/short, delayed entries, hold times, 25 exit pairs, profit and insufficient-evidence verdicts, private match details, history preview, side change and account replacement');
  } finally { firstSelection.resolve(); await context.close(); }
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
