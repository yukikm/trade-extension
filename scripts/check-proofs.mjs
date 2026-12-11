import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import '../extension/order-decision.js';
import '../extension/position-cap.js';

const version = readFileSync('lean-toolchain', 'utf8').trim().split(':v')[1];
assert.ok(execFileSync('lean', ['--version'], { encoding:'utf8' }).includes('version ' + version + ','));
function vectors(name) {
  const file = 'verification/' + name + '.lean';
  assert.doesNotMatch(readFileSync(file, 'utf8'), /\b(sorry|admit|axiom|unsafe)\b/);
  const out = execFileSync('lean', ['-DwarningAsError=true', '--run', file],
    { encoding:'utf8', maxBuffer:64 * 1024 * 1024 });
  const rows = out.trim().split('\n').map(row => row.split(','));
  assert.ok(rows.length > 0);
  console.log(name + ' · Lean ' + version + ' · ' + rows.length + ' vectors');
  return rows;
}

const { positionCapBounds, transitionPositionCap } = globalThis.PerpAtlasPositionCap;
const seen = new Set();
for (const row of vectors('PositionCap')) {
  assert.equal(row.length, 15);
  const [position, cap, buy, sell, side, remaining, action, quantity, allowed, legacy, upper, lower,
    nextPosition, nextBuy, nextSell] = row;
  const orders = [{ id:'target', side, remaining }];
  if (buy !== '0') orders.push({ id:'b', side:'buy', remaining:buy });
  if (sell !== '0') orders.push({ id:'s', side:'sell', remaining:sell });
  const state = { position, cap, step:'1', orders };
  const result = positionCapBounds(state);
  assert.deepEqual([String(result.allowed), String(result.legacyAllowed), result.upper, result.lower],
    [allowed, legacy, upper, lower], row.join(','));
  const next = transitionPositionCap(state, { id:'target', action, quantity });
  const total = side => String(next.orders.reduce((n,o) => n + (o.side === side ? BigInt(o.remaining) : 0n), 0n));
  assert.deepEqual([next.position, total('buy'), total('sell')], [nextPosition, nextBuy, nextSell], row.join(','));
  if (result.allowed) assert.equal(positionCapBounds(next).allowed, true);
  if (row.join(',') === '8,10,2,0,buy,2,fill,2,false,true,12,8,10,2,0') seen.add('example');
  seen.add(side + '-' + action);
}
assert.ok(seen.has('example'));
for (const side of ['buy','sell']) for (const action of ['partial','fill','cancel','amend'])
  assert.ok(seen.has(side + '-' + action));

import { createHash } from 'node:crypto';
import '../extension/i18n-core.js';
import '../extension/position-proof.js';
const { model, code } = globalThis.PerpAtlasPositionProof;
function checkRevision(path, label) {
  const hash = createHash('sha256').update(readFileSync(path)).digest('hex').slice(0,12);
  assert.ok(label.includes(hash), 'Recheck model assumptions and update reference for ' + path + ' (' + hash + ')');
}
checkRevision('verification/PositionCap.lean', model);
checkRevision('extension/position-cap.js', code);
checkRevision('extension/order-decision.js', code);
