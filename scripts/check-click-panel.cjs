// Installed extension, disposable profile. No exchange or wallet requests.
const assert = require('node:assert/strict');
const path = require('node:path');
const { launchInstalled, workerInfo, pauseUntil, panelDriver } = require('./extension-browser.cjs');
const { bulkHistory } = require('./check-click-rows.cjs');
const origin = 'https://app.bulk.trade';
const start = Date.UTC(2026, 11, 2), bar = 300_000;
const leg = { type: 'fill', account: 'fixture-wallet', venue: 'bulk', symbol: 'SOL-USD', quantity: '2', fee: '0.10' };
const ledger = { version:1, startsFlat:true, events:[
  { ...leg, id:'open-1', orderId:'order-A', time:start, side:'buy', price:'100' },
  { ...leg, id:'close-1', orderId:'order-B', time:start + 3 * bar, side:'sell', price:'105' },
] };
const fixture = `<!doctype html><html lang="en"><meta charset="utf-8">
<style>body{margin:20px 10px 20px 410px;font:14px system-ui;color:#e4efe9;background:#131c1e}
button,input,td,th{padding:6px}table{margin:20px 0}input{width:105px}</style>
<h1 id="sol">SOL-USD</h1>
<button id="btc">BTC-USD</button><a href="/trade/ETH-USD" id="eth">ETH-USD</a>
<label>Order size in SOL <input type="number" id="qty" value="2"></label>
<label>Search <input type="search" id="search"></label>
<div role="tablist"><button role="tab" id="positions">Positions (1)</button><button role="tab" id="history">Trade History</button></div>
<table aria-label="Positions"><thead><tr><th>Market</th><th>Side</th><th>Size</th><th>Entry</th><th>Mark</th><th>Liq. price</th><th>Unrealized PnL</th><th>Action</th></tr></thead>
<tbody><tr><td>SOL-USD</td><td>Short</td><td id="open">2 SOL</td><td>110</td><td id="mark">105</td><td>$150</td><td>+$10.00</td><td><button id="close">Close</button></td></tr></tbody></table>
<table aria-label="Trade History"><thead><tr><th>Market</th><th>Side</th><th>Quantity</th><th>Entry price</th><th>Exit price</th><th>Realized PnL</th><th>Order ID</th></tr></thead>
<tbody><tr><td>SOL-USD</td><td>Long</td><td>2 SOL</td><td>100</td><td id="closed">105</td><td>$9.80</td><td>order-B</td></tr>
<tr><td>ETH-USD</td><td>Long</td><td>1 ETH</td><td>3000</td><td id="other">3010</td><td>+$9</td><td>order-Z</td></tr></tbody></table>
<script>
window.seen = [];
document.addEventListener('click', e => { if (e.target.id) seen.push([e.target.id,e.defaultPrevented]); });
document.querySelector('#sol').textContent=location.pathname.split('/').pop();
document.querySelector('#btc').onclick=()=>{
  document.querySelector('#sol').textContent='BTC-USD';
  history.pushState({}, '', '/trade/BTC-USD');
};
</script></html>`;

