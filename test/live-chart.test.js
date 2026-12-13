import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chartBar, observedChartBar, matchChartBar, matchChartSelection, simulationBar } from '../extension/live-chart.js';
import { loadMarket } from '../extension/market.js';
import { formatVolumeRatio } from '../extension/spot-regime.js';
import bulkChartWindow from '../scripts/bulk-chart-window.cjs';

const t = Date.UTC(2026, 11, 6);
const step = 300_000;
const five = { time: t, availableAt: t + step, open: 59, high: 61, low: 58, close: 60, volume: 20 };
const raw = { start: t, minutes: 5, exchange: 'BULK', symbol: 'SOL-USD', open: 59, high: 61, low: 58, close: 60 };

test('BULK chart selection checks volume on each UTC day despite a localized crosshair', async () => {
  const reads = [], offset = 9 * 3600_000;
  const traded = bulkChartWindow('ETH', async (symbol, start) => {
    reads.push([symbol, start]);
    return start >= t ? [{ time:t, volume:0 }] : [{ time:t-step, volume:1 }];
  });
  const local = ms => ({ wall:(ms + offset) / 1000, offset });
  assert.equal(await traded(t / 1000, local(t), 5), false);
  assert.equal(await traded((t-step) / 1000, local(t-step), 5), true);
  assert.equal(await traded((t-step) / 1000, { wall:(t-step) / 1000, offset }, 5), true);
  assert.equal(await traded((t-3*step) / 1000, local(t-3*step), 15), false);
  await assert.rejects(traded(t / 1000, local(t-step), 5), /crosshair/);
  assert.deepEqual(reads, [['ETH-USD', t], ['ETH-USD', t-step]]);
});

test('linked review keeps the exact close while replay chooses an available five-minute bar', () => {
  const minute = {...raw, start:t + 120_000, minutes:1};
  const previous = {...five, time:t-step, availableAt:t};
  assert.equal(simulationBar(minute, [five,previous]), t-step);
  assert.equal(simulationBar(minute, [five,{...previous,availableAt:t+180_001}]), null);
  const longer = {...raw,minutes:15};
  assert.equal(simulationBar(longer, [previous,five,{...five,time:t+step*2,availableAt:t+step*3+1}]), t);
  assert.equal(simulationBar(longer,[previous]),null);
});

test('a forming observation stays display-only across its closing boundary', () => {
  const forming = { ...raw, provisional:true, observedAt:t + step - 1 };
  assert.deepEqual(observedChartBar('bulk', forming, t + step + 1, 'SOL'), forming);
  for (const observedAt of [t - 1, t + step, NaN])
    assert.equal(observedChartBar('bulk', { ...forming, observedAt }, t + step, 'SOL'), null);
  assert.equal(observedChartBar('bulk', forming, t + step - 2, 'SOL'), null);
  assert.equal(observedChartBar('bulk', forming, t + step, 'BTC'), null);
  for (const time of [t + step - 1, t + step, t + step + 1]) {
    assert.equal(chartBar('bulk', forming, time), null);
    assert.equal(simulationBar(forming, [{ time:t, availableAt:t + step }]), null);
    assert.throws(() => matchChartBar(forming, { perp:[], spot:[] }));
  }
  assert.deepEqual(observedChartBar('bulk', raw, t + step, 'SOL'), raw);
});

test('native selections bind venue and symbol to a closed and aligned, positive OHLC', () => {
  assert.deepEqual(chartBar('bulk', raw, t + step), raw);
  assert.equal(chartBar('bulk', raw, t + step - 1), null);
  assert.equal(chartBar('pacifica', raw, t + step), null);
  for (const patch of [{ start: t + 1 }, { symbol: 'BTC-USD' }, { high: 59 }, { close: null }, { minutes: 2 }])
    assert.equal(chartBar('bulk', { ...raw, ...patch }, t + step), null);
});

test('linked BTC and ETH trade candles with zero volume cannot verify a fill price', async () => {
  for (const symbol of ['BTC', 'ETH']) for (const minutes of [1, 5, 15]) {
    const intervalMs = minutes === 1 ? 60_000 : step;
    const selection = { ...raw, symbol: symbol + '-USD', minutes };
    const perp = Array.from({ length: minutes * 60_000 / intervalMs }, (_, i) => ({
      ...five, time: t + i * intervalMs, availableAt: t + (i + 1) * intervalMs, volume: 0,
    }));
    const data = { exchange: 'bulk', symbol, intervalMs, perp, spot: [] };
    await assert.rejects(matchChartSelection(selection, data), /約定がありません/);
    const oracle = { ...data, exchange: 'jupiter' };
    assert.equal(matchChartBar({ ...selection, exchange: 'Jupiter', symbol }, oracle).perp.close, 60);
  }
});

