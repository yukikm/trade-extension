// Install the extension and check a native chart click against the venue's public bars.
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const bulkChartWindow = require('./bulk-chart-window.cjs');

const venues = {
  bulk: 'https://app.bulk.trade/trade/SOL-USD',
  pacifica: 'https://app.pacifica.fi/trade/SOL',
  phoenix: 'https://www.phoenix.trade/SOL',
  gmtrade: 'https://gmtrade.xyz/trade/SOL-USD',
  jupiter: 'https://jup.ag/perps/long/SOL',
};
const journey = process.argv.includes('--journey');

// Use the native crosshair for the time. A scaled iframe can map screen
// coordinates to a different candle than a fraction of the plotted width.
async function hoverCandle(page, frame, box, left, bulkSymbol) {
  const y = Math.round(box.y + box.height * 0.4);
  const minutes = left === 0.6 ? 5 : 15;
  const traded = bulkSymbol && bulkChartWindow(bulkSymbol, (await import('../extension/market.js')).loadBulkExitDay);
  await frame.evaluate(() => {
    const chart = window.tradingViewApi.activeChart();
    chart.crossHairMoved().subscribe(null, point => {
      const zone = chart.getTimezoneApi().getTimezone();
      window.chartTestHovered = { wall: point.time, offset: zone.offset };
    });
  });
  for (let i = 0; i < 10; i++) {
    const x = Math.round(box.x + box.width * (left - i * 0.02));
    await page.mouse.move(x - 12, y);
    await frame.evaluate(bulk => {
      window.chartTestHovered = null;
      if (!bulk) return;
      // The iframe can be scaled independently of the outer page. Read the
      // pointer in the chart's own CSS pixels, then compare the corresponding
      // UTC time against the native crosshair (possibly in local time).
      window.chartTestUTC = null;
      document.addEventListener('mousemove', event => {
        const pane = event.target.closest('[data-name="pane-widget-chart-gui-wrapper"]');
        if (!pane) return;
        const rect = pane.getBoundingClientRect();
        const scale = window.tradingViewApi.activeChart().getTimeScale();
        window.chartTestUTC = scale.coordinateToTime((event.clientX - rect.left) / rect.width * scale.width());
      }, { capture:true, once:true });
    }, Boolean(bulkSymbol));
    await page.mouse.move(x, y);
    const expected = await pauseUntil(() => frame.evaluate(() =>
      window.chartTestHovered?.wall && window.chartTestHovered), 4000, 'native crosshair');
    if (!bulkSymbol) return { x, y, expected };
    // BULK can publish prices when no trades occurred. Only choose a
    // complete interval with volume. Never retry a failed OHLC match.
    const utc = await frame.evaluate(() => window.chartTestUTC);
    if (await traded(utc, expected, minutes)) return { x, y, expected: { ...expected, utc } };
  }
  throw Error('No complete BULK interval with trades found on the chart.');
}

async function setResolution(frame, next) {
  await frame.evaluate(minutes => window.tradingViewApi.activeChart().setResolution(minutes), next);
  await pauseUntil(() => frame.evaluate(minutes => {
    const a = window.tradingViewApi.activeChart();
    return a.resolution() === minutes && !a.getSeries().isLoading();
  }, next), 20000, 'new timeframe');
}

// Confirm that the chart actually zoomed and scrolled before the next pick.
async function changeResolution(frame, page, box) {
  const x = Math.round(box.x + box.width * 0.68), y = Math.round(box.y + box.height * 0.4);
  const range = () => frame.evaluate(() => window.tradingViewApi.activeChart().getVisibleRange());
  const before = await range();
  await page.mouse.move(x, y);
  await page.mouse.wheel(0, -170);
  if (journey) {
    const zoom = await pauseUntil(async () => {
      const view = await range();
      return view.to - view.from < before.to - before.from && view;
    }, 5000, 'zoom on the exchange chart');
    await page.mouse.down();
    await page.mouse.move(x + Math.round(box.width * 0.12), y, {steps:10});
    await page.mouse.up();
    await pauseUntil(async () => (await range()).to < zoom.to, 5000, 'scroll to earlier bars');
  }
  const next = await frame.evaluate(() => window.tradingViewApi.activeChart().resolution() === '5' ? '15' : '5');
  await setResolution(frame, next);
}