// The open short and the settled long have the same ticker and size. Only the
// former can seed the close estimate. The linked order is a separate draft.
async function checkScreenPosition(page, panel, dashboard, lang) {
  const plans = () => dashboard.evaluate(async () => (await import('./storage.js')).allPlans());
  const closeClicks = () => page.evaluate(() => window.seen.filter(([id]) => id === 'close').length);
  await panel.simulator();
  const saved = await plans(), draft = await panel.observation(), clicks = await closeClicks();
  const positions = page.locator('#positions');
  const size = page.locator('#open');
  const screenClose = (held, expected) => pauseUntil(() => panel.read((root, held, expected) => {
    const result = root.querySelector('#change-full [data-change-value=realized]');
    return root.querySelector('#manage-tab[aria-pressed=true]') &&
      root.querySelector('#position-change[open]')?.checkVisibility() &&
      result?.checkVisibility() && result.ariaLabel === expected &&
      Object.entries({heldSide:'short', held, basis:'110'}).every(([name, value]) => {
        const field = root.getElementById('change-' + name);
        return field.disabled && !field.checkVisibility() && field.value === value;
      });
  }, held, expected), 5000, 'visible short of ' + held + ' SOL with ' + expected + ' after costs');

  await panel.manage();
  await screenClose('2', '$9.88');
  await positions.click();
  await screenClose('2', '$9.88');
  await size.evaluate(cell => { cell.textContent = '1 SOL'; });
  await screenClose('1', '$4.94');
  await page.locator('#mark').evaluate(cell => { cell.textContent = '107'; });
  await screenClose('1', '$2.94');
  await panel.click(lang === 'en' ? '107 · Edit' : '107　変更');
  await page.keyboard.insertText('100');
  await screenClose('1', '$9.94');
  // A new size confirms the screen refresh ran while the typed exit stayed fixed.
  await page.locator('#mark').evaluate(cell => { cell.textContent = '105'; });
  await size.evaluate(cell => { cell.textContent = '2 SOL'; });
  await screenClose('2', '$19.89');
  await panel.click(lang === 'en' ? 'Use mark price' : 'マーク価格に戻す');
  await screenClose('2', '$9.88');
  await size.evaluate(cell => { cell.closest('tr').hidden = true; });
  await pauseUntil(() => panel.read(root => !root.querySelector('#change-full [data-change-value=realized]') &&
    !root.getElementById('change-held').value), 5000, 'hidden position clears the previous estimate');
  await size.evaluate(cell => { cell.closest('tr').hidden = false; });
  await screenClose('2', '$9.88');

  await panel.click('#change-manual');
  assert.ok(await panel.read(root => ['heldSide','held','basis'].every(name => {
    const field = root.getElementById('change-' + name);
    return !field.disabled && field.checkVisibility();
  })), 'manual mode enables the three position inputs');
  await panel.select('change-heldSide', 'long');
  for (const [name, value] of [['held','3'],['basis','99']]) {
    await panel.read((root, name) => root.getElementById('change-' + name).select(), name);
    await page.keyboard.insertText(value);
  }
  const manualClose = () => panel.read(root =>
    root.querySelector('#change-full [data-change-value=realized]')?.ariaLabel);
  assert.equal(await manualClose(), '$17.83');
  await panel.click('#change-screen');
  await screenClose('2', '$9.88');
  await panel.click('#change-manual');
  assert.equal(await manualClose(), '$17.83', 'returning to manual restores the typed position');
  await panel.click('#change-screen');
  await screenClose('2', '$9.88');

  await panel.simulator();
  assert.deepEqual(await panel.observation(), draft, 'the linked order estimate is unchanged');
  assert.equal(await page.locator('#qty').inputValue(), '2');
  assert.equal(await closeClicks(), clicks, 'no click on the native close button');
  assert.deepEqual(await plans(), saved, 'reading a position never saves a plan');
  await positions.click();
  await screenClose('2', '$9.88');
}