test('native timeframe requires every component and all four prices, never a neighbouring candle', () => {
  const selection = { ...raw, minutes: 15 };
  const perp = [0, 1, 2].map((n) => ({ ...five, time: t + n * step, availableAt: t + (n + 1) * step }));
  const spot = Array.from({ length: 39 }, (_, i) => {
    const time = t + (i - 36) * step;
    return { ...five, time, availableAt: time + step, volume: i >= 36 ? 40 : 20 };
  });
  const result = matchChartBar(selection, { perp, spot });
  assert.equal(result.end, t + 3 * step);
  assert.equal(result.volumeRatio, 2);
  assert.equal(result.spot.volume, 120);
  assert.throws(() => matchChartBar(selection, { perp: [perp[0], perp[2]], spot }));
  assert.throws(() => matchChartBar(selection, { perp: [...perp, { ...perp[1], high: 80, availableAt: t + 3 * step }], spot }));
  const revised = { ...perp[1], high: 80, availableAt: t + 3 * step + 1 };
  assert.equal(matchChartBar(selection, { perp: [...perp, revised], spot: [] }).spot, null);
  assert.equal(matchChartBar(selection, { perp, spot: spot.slice(1) }).volumeRatio, null);
});

test('chart and replay agree at the volume median and do not display a below-median value as 1.00', () => {
  const spot = Array.from({ length: 13 }, (_, i) => {
    const time = t - (12 - i) * step;
    return { ...five, time, availableAt: time + step, volume: i < 6 ? 0.1 : i < 12 ? 0.2 : 0.15 };
  });
  const ratio = () => matchChartBar(raw, { perp: [five], spot }).volumeRatio;
  assert.equal(ratio(), 1);
  assert.equal(formatVolumeRatio(ratio()), '1.00');
  spot.at(-1).volume = 0.1497;
  assert.equal(formatVolumeRatio(ratio()), '<1.00');
  assert.equal(formatVolumeRatio(0.995), '<1.00');
  assert.equal(formatVolumeRatio(-0), '0.00');
  assert.equal(formatVolumeRatio(0), '0.00');
  assert.equal(formatVolumeRatio(0.001), '<0.01');
});

test('Phoenix continuous chart opens only match when the prior close explains all four fields', () => {
  const selected = { ...raw, exchange: 'Phoenix', symbol: 'SOL', open: 57, low: 57 };
  const data = { exchange: 'phoenix', perp: [{ ...five, time: t - step, availableAt: t, close: 57 }, five], spot: [] };
  const checked = matchChartBar(selected, data);
  assert.equal(checked.previousClose, 57);
  assert.equal(checked.perp.open, 59);
  assert.throws(() => matchChartBar({ ...selected, high: 62 }, data));
  assert.throws(() => matchChartBar(selected, { ...data, exchange: 'bulk' }));
});

test('a longer Phoenix candle needs just the immediately preceding close to verify the displayed open', () => {
  const selected = { ...raw, minutes: 15, open: 57, low: 57 };
  const previous = { ...five, time: t - step, availableAt: t, close: 57 };
  const bars = [0, 1, 2].map(i => ({ ...five, time: t + i * step, availableAt: t + (i + 1) * step }));
  const data = { exchange: 'phoenix', perp: [previous, ...bars], spot: [] };
  assert.equal(matchChartBar(selected, data).previousClose, 57);
  assert.throws(() => matchChartBar(selected, { ...data, perp: [{ ...previous, time: t - 2 * step }, ...bars] }));
});

test('the volume baseline includes revisions known by the selected close and excludes subsequent revisions', () => {
  const spot = Array.from({ length: 13 }, (_, i) => {
    const time = t - (12 - i) * step;
    return { ...five, time, availableAt: time + step };
  });
  const revisions = spot.slice(0, 12).flatMap(bar => [
    { ...bar, availableAt: t + step, volume: 10 },
    { ...bar, availableAt: t + step + 1, volume: 50 },
  ]);
  assert.equal(matchChartBar(raw, { perp: [five], spot: [...spot, ...revisions] }).volumeRatio, 2);
});

