// Exercise the installed extension, including its actual port handshake and
// background validation. Only the disposable copy uses the fake public service.
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { extension, launchInstalled, panelDriver, pauseUntil, workerInfo } = require('./extension-browser.cjs');
const { replaceJournal } = require('./history-fixture.cjs');

const output = {
  ja: { summary:'今回の履歴ではロングの決済が続きました。', strengths:'方向が一貫していました。',
    weaknesses:'件数が少なく、好調かどうかは判断できません。', next:'次回は決済前後の値動きを比較すると、タイミングを検証できます。' },
  en: { summary:'Long and short closes occurred equally often.', strengths:'Long positions had more positive outcomes.',
    weaknesses:'More losses appeared on the short side.', next:'Compare the conditions before long and short closes next time.' },
};

async function mockEndpoint(worker) {
  await worker.evaluate(output => {
    self.requests = [];
    self.fetch = async (url, init) => {
      const route = new URL(url).pathname;
      if (route === '/v2/public/fundamentals/search') {
        if (self.noMarket) return Response.json({ code:'source_unavailable' }, { status:503 });
        const {asset, bucketEnd} = JSON.parse(init.body);
        const hour = 3_600_000, now = Date.now();
        return Response.json({
          version:1, reviewVersion:1, tradeReview:true, asset, fetchedAt:now, expiresAt:now + 300_000,
          window:{from:bucketEnd - 169*hour, to:bucketEnd + 168*hour}, snapshotId:'A'.repeat(43),
          searchMode:'on_demand', coveredIntervals:[], gaps:[], versions:[], exclusions:[], cursor:null,
          coinGecko:Array.from({length:29}, (_,i) => ({
            at:bucketEnd - (28-i)*hour, priceUsd:100 + i, volume24hUsd:null, marketCapUsd:null,
          })),
        });
      }
      if (route !== '/v2/public/fundamentals/trends') throw Error('Unexpected request');
      const body = JSON.parse(init.body);
      requests.push(body);
      if (self.failNext) {
        self.failNext = false;
        return Response.json({ code:'source_timeout' }, { status:504 });
      }
      if (self.holdNext) {
        self.holdNext = false;
        await new Promise(resolve => { self.release = resolve; });
      }
      return Response.json({ analysis:output[body.locale], remaining:{standard:5} });
    };
  }, output);
}

async function checkPanel(context, worker) {
  const page = await context.newPage();
  const url = 'https://app.bulk.trade/trade/SOL-USD';
  const row = time => '<tr><td>' + time + '</td><td>SOL</td><td>Close Long</td>' +
    '<td>2 SOL</td><td>$140</td><td>−$2</td><td>Filled</td></tr>';
  await page.route(url, route => route.fulfill({contentType:'text/html',
    body:'<!doctype html><meta charset="utf-8"><h1>SOL-USD</h1>' +
      '<table aria-label="Trade History"><thead><tr><th>Time</th><th>Symbol</th><th>Side</th>' +
      '<th>Filled Size</th><th>Price</th><th>Realized PnL</th><th>Status</th></tr></thead><tbody>' +
      row(Date.UTC(2025,5,4)) + row(Date.UTC(2025,5,5)) + '</tbody></table>'}));
  await page.goto(url);
  await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
  const panel = await panelDriver(page);
  await panel.click('#panel-review');
  const label = await pauseUntil(() => panel.read(root =>
    root.querySelector('#auto-history .trend-run')?.textContent), 6000, 'two visible trades');
  assert.match(label, /2件/);
  assert.deepEqual(await worker.evaluate(() => requests), []);
  await panel.click(label);
  await pauseUntil(() => panel.read((root, text) =>
    root.querySelector('#auto-history .trend-result')?.innerText.includes(text), output.ja.summary), 6000, 'panel review');
  assert.ok(await panel.read(root => {
    const el = root.querySelector('#auto-history .trade-trends');
    return el.scrollWidth <= el.clientWidth + 1 && root.querySelectorAll('#auto-history button.activity').length === 2;
  }));
  const [request] = await worker.evaluate(() => requests);
  assert.equal(request.locale, 'ja');
  assert.equal(request.stats.source, 'screen');
  assert.equal(request.stats.total.count, 2);
  assert.equal(request.stats.basis, 'none', 'screen P&L is unverified');
  assert.equal(request.marketContext.covered, 2);
  assert.equal(request.marketContext.exits.withMove, 2);
  await page.close();
}