async function check(locale) {
  const { spotSeries } = await import('../extension/spot-series.js');
  const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND']);
  const lang = locale.startsWith('en') ? 'en' : 'ja';
  const headings = lang === 'en' ? ['AI review', 'CoinGecko', 'Related news'] : ['AIの講評', 'CoinGecko', '関連記事'];
  const errors = [], requests = [];
  let distinctMinutes = false;
  try {
    browser.setDefaultTimeout(7000);
    browser.on('weberror', e => errors.push(e.error().message));
    await browser.route(/^https?:/, route => {
      const url = new URL(route.request().url());
      if (url.origin === origin) return route.fulfill({ contentType:'text/html', body:fixture });
      requests.push(url.href);
      if (url.hostname === 'mainnet-api1.bulk.trade' && url.pathname === '/api/v1/ticker/SOL-USD')
        return route.fulfill({ json:{symbol:'SOL-USD',lastPrice:'105',timestamp:Date.now() * 1_000_000} });
      const spot = url.hostname === 'api.geckoterminal.com';
      if (!spot && (url.hostname !== 'mainnet-api1.bulk.trade' || url.pathname !== '/api/v1/klines'))
        return route.abort();
      if (!spot && url.searchParams.get('interval') === '1m') {
        const minutes = [Date.UTC(2026,11,3,1,15), Date.UTC(2026,11,3,10,15)];
        return route.fulfill({ json: minutes.map((t,i) => {
          const p = i && distinctMinutes ? 110 : 100;
          return {t,T:t+60000,o:p,h:p+1,l:p-1,c:p,v:3,n:8};
        }) });
      }
      const before = spot ? (Number(url.searchParams.get('before_timestamp')) + 1) * 1000 :
        Number(url.searchParams.get('endTime')) + 1;
      if (Number(url.searchParams.get('startTime')) === start)
        return route.fulfill({ json:[3,6,12].map(i => [start + bar*i,100+i,120,99,105,4]) });
      const spec = spot && Object.values(spotSeries).find(market => url.pathname.includes(market.pool));
      if (spot && !spec) return route.abort();
      const symbol = spot ? spec.symbol : url.searchParams.get('symbol')?.split('-')[0];
      const base = ({ SOL:100, BTC:90000, ETH:3000 }[symbol] ?? 100) + (spot ? 20 : 0);
      const rows = Array.from({length:36},(_,i)=>{
        const price = base + i * 0.25;
        return [(before - bar * (36-i))/(spot?1000:1),price,price+1,price-1,price,6];
      });
      return route.fulfill({ json:spot ? {meta:{
        base:{address:spec.token,coingecko_coin_id:spec.coin},
        quote:{address:spec.counter,coingecko_coin_id:spec.counterCoin},
      },data:{attributes:{ohlcv_list:rows}}} : rows });
    });
    const { manifest } = await workerInfo(browser, locale);
    const dashboard = await browser.newPage();
    await dashboard.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await dashboard.locator('#save:enabled').waitFor();
    const write = file => dashboard.evaluate(async data => {
      const { writeReviewHistory } = await import('./click-history.js');
      await writeReviewHistory(data);
    }, file);
    await write(ledger);
    const page = await browser.newPage();
    const timezoneId = lang === 'ja' ? 'Asia/Tokyo' : 'UTC';
    const session = await browser.newCDPSession(page);
    await session.send('Emulation.setTimezoneOverride', {timezoneId});
    await page.goto(origin + '/trade/SOL-USD');
    const card = page.locator('aside[aria-label="Perp Atlas"]');
    await card.waitFor();
    const panel = await panelDriver(page);
    const display = () => panel.read(root => {
      const area = root.getElementById('insight');
      const groups = [...area.querySelectorAll('.fund-brief > section')];
      return {
        active: root.querySelector('#context-nav [aria-pressed=true]')?.textContent,
        headline: area.querySelector('h2')?.textContent,
        labels: area.innerText,
        headings: groups.map(group => group.querySelector('h3')?.innerText),
        spot: groups[1]?.innerText || '',
        news: groups[2]?.innerText || '',
        extras: !!area.querySelector('#market-view, #market-quote, #market-venue, #imported-metrics, #review-summary'),
        amounts: [...area.querySelectorAll('b[aria-label]')].map(n=>n.getAttribute('aria-label')),
        scenario: [...area.querySelectorAll('#scenario-output b')].map(n=>n.getAttribute('aria-label')),
        overflow: area.scrollWidth - area.clientWidth,
        rows: area.querySelectorAll('tbody tr').length,
      };
    });
    const until = async (predicate, label) => {
      try {
        return await pauseUntil(async () => { const state = await display(); return state && predicate(state) && state; }, 5000, label);
      } catch (error) { console.error(await display(), errors); throw error; }
    };
    const screen = async label => {
      assert.ok((await display()).overflow <= 1);
      if (lang === 'en' && process.env.PANEL_SCREENSHOTS)
        await card.screenshot({ path: path.join(process.env.PANEL_SCREENSHOTS, label + '.png') });
    };
    const marketFor = async (symbol, price) => {
      const state = await until(s => s.headline === symbol && s.spot.includes(price) &&
        /not connected|未接続/i.test(s.news), symbol + ' market');
      assert.deepEqual(state.headings, headings);
      assert.equal(state.extras, false);
      assert.doesNotMatch(state.labels, /9\.80|100\.0%|Win rate|勝率|fixture-wallet|order-B/);
      assert.deepEqual(state.amounts, [], 'No private trade metrics in Market');
      return state;
    };
    const simulator = lang === 'en' ? 'Simulator' : '試算';
    assert.equal((await display()).active, simulator);
    await panel.setUnit('SOL');
    await panel.select('side','long');
    await panel.click('#pick-size');
    await page.locator('#qty').click();
    await pauseUntil(async () => (await panel.observation())?.ready);
    await screen('order');
    const tabs = browser.pages().length;
    await panel.click('#panel-review');
    const review = await until(s => s.amounts.includes('+$9.80'), 'review in the same panel');
    assert.ok(review.amounts.includes('100.0%'));
    assert.doesNotMatch(review.labels, /fixture-wallet|order-A|order-B|9\.80/);
    assert.equal(browser.pages().length, tabs);
    await panel.click('#recent-close-0');
    await until(s => s.amounts.includes('2026-12-02 00:15:00 UTC') && s.amounts.includes('+$9.80') &&
      /not connected|未接続/i.test(s.news), 'Review opens an imported close and its dated analysis');
    await page.locator('#sol').click();
    const market = await marketFor('SOL', '$128.75');
    await screen('market');
    await page.locator('#close').click();
    await page.locator('#search').click();
    await page.locator('#other').evaluate(el => el.click());
    assert.deepEqual(await display(), market, 'actions, unrelated inputs and script clicks must not switch views');
    const settings = await panel.openDetail(lang === 'en' ? 'Connect news and AI' : '記事・AIの接続設定',
      '#fundamentals-settings[open]');
    assert.equal(new URL(settings.url()).searchParams.get('view'), 'connections');
    await settings.locator('.panel-settings[open] #ai-settings[open]').waitFor();
    await panel.closeDetail(settings);
    await marketFor('SOL', '$128.75');
    await checkScreenPosition(page, panel, dashboard, lang);
    if (process.env.PANEL_SCREENSHOTS)
      await card.screenshot({ path: path.join(process.env.PANEL_SCREENSHOTS, 'plans-position-' + lang + '.png') });
    await page.locator('#open').click();
    const pos = await until(s => s.scenario[0] === '+$10.00', 'short position');
    assert.ok(pos.amounts.includes('42.86%'));
    await panel.click('+1%');
    assert.deepEqual((await display()).scenario, ['+$7.90','-$2.10']);
    await screen('position');
    await panel.read(root => {
      const field = root.querySelector('#insight input');
      field.value = '155';
      field.dispatchEvent(new Event('input'));
    });
    assert.match((await display()).labels, /liquidation level|清算価格/);
    await page.locator('#history').click();
    await until(s => s.labels.match(/across markets|銘柄をまたいで/) &&
      s.amounts.some(line => line.includes('1 ETH')), 'history tab includes other markets');
    await page.locator('#closed').click();
    const trade = await until(s => s.labels.match(/Matched to imported|取込履歴と一致/) &&
      /not connected|未接続/i.test(s.news), 'matching imported round trip');
    assert.deepEqual(trade.headings, headings);
    assert.match(trade.spot, /126[.]5/, 'dated public spot remains available without a news code');
    assert.ok(trade.amounts.includes('2026-12-02 00:15:00 UTC'));
    assert.ok(trade.amounts.includes('+$9.80'));
    assert.equal(requests.some(url => url.includes('startTime=' + start)), false);
    await panel.click('#compare-exits');
    const comparison = await until(s => s.rows === 3, 'exit scenarios');
    for (const change of ['-$4.00','+$2.00','+$14.00']) assert.ok(comparison.amounts.includes(change), change);
    await screen('history');
    await page.locator('#other').click();
    const unmatched = await until(s => s.headline.includes('ETH') && !s.rows && s.labels.match(/No unique|一意に/), 'other market');
    assert.match(unmatched.labels, /Fill time unavailable|約定日時を確認できません/);
    assert.deepEqual(unmatched.headings, []);
    assert.ok(!unmatched.amounts.includes('+$9.80'));
    await page.locator('#qty').click();
    await page.locator('#qty').fill('3');
    await until(s => s.active === simulator, 'return to simulator');
    await pauseUntil(async () => (await panel.observation())?.notional === 315);
    await page.locator('#closed').click();
    await until(s => s.labels.match(/Matched to imported|取込履歴と一致/), 'match before deletion');
    await write({version:1,startsFlat:true,events:[]});
    await panel.click('#compare-exits');
    await until(s => !s.rows && s.labels.match(/No verified|照合できる取引/), 'deletion before request');
    // No connected wallet or imported history can resolve this unzoned
    // virtual fill. An ambiguous clock must never silently pick a market.
    await page.evaluate(html => {
      document.querySelector('table[aria-label="Trade History"]').remove();
      document.body.insertAdjacentHTML('beforeend', html);
    }, bulkHistory());
    await page.locator('#bulk-close > div:nth-child(4)').click();
    if (timezoneId === 'Asia/Tokyo') {
      await pauseUntil(() => panel.read(root => root.querySelector('#bulk-time-utc')?.checkVisibility()),
        5000, 'BULK time zone choice');
      assert.deepEqual((await display()).headings, [], 'wait for the user before reviewing an ambiguous timestamp');
      await panel.click('#bulk-time-utc');
    }
    const fill = await until(s => /Trade time|取引日時/.test(s.labels) &&
      s.amounts.includes('2026-12-03 10:15:42 UTC') && /not connected|未接続/i.test(s.news),
      'BULK virtual fill in ' + timezoneId);
    assert.deepEqual(fill.headings, headings);
    assert.match(fill.spot, /126[.]5/, 'show spot data for this fill without a news code');
    assert.ok(fill.amounts.includes('-$2.00'));
    assert.equal(await panel.read(root => !!root.querySelector('#bulk-time-utc')), false);
    await screen('bulk-fill');
    if (timezoneId === 'Asia/Tokyo') {
      await page.locator('#bulk-close span:last-child').click();
      await panel.click('#bulk-time-local-1');
      const local = await until(s => s.amounts.includes('2026-12-03 01:15:42 UTC') &&
        /not connected|未接続/i.test(s.news), 'BULK local time converted to UTC');
      assert.ok(!local.amounts.includes('2026-12-03 10:15:42 UTC'));
      assert.deepEqual(local.headings, headings);
      // Use a different symbol so the public request is not a cached result.
      distinctMinutes = true;
      await page.evaluate(() => {
        document.querySelector('#bulk-close > div:nth-child(4)').textContent = '$99.00';
        document.querySelector('#bulk-close > div:nth-child(2)').textContent = 'ETH-USD';
        document.querySelector('#bulk-close > div:nth-child(5)').innerHTML = '1.23<br>ETH';
      });
      await page.locator('#bulk-close > div:nth-child(4)').click();
      const estimated = await until(s => s.labels.includes('BULKの1分足から時刻を推定') &&
        s.amounts.includes('2026-12-03 01:15:42 UTC') && s.headings.length === 3, 'one-click time estimate');
      assert.ok(!estimated.labels.includes('取込履歴と一致'));
      assert.ok(estimated.overflow <= 1);
      await panel.click('#bulk-time-change');
      await pauseUntil(() => panel.read(root => root.querySelector('#bulk-time-utc')?.checkVisibility()),
        5000, 'correcting the estimated time');
      assert.deepEqual((await display()).headings, []);
    }
    await page.locator('#btc').click();
    await marketFor('BTC', '$90,028.75');
    assert.deepEqual(await card.count(), 1);
    assert.equal(await page.locator('#qty').inputValue(), '3');
    const seen = await page.evaluate(() => window.seen);
    for (const id of ['positions','closed','history','open','close','btc'])
      assert.ok(seen.some(([target,prevented]) => target === id && !prevented), id);
    await page.locator('#eth').click();
    await page.waitForURL(origin + '/trade/ETH-USD');
    await card.waitFor();
    await marketFor('ETH', '$3,028.75');
    assert.equal(requests.some(url => /order-B|fixture-wallet|close-1|order-A/.test(url)),false);
    assert.deepEqual(errors, []);
    console.log('PASS '+lang+' market, trade match, BULK virtual fill in '+timezoneId+', exits, automatic and manual positions, order restore and SPA navigation');
  } finally { await browser.close(); }
}
(async () => { for (const locale of ['en-US','ja-JP']) await check(locale); })()
  .catch(error => { console.error(error); process.exitCode=1; });
