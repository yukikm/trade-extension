// Fetch a fixed three-day window or replay a previously saved public snapshot.
// --save is exclusive: a later upstream revision cannot overwrite the snapshot.
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { readFile, stat, writeFile } from 'node:fs/promises';
import { maxArchiveBytes, parseArchive } from '../extension/archive.js';
import { loadMarket } from '../extension/market.js';
import { replay, candleContext } from '../extension/analysis.js';

const endTime = Date.UTC(2026, 11, 7);
const selected = Date.UTC(2026, 11, 6, 0, 25);
// Format the product's fixed-point USD strings directly, preserving half cents.
const usdCents = new Intl.NumberFormat('en-US', {
  useGrouping: false, minimumFractionDigits: 2, maximumFractionDigits: 2, roundingMode: 'halfExpand',
});

async function fetchArchive() {
  const bodies = new Map();
  const market = await loadMarket('bulk', { endTime, fetcher: async (url, options) => {
    const response = await fetch(url, options);
    if (response.ok) bodies.set(url, await response.clone().text());
    return response;
  } });
  // The dashboard reads the normalized candles. Keep the provider text for
  // independent calculations, including original numeric and string prices.
  return JSON.stringify({ ...market, sourceResponses: {
    spot: bodies.get(market.spotUrl), perp: bodies.get(market.perpUrl),
  } });
}

async function main() {
  const [flag, path, ...rest] = process.argv.slice(2);
  if (flag && (!['--save', '--input'].includes(flag) || !path || rest.length)) {
    throw Error('使い方: node scripts/verify-proposal.mjs [--save 新規ファイル | --input 保存済みファイル]');
  }
  if (flag === '--input' && (await stat(path)).size > maxArchiveBytes)
    throw Error('保存資料は2 MiBまで読み込めます。');
  const archive = flag === '--input' ? await readFile(path, 'utf8') : await fetchArchive();
  if (Buffer.byteLength(archive) > maxArchiveBytes) throw Error('保存資料は2 MiBまで読み込めます。');
  const market = parseArchive(archive);
  if (flag === '--save') await writeFile(path, archive, { flag: 'wx' });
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
  const audit = spawnSync('python3', [fileURLToPath(new URL('./audit-proposal.py', import.meta.url))], {
    input: archive, encoding: 'utf8',
  });
  if (audit.error || audit.status !== 0) throw Error('独立検算を実行できません。' + (audit.error?.message ?? audit.stderr));
  const reference = JSON.parse(audit.stdout);
  const sameCases = reference.cases.length === result.cases.length && reference.cases.every((expected, index) => {
    const actual = result.cases[index];
    return actual.time === expected.time && usdCents.format(actual.cashflows.net) === expected.net;
  });
  const consistent = sameCases && reference.slots === result.slots && reference.signals === result.signals &&
    reference.missingSpot === result.missingSpot && reference.missingExecution + reference.zeroVolume === result.missingPerp &&
    reference.wins === result.current.wins && reference.losses === result.current.losses &&
    reference.total === usdCents.format(result.current.totalExact);
  console.log('入力 SHA-256', createHash('sha256').update(archive).digest('hex'));
  console.log('独立検算', reference.cases.length, '件 /', reference.total, 'USD');
  const values = [
    ['現物足変化率 (%)', context.spotChangePct, 0.43],
    ['先物足変化率 (%)', context.perpChangePct, 0.3],
    ['出来高 / 直前12本の中央値', context.volumeRatio, 1.16],
    ['判定回数', result.slots, 72],
    ['条件該当', result.signals, 16],
    ['独立検算で出来高ゼロにより除外', reference.zeroVolume, 1],
    ['独立検算で執行足・出来高が欠落', reference.missingExecution, 0],
    ['評価件数', result.evaluated, 15],
    ['勝ち', result.current.wins, 5],
    ['負け', result.current.losses, 10],
    ['費用控除後合計 (USD)', Number(usdCents.format(result.current.totalExact)), -22.22],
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
  if (!consistent) throw Error('独立検算と製品の判定時刻・費用控除後の損益・除外件数が一致しません。');
  if (!rows.every((row) => row.一致)) process.exitCode = 1;
}
main().catch((error) => {
  console.error('照合を完了できません。', error.message);
  process.exitCode = 1;
});