async function checkDashboard(context, worker, id) {
  await worker.evaluate(async () => {
    requests.length = 0;
    self.noMarket = true;
    self.failNext = true;
    await chrome.storage.local.set({'perp-atlas/language':'en'});
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    const rows = Array.from({length:52}, (_, i) => ({
      kind:'close', time:Date.UTC(2025,5,1,0,i), side:i%2 ? 'long' : 'short',
      pnl:i%2 ? 4 : -3, price:151, quantity:0.5, fee:0.02,
    }));
    rows.push({kind:'funding', time:Date.UTC(2025,5,1,1), fee:1});
    window.historyReply = {status:'ready', suffix:'abcde', checkedAt:Date.UTC(2025,5,2), rows};
    chrome.tabs.getCurrent = async () => ({windowId:1, openerTabId:3});
    chrome.tabs.query = async () => [{id:3, url:'https://app.bulk.trade/trade/SOL-USD'}];
    chrome.tabs.sendMessage = async () => historyReply;
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    window.starts = [];
    chrome.runtime.connect = options => {
      const port = connect(options);
      const send = port.postMessage.bind(port);
      port.postMessage = message => {
        if (message.op === 'trends') starts.push(message);
        send(message);
      };
      return port;
    };
  });
  await page.goto('chrome-extension://' + id + '/dashboard.html?venue=bulk&symbol=SOL#journal');
  const preview = page.locator('#auto-review');
  const widget = preview.locator('.trade-trends');
  const run = widget.locator('.trend-run');
  const result = widget.locator('.trend-result');
  await run.waitFor();
  assert.match(await run.innerText(), /50/);
  await run.evaluate(button => button.click());
  assert.deepEqual(await page.evaluate(() => starts), [], 'rendering and synthetic clicks do not request analysis');
  await run.press('Enter');
  await widget.locator('.trend-status').filter({hasText:/timed out/i}).waitFor();
  assert.equal(await run.isEnabled(), true);
  const [first] = await page.evaluate(() => starts);
  assert.equal(first.points.length, 50);
  assert.equal(first.points[0].time, Date.UTC(2025,5,1,0,51));
  assert.equal(first.points.at(-1).time, Date.UTC(2025,5,1,0,2));
  assert.equal(first.stats.total.count, 50);
  await worker.evaluate(() => { self.holdNext = true; });
  await run.click();
  await pauseUntil(() => worker.evaluate(() => !!self.release));
  assert.equal(await run.isDisabled(), true);
  // Resolve the AI request while a slow visibility recheck temporarily
  // hides the table. An identical source must restore this exact review.
  await page.evaluate(() => {
    const send = chrome.tabs.sendMessage;
    chrome.tabs.sendMessage = () => new Promise(resolve => {
      chrome.tabs.sendMessage = send;
      window.releaseRead = () => resolve(historyReply);
    });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await page.locator('#auto-review.review-checking').waitFor({state:'attached'});
  await worker.evaluate(() => self.release());
  await preview.locator('.trade-trends:not([aria-busy=true])').waitFor({state:'attached'});
  await page.evaluate(() => releaseRead());
  await result.getByText(output.en.summary, {exact:true}).waitFor();
  for (const text of Object.values(output.en)) assert.ok((await result.innerText()).includes(text));
  for (const width of [375,768,1280]) {
    await page.setViewportSize({width, height:780});
    assert.ok(await widget.evaluate(el => el.scrollWidth <= el.clientWidth + 1 && document.documentElement.scrollWidth <= innerWidth));
  }
  const toggle = widget.locator('.trend-toggle');
  await toggle.click();
  await result.waitFor({state:'hidden'});
  await toggle.click();
  await result.waitFor();
  await page.evaluate(() => {
    historyReply.checkedAt += 60000;
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText(/00:01:00 UTC/).waitFor();
  assert.ok((await result.innerText()).includes(output.en.next));
  const requests = await worker.evaluate(() => self.requests);
  assert.equal(requests.length, 2, 'only a trusted request and one retry');
  assert.deepEqual(requests[1], {version:1, locale:'en', stats:first.stats}, 'lookup points remain inside the extension');
  await page.evaluate(() => {
    historyReply.suffix = 'other';
    historyReply.rows = historyReply.rows.slice(0, 1);
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await preview.getByText(/…other/).waitFor();
  assert.ok(!(await preview.innerText()).includes(output.en.summary), 'account changes clear the previous result');
  assert.equal(await run.count(), 0, 'one trade has no group review');
  await checkImported(page, worker);
  await page.close();
}

async function checkImported(page, worker) {
  const events = Array.from({length:54}, (_, i) => (i%2 ? ['buy','sell'] : ['sell','buy']).map((side,j) => ({
    type:'fill', venue:'bulk', account:'fixture-wallet', id:'private-' + i + '-' + j, symbol:'SOL-USD',
    time:Date.UTC(2025,5,1,i, j*20), side, quantity:'1', price:String(100 + j), fee:'0.01',
  }))).flat();
  await replaceJournal(page, {version:1, startsFlat:true, events});
  await page.reload();
  const history = page.locator('#review-body .trade-history');
  const run = history.locator('.trend-run');
  await history.getByRole('button',{name:'Next',exact:true}).click();
  assert.ok((await history.locator('tbody tr').count()) < 50);
  assert.match(await run.innerText(), /50/, 'includes trades outside the visible page');
  await run.click();
  await history.getByText(output.en.summary, {exact:true}).waitFor();
  const {stats} = await worker.evaluate(() => requests.at(-1));
  assert.equal(stats.source, 'import');
  assert.equal(stats.basis, 'net');
  assert.deepEqual(stats.total, {count:50, wins:25, losses:25, flat:0});
  await page.locator('#review-body').getByLabel(/^Direction/).selectOption('long');
  assert.match(await run.innerText(), /27/);
  assert.ok(!(await history.innerText()).includes(output.en.summary), 'filters invalidate the earlier sample');
  assert.equal(await worker.evaluate(() => requests.length), 3, 'changing filters does not trigger a new analysis');
}

(async () => {
  const copy = await fs.mkdtemp(path.join(os.tmpdir(),'atlas-trends-'));
  let context;
  try {
    await fs.cp(extension, copy, {recursive:true});
    await fs.writeFile(path.join(copy,'fundamentals-endpoint.js'), 'export const publicFundamentals = true;\n');
    await fs.writeFile(path.join(copy,'explanation-endpoint.js'), "export const explanationOrigin = 'https://fixture.invalid';\n");
    const manifestPath = path.join(copy,'manifest.json');
    const manifest = JSON.parse(await fs.readFile(manifestPath, 'utf8'));
    manifest.host_permissions.push('https://fixture.invalid/*');
    await fs.writeFile(manifestPath, JSON.stringify(manifest));
    context = await launchInstalled('ja-JP', [], {offline:true, extensionPath:copy});
    context.setDefaultTimeout(6000);
    const errors = [];
    context.on('weberror', error => errors.push(error.error().message));
    const {worker, manifest:{id}} = await workerInfo(context, 'ja-JP');
    await mockEndpoint(worker);
    await checkPanel(context, worker);
    await checkDashboard(context, worker, id);
    assert.deepEqual(errors, []);
    console.log('PASS manual trend review in panel and dashboard, 2–50 trades, retry, privacy, scope and responsive layout');
  } finally {
    await context?.close();
    await fs.rm(copy, {recursive:true, force:true});
  }
})().catch(error => { console.error(error); process.exitCode = 1; });