test('Pacifica uses complete five-minute components before querying a native timeframe', async () => {
  const selected = { ...raw, exchange: 'Pacifica', symbol: 'SOL', minutes: 10 };
  const second = { ...five, time: t + step, availableAt: t + 2 * step };
  const data = { exchange: 'pacifica', perp: [five, second], spot: [] };
  const offline = async () => assert.fail('complete local bars must be sufficient');
  assert.equal((await matchChartSelection(selected, data, offline)).perp.close, 60);
  await assert.rejects(matchChartSelection(selected, { ...data, symbol: '1000SOL', perp: [] }, offline), /銘柄/);
  await assert.rejects(matchChartSelection({ ...selected, high: 62 }, data, offline), /一致しません/);
  let requested = 0;
  const direct = async () => {
    requested++;
    return Response.json({ success: true, data: [{ s: 'SOL', i: '10m', t, T: t + 2 * step,
      o: '59', h: '61', l: '58', c: '60' }] });
  };
  assert.equal((await matchChartSelection(selected, { ...data, perp: [five] }, direct)).perp.close, 60);
  assert.equal(requested, 1);
});

test('daily chart volumes use all twelve prior UTC days without extending the replay or requiring the baseline', async () => {
  const day = 86_400_000;
  const end = t + day;
  const selected = { ...raw, minutes: 1440 };
  let offline = false;
  const fetcher = async (href) => {
    const url = new URL(href);
    const count = Number(url.searchParams.get('limit'));
    assert.ok(count > 0 && count <= 1000);
    if (url.hostname.includes('bulk')) {
      const start = Number(url.searchParams.get('startTime'));
      return Response.json(Array.from({length:count}, (_, i) => [start + i * step, 59, 61, 58, 60, 10]));
    }
    const pageEnd = (Number(url.searchParams.get('before_timestamp')) + 1) * 1000;
    if (offline && pageEnd <= end - 3 * day) return new Response('', {status:503});
    return Response.json({data:{attributes:{ohlcv_list:Array.from({length:count}, (_, i) => {
      const start = pageEnd - (i + 1) * step;
      return [start / 1000, 59, 61, 58, 60, start >= t ? 12 : 4];
    })}}});
  };
  const load = () => loadMarket('bulk', { now:end, chartMinutes:1440, fetcher });
  const market = await load();
  assert.equal(market.spot.length, 864);
  assert.equal(market.missingSpot, 0);
  assert.equal(matchChartBar(selected, market).volumeRatio, 3);
  offline = true;
  assert.equal(matchChartBar(selected, await load()).volumeRatio, null);
});

test('Pacifica can independently validate the requested interval when a 5m component is absent', async () => {
  const { pacificaIntervalBar } = await import('../extension/live-chart.js');
  const selected = { ...raw, minutes: 15, symbol: 'SOL', exchange: 'Pacifica' };
  const block = { t, T: t + 3 * step, i: '15m', s: 'SOL', o: '59', h: '61', l: '58', c: '60' };
  const interval = await pacificaIntervalBar(selected, async (url) => {
    assert.equal(url.searchParams.get('start_time'), String(t));
    assert.equal(url.searchParams.get('interval'), '15m');
    return Response.json({ success: true, data: [block] });
  });
  assert.equal(matchChartBar(selected, { perp: [five], spot: [] }, interval).perp.close, 60);
  await assert.rejects(pacificaIntervalBar(selected, async () => Response.json({ success: true, data: [{ ...block, T: t }] })));
});

test('a selected one-minute candle uses only the matching minute series and the 12 prior minute volumes', async () => {
  const {loadChartMinute} = await import('../extension/market.js');
  const time = t + 2 * 60000;
  const selected = {...raw, minutes:1, start:time};
  assert.deepEqual(chartBar('bulk',selected,time+60000),selected);
  assert.equal(chartBar('bulk',selected,time+59999),null);
  assert.throws(()=>matchChartBar(selected,{perp:[five],spot:[]}),/時間足/);
  const paths=[];
  const series = await loadChartMinute('bulk',time,{now:time+60000,fetcher:async href=>{
    const u=new URL(href);
    paths.push(u);
    if(u.hostname === 'api.geckoterminal.com') {
      assert.equal(u.searchParams.get('aggregate'),'1');
      assert.equal(u.searchParams.get('limit'),'13');
      const rows=Array.from({length:14},(_,i)=>[(time+(i-12)*60000)/1000,60,64,58,61,i===12?20:10]);
      return Response.json({data:{attributes:{ohlcv_list:rows}}});
    }
    assert.equal(u.searchParams.get('interval'),'1m');
    assert.equal(Number(u.searchParams.get('endTime')),time+59999);
    return Response.json([[time,59,61,58,60,20],[time+60000,100,123,90,100,10]]);
  }});
  assert.equal(paths.length,2);
  assert.equal(series.perp.length,1);
  assert.equal(series.spot.length,13);
  assert.equal(matchChartBar(selected,series).volumeRatio,2);
  assert.throws(()=>matchChartBar({...selected,high:62},series),/一致しません/);
});
