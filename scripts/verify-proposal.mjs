// Fetch a fixed three-day window or replay a previously saved public snapshot.
// --save is exclusive: a later upstream revision cannot overwrite the snapshot.
import { readFile, stat, writeFile } from 'node:fs/promises';
import { maxArchiveBytes, parseArchive } from '../extension/archive.js';
import { loadMarket } from '../extension/market.js';
import { replay, candleContext } from '../extension/analysis.js';

const endTime = Date.UTC(2026, 11, 7);
const selected = Date.UTC(2026, 11, 6, 0, 25);
async function main() {
  const [flag, path, ...rest] = process.argv.slice(2);
  if (flag && (!['--save', '--input'].includes(flag) || !path || rest.length)) {
    throw Error('使い方: node scripts/verify-proposal.mjs [--save 新規ファイル | --input 保存済みファイル]');
  }
  if (flag === '--input' && (await stat(path)).size > maxArchiveBytes)
    throw Error('保存資料は2 MiBまで読み込めます。');
  const market =
    flag === '--input' ? parseArchive(await readFile(path, 'utf8')) : await loadMarket('bulk', { endTime });
  if (flag === '--save') await writeFile(path, JSON.stringify(market), { flag: 'wx' });
  const options = { spot: market.spot, perp: market.perp, asOf: endTime };
  const context = candleContext({ ...options, time: selected });
  const result = replay({
    ...options,
    thresholdPct: 0.5,
    side: 'long',
    notional: 1000,
    holdMinutes: 15,
    feeBps: 3.5,
    slippageBps: 2,
    carryBpsPerHour: 0,
  });
  const values = [
    ['現物足変化率 (%)', context.spotChangePct, 0.43],
    ['先物足変化率 (%)', context.perpChangePct, 0.3],
    ['出来高 / 直前12本の中央値', context.volumeRatio, 1.16],
    ['判定回数', result.slots, 72],
    ['条件該当', result.signals, 16],
    ['評価件数', result.evaluated, 15],
    ['勝ち', result.current.wins, 5],
    ['負け', result.current.losses, 10],
    ['費用控除後合計 (USD)', result.current.total, -22.22],
  ];
  console.log('BULK SOL-USD / Orca SOL-USDC · 2026-12-04〜06 UTC');
  console.log(
    '取得時刻',
    new Date(market.fetchedAt).toISOString(),
    '/ 現物',
    market.spot.length,
    '本 / 先物',
    market.perp.length,
    '本'
  );
  const rows = values.map(([item, value, expected]) => {
    const actual = Number.isFinite(value) ? Number(value.toFixed(2)) : null;
    return { 項目: item, 企画書: expected, 再計算: actual, 一致: actual === expected };
  });
  console.table(rows);
  if (!rows.every((row) => row.一致)) process.exitCode = 1;
}
main().catch((error) => {
  console.error('照合を完了できません。', error.message);
  process.exitCode = 1;
});