async function check(context, venue) {
  const symbol = process.argv.find(arg => arg.startsWith('--symbol='))?.slice(9) ?? 'SOL';
  assert.ok(['SOL','BTC','ETH'].includes(symbol));
  const market = venue === 'jupiter' && symbol !== 'SOL' ? 'SOL-' + symbol : symbol;
  const page = await context.newPage();
  try {
    if (journey) await page.setViewportSize({ width:1920, height:1050 });
    await page.goto(venues[venue].replace('SOL',market), { waitUntil: 'domcontentloaded' });
    const plot = page.frameLocator('iframe[id^="tradingview_"]')
      .locator('[data-name="pane-widget-chart-gui-wrapper"]:has([data-name="legend-series-item"])');
    await plot.waitFor();
    const frame = await (await plot.elementHandle()).ownerFrame();
    const panel = await panelDriver(page);
    let order;
    if (process.argv.includes('--order')) {
      assert.equal(venue, 'jupiter', 'This production quantity fixture uses Jupiter collateral.');
      const collateral = page.getByRole('textbox', { name: 'Collateral amount', exact:true });
      await panel.click('#pick-size');
      await collateral.click();
      await collateral.fill('2');
      await panel.select('source', 'manual');
      await panel.read((root) => {
        const manual = root.getElementById('manual');
        manual.value = '60';
        manual.dispatchEvent(new Event('input', {bubbles:true}));
      });
      order = await pauseUntil(async () => {
        const current = await panel.observation();
        return current?.ready && current.quantity > 0 && current;
      }, 30000, 'native order for selected candle');
    }
    const selector = (left) => frame.evaluate((left) => {
      const a = window.tradingViewApi.activeChart();
      const scale = a.getTimeScale();
      const seconds = scale.coordinateToTime(scale.width() * left);
      const minutes = Number(a.resolution());
      return seconds && minutes > 0 && (seconds + minutes * 60) <= Date.now() / 1000 ? seconds : null;
    }, left);
    if (venue === 'bulk') {
      const welcome = page.getByRole('dialog').filter({ hasText: /ログイン|log\s*in|sign in/i }).first();
      if (await welcome.waitFor({ timeout: 4500 }).then(() => true, () => false)) {
        await page.keyboard.press('Escape');
        await welcome.waitFor({ state: 'hidden' });
      }
    }
    const oneMinute = process.argv.includes('--one-minute');
    const inline = process.argv.includes('--inline');
    if (inline && order) throw Error('Choose either --inline or --order.');
    if (oneMinute || journey) {
      if (journey && (oneMinute || order || inline)) throw Error('Run --journey on its own.');
      await pauseUntil(() => frame.evaluate(() => {
        const chart = window.tradingViewApi?.activeChart();
        return Boolean(chart?.symbol() && chart.symbolExt()?.exchange && !chart.getSeries().isLoading());
      }).catch(() => false), 30000, 'initial venue series');
      await setResolution(frame, oneMinute ? '1' : '5');
    }
    for (const left of (oneMinute ? [0.7] : [0.6, 0.7])) {
      await pauseUntil(() => selector(left).catch(() => null), 25000, 'venue candle');
      const tabs = context.pages().length;
      await panel.click(inline ? (left === 0.6 || oneMinute ? '#inspect-candle' : '#candle-again') : '#pick-chart');
      await page.waitForTimeout(350);
      const box = await plot.boundingBox();
      const { x, y, expected } = await hoverCandle(page, frame, box, left,
        journey && venue === 'bulk' ? symbol : null);
      const overChart = await page.evaluate(({x,y}) => {
        const el = document.elementFromPoint(x,y);
        if (!el?.matches('iframe[id^="tradingview_"]')) return false;
        const rect = el.getBoundingClientRect();
        return el.contentDocument?.elementFromPoint(x-rect.x, y-rect.y)?.tagName === 'CANVAS';
      }, {x,y});
      assert.ok(overChart, 'Exchange chart is covered. Refusing to click.');
      await page.mouse.click(x, y);
      if (inline) {
        const actual = await pauseUntil(async () => {
          const state = await panel.read(root => ({
            feedback: root.querySelector('#inspect-status:not([hidden])')?.innerText,
            prices: root.querySelector('#candle-metrics')?.innerText,
            interval: root.querySelector('#insight h2')?.nextElementSibling?.innerText,
            verified: Boolean(root.querySelector('#candle-metrics table')),
          }));
          if (state.feedback && !/30秒|30 seconds/.test(state.feedback)) throw Error(state.feedback);
          if (state.prices && !state.verified && !/照合中|Checking public candles/.test(state.prices)) throw Error(state.prices);
          return state.verified && !state.feedback && state;
        }, 35000, 'inline OHLC check');
        const time = Date.parse(actual.interval.slice(0, 16).replace(' ', 'T') + ':00Z') / 1000;
        assert.ok(expected.wall === time || expected.wall === time + expected.offset / 1000, actual.interval);
        assert.equal(context.pages().length, tabs);
        console.log(venue, symbol, actual.interval, actual.prices.replaceAll('\n', ' '));
        if (left === 0.6) await changeResolution(frame, page, box);
        continue;
      }
      const analysis = await pauseUntil(async () => {
        const feedback = await panel.read((root) => root.getElementById('chart-status').textContent);
        if (feedback && !/30秒|分析を開きました/.test(feedback)) throw Error(feedback);
        return context.pages().find((p) => p.url().startsWith('chrome-extension:') && p.url().includes('bar='));
      }, 7000, 'selected candle in dashboard');
      assert.equal(new URL(analysis.url()).searchParams.get('symbol'),symbol);
      const packet = JSON.parse(new URL(analysis.url()).searchParams.get('bar'));
      if (order) {
        assert.ok(new URL(analysis.url()).searchParams.has('order'));
        await analysis.waitForFunction(({notional, compareNotional}) =>
          Math.abs(document.getElementById('notional').valueAsNumber - notional) < 0.011 &&
          Math.abs(document.getElementById('compareNotional').valueAsNumber - compareNotional) < 0.011,
          order).catch(async error => {
            const fields = await analysis.locator('#notional,#compareNotional').evaluateAll(nodes=>nodes.map(n=>n.value));
            throw Error(error.message + ' received USD sizes ' + fields.join('/') +
              ' expected ' + order.notional + '/' + order.compareNotional + ' status ' + await analysis.locator('#status').innerText());
          });
      }
      // Older widget versions report the crosshair time in the chart's display timezone.
      const actualTime = packet.start / 1000;
      if (expected.utc != null) assert.equal(actualTime, expected.utc, 'The selected BULK candle must match the traded interval.');
      assert.ok(expected.wall === actualTime || expected.wall === actualTime + expected.offset / 1000,
        'The selected UTC time must match the visible chart crosshair.');
      await pauseUntil(async () => {
        const status = await analysis.locator('#status').innerText();
        if (status.includes('取得できませんでした')) throw Error(status + ' ' + JSON.stringify(packet));
        return (await analysis.locator('#venue-candle').innerText()).includes('公開履歴と四本値が一致');
      }, 25000, 'independent venue OHLC check');
      if (journey) assert.equal(packet.minutes, left === 0.6 ? 5 : 15);
      console.log(venue, symbol, packet.minutes + 'm', new Date(packet.start).toISOString(),
        packet.open, packet.high, packet.low, packet.close);
      if (oneMinute) {
        assert.equal(packet.minutes, 1);
        await analysis.getByText(/選択した1分足の終了時までに確定した5分足/).waitFor({timeout:25000});
        const state = await analysis.locator('#selected').innerText();
        const matchTime = /選択足 (.+) UTC/.exec(state);
        assert.ok(matchTime && Date.parse(matchTime[1] + 'Z') + 300000 <= packet.start + 60000,
          'The simulation must only use five-minute candles closed by the picked minute.');
      }
      const end = new Date(packet.start + packet.minutes * 60000).toISOString().slice(0,16).replace('T',' ');
      const side = order?.side ?? (journey ? 'long' : 'short');
      await analysis.locator('#draft label').filter({has:analysis.locator('input[name="side"][value="'+side+'"]')}).click();
      await analysis.locator('#similar:enabled').click();
      await analysis.getByText('決済締切 ' + end + ' UTC。' + (side === 'long' ? 'ロング' : 'ショート') +
        'の取引を、入口直前の確定' + symbol + '現物5分足で照合します。',{exact:false}).first().waitFor();
      await analysis.close();
      if (left === 0.6) await changeResolution(frame, page, box);
    }
    if (journey) {
      await page.bringToFront();
      await require('./check-multi-market.cjs').checkOrder(context, venue, symbol, { chartPage:page });
    }
  } catch (error) {
    const detail = await page.evaluate(() => [...document.querySelectorAll('iframe[id^="tradingview_"]')].map(f => {
      const chart = f.contentDocument && f.contentWindow.tradingViewApi?.activeChart();
      return { market:chart?.symbol(), exchange:chart?.symbolExt()?.exchange, interval:chart?.resolution(),
        loading:chart?.getSeries().isLoading(), legend:!!f.contentDocument?.querySelector('[data-name="legend-series-item"]') };
    })).catch(() => null);
    throw Error(venue + ' ' + symbol + ' ' + error.message + ' ' + JSON.stringify(detail));
  } finally { await page.close(); }
}

(async () => {
  const venue = process.argv[2] || 'bulk';
  if (!Object.hasOwn(venues, venue)) throw Error('Choose ' + Object.keys(venues).join(', '));
  const context = await chromium.launchPersistentContext('', launchOptions(true, true, journey ? 'en-US' : 'ja-JP'));
  try {
    const { manifest } = await workerInfo(context, 'ja');
    if (journey) console.log('Public chart and ticket', manifest.version, new Date().toISOString());
    await check(context, venue);
  } finally { await context.close(); }
})().catch((error) => { console.error(error.message); process.exitCode = 1; });
