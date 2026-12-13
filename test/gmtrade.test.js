import test from 'node:test';
import assert from 'node:assert/strict';
import { decodeGmtradeTransaction, gmtradePage, importGmtrade, renderGmtrade } from '../extension/gmtrade.js';

const program = 'Gmso1uvJnLbawvw7yezdfCDcPydwW2s2iqG3w6MDucLo',
  pda = '8a4wJ2bMiH6XWDZ7biTnejkss8VG7GMwd9Mg6F5fDfHF';
const digits = '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz',
  unit = 10n ** 20n;
function b58(buf) {
  let n = BigInt('0x' + buf.toString('hex')),
    encoded = '';
  while (n) {
    encoded = digits[Number(n % 58n)] + encoded;
    n /= 58n;
  }
  const first = buf.findIndex((b) => b !== 0);
  return '1'.repeat(first < 0 ? buf.length : first) + encoded;
}
const position = b58(Buffer.alloc(32, 4));
// Field offsets are from the pinned GMTrade Store IDL (excluding the 16-byte CPI prefix).
function tx({ id = 2, beforeId = 1, before = 8, after = 6, slot = 512, invalidSize = false } = {}) {
  const wire = Buffer.alloc(16 + 1232);
  Buffer.from('e445a52e51cb9a1dbddb7fd34ee661ee', 'hex').copy(wire);
  const data = wire.subarray(16);
  function write(offset, n, size = 16) {
    n = BigInt.asUintN(size * 8, BigInt(n));
    for (let i = 0; i < size; i++, n >>= 8n) data[offset + i] = Number(n & 255n);
  }
  data[0] = 1 | (before < after ? 4 : 0); // Long position, short token collateral.
  write(8, id, 8);
  for (let i = 0; i < 7; i++) data.fill(i, 16 + i * 32, 48 + i * 32);
  write(240, 1770000000, 8);
  write(248, slot, 8);
  for (const [offset, trade, quantity] of [
    [256, beforeId, before],
    [528, id, after],
  ]) {
    write(offset, trade, 8);
    write(offset + 32, BigInt(quantity) * 10n ** 9n);
    write(offset + 64, BigInt(quantity) * 100n * unit);
  }
  for (const offset of [880, 896, 912, 928]) write(offset, 108n * 10n ** 11n);
  for (const offset of [944, 960]) write(offset, 10n ** 14n);
  write(976, 108n * 10n ** 11n);
  write(1024, -100000000000000000001n);
  const fees = [100n, 250n, 50n, 10n, 400n, 100n, 200n, 7n, 3n];
  fees.forEach((f, i) => write(1056 + 16 * i, f));
  const signature = b58(Buffer.alloc(64, Number(id)));
  return {
    version: 0,
    slot,
    transaction: { signatures: [signature], message: { accountKeys: [program], addressTableLookups: [{}] } },
    meta: {
      err: null,
      loadedAddresses: { writable: [], readonly: [pda] },
      innerInstructions: [
        {
          index: 1,
          instructions: [
            { programIdIndex: 0, accounts: [1], data: b58(invalidSize ? wire.subarray(0, 1200) : wire) },
          ],
        },
      ],
    },
  };
}

test('GMTrade reads a v0 CPI, preserves signed i128 USD and counts subtotal fees once', () => {
  const {
    events: [e],
  } = decodeGmtradeTransaction({ jsonrpc: '2.0', result: tx() });
  assert.equal(e.action, '部分決済');
  assert.equal(e.deltaAtoms, '2000000000');
  assert.equal(e.afterUsd, '600');
  assert.equal(e.position, position);
  assert.equal(e.pnl, '-1.00000000000000000001');
  assert.equal(e.executionPerAtom, '0.000000108');
  assert.deepEqual(e.fees.order, { atoms: '350', token: 'short', valueUsd: '0.00035' });
  assert.equal(e.fees.liquidation.atoms, '50');
  assert.equal(e.fees.borrowing.atoms, '400');
  assert.equal(e.fees.claimLong.valueUsd, '0.000000756');
});

test('GMTrade filters foreign or rolled-back CPI and rejects missing metadata and unknown wire layout', () => {
  const rolled = tx();
  rolled.meta.err = { InstructionError: [1, 'GenericError'] };
  assert.deepEqual(decodeGmtradeTransaction(rolled), { failed: true, events: [] });
  const foreign = tx();
  foreign.transaction.message.accountKeys[0] = pda;
  assert.deepEqual(decodeGmtradeTransaction(foreign).events, []);
  const notPda = tx();
  notPda.meta.loadedAddresses.readonly[0] = program;
  assert.deepEqual(decodeGmtradeTransaction(notPda).events, []);
  const missing = tx();
  delete missing.meta.loadedAddresses;
  assert.throws(() => decodeGmtradeTransaction(missing), /参照先/);
  const statusMissing = tx();
  delete statusMissing.meta.err;
  assert.throws(() => decodeGmtradeTransaction(statusMissing), /成否/);
  assert.throws(() => decodeGmtradeTransaction(tx({ invalidSize: true })), /サイズ/);
});

test('GMTrade import deduplicates, orders by slot, recognizes partial closes, flags missing states', () => {
  const open = tx({ id: 1, beforeId: 0, before: 0, after: 8, slot: 510 }),
    close = tx({ id: 3, beforeId: 2, before: 6, after: 0, slot: 515 });
  const all = importGmtrade([close, tx(), open, open]);
  assert.deepEqual(
    all.events.map((e) => e.action),
    ['新規', '部分決済', '最終決済']
  );
  assert.deepEqual(
    all.events.map((e) => e.continuous),
    [true, true, true]
  );
  assert.deepEqual(
    importGmtrade([open, close]).events.map((e) => e.continuous),
    [true, false]
  );
});

test('GMTrade RPC sends only finalized read methods, filters by requested position and resumes with previous signature', async () => {
  const source = tx(),
    sig = source.transaction.signatures[0];
  const calls = [];
  const fetcher = async (url, opts) => {
    assert.equal(url, 'https://api.mainnet-beta.solana.com');
    const { method, params } = JSON.parse(opts.body);
    calls.push(method);
    if (method === 'getSignaturesForAddress') {
      assert.equal(params[1].commitment, 'finalized');
      assert.equal(params[1].before, '1'.repeat(64));
      return Response.json({ jsonrpc: '2.0', id: 1, result: [{ signature: sig, err: null }] });
    }
    assert.deepEqual(params, [
      sig,
      { encoding: 'json', commitment: 'finalized', maxSupportedTransactionVersion: 0 },
    ]);
    return Response.json({ jsonrpc: '2.0', id: 1, result: source });
  };
  const page = await gmtradePage(position, { fetcher, before: '1'.repeat(64) });
  assert.deepEqual(calls, ['getSignaturesForAddress', 'getTransaction']);
  assert.equal(page.examined, 1);
  assert.equal(page.events[0].action, '部分決済');
  assert.equal(page.next, null);
  assert.equal((await gmtradePage(program, { fetcher, before: '1'.repeat(64) })).events.length, 0);
  await assert.rejects(gmtradePage('invalid', { fetcher }), /建玉アドレス/);
  await assert.rejects(gmtradePage(position, { fetcher: async (_url, init) =>
    Response.json({ jsonrpc: '2.0', id: 1, result: JSON.parse(init.body).method === 'getTransaction'
      ? source : [{ signature: sig, err: null, slot: source.slot + 1 }] }) }), /スロット/);
});

function mountGmtrade(t, options) {
  function element(tag) {
    return {
      tag, children: [], style: {}, isConnected: true,
      append(...items) { this.children.push(...items); },
      replaceChildren(...items) { this.children = items; },
      setAttribute() {},
    };
  }
  globalThis.document = { createElement: element };
  t.after(() => { delete globalThis.document; });
  const container = element('div');
  const refresh = renderGmtrade(container, options);
  return { container, refresh };
}

test('GMTrade keeps expanded positions and fills when market data arrives late', async (t) => {
  const { container, refresh } = mountGmtrade(t);
  const [, , controls, , , rows] = container.children;
  const fileOptions = controls.children.find(item => item.className === 'review-file-source');
  assert.equal(fileOptions.tag, 'details');
  const file = fileOptions.children[1].children[0];
  const open = tx({ id: 1, beforeId: 0, before: 0, after: 8, slot: 510 });
  const close = tx({ id: 3, beforeId: 2, before: 6, after: 0, slot: 515 });
  file.files = [new File([JSON.stringify([open, tx(), close])], 'history.json')];
  await file.onchange();
  const [position] = rows.children;
  const fill = position.children.find(node => node.tag === 'details');
  position.open = fill.open = true;
  refresh([{ time: 1770000000000, open: 54, close: 54, high: 55, low: 53, volume: 3 }]);
  assert.equal(rows.children[0], position);
  assert.ok(position.children.includes(fill) && position.open && fill.open);
});

test('GMTrade disables import if an older RPC page contradicts the displayed close', async t => {
  const { container } = mountGmtrade(t, { onNativeImport: () => assert.fail('conflicting history was saved') });
  const [, , controls, status] = container.children;
  const [source, address, load, more] = controls.children;
  const save = controls.children.at(-2);
  source.children[0].value = 'position';
  source.children[0].onchange();
  address.children[1].value = position;
  const open = tx({ id: 1, beforeId: 0, before: 0, after: 8, slot: 510 });
  const close = tx({ before: 8, after: 0 });
  const conflict = tx({ before: 7, after: 0 });
  const success = [close, open].map(row => ({ signature: row.transaction.signatures[0], err: null }));
  const skipped = Array.from({ length: 6 }, (_, i) => ({ signature: b58(Buffer.alloc(64, i + 3)), err: {} }));
  let older;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    if (method === 'getSignaturesForAddress') {
      older = Boolean(params[1].before);
      return Response.json({ jsonrpc: '2.0', id: 1, result: older ? [success[0]] : [...success, ...skipped] });
    }
    return Response.json({ jsonrpc: '2.0', id: 1, result: older ? conflict : params[0] === success[0].signature ? close : open });
  });
  await load.onclick();
  assert.equal(save.hidden, false);
  await more.onclick();
  assert.match(status.textContent, /同じID/);
  assert.equal(save.hidden, true);
  await save.onclick();
});

test('GMTrade shows events beyond the first hundred for both saved files and older RPC pages', async (t) => {
  const { container } = mountGmtrade(t);
  const transactions = Array.from({ length: 104 }, (_, i) => tx({ id: i + 2, slot: 500 + i })).reverse();
  const signatures = transactions.map((r) => r.transaction.signatures[0]);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const { method, params } = JSON.parse(init.body);
    if (method === 'getTransaction') return Response.json({ jsonrpc: '2.0', id: 1, result: transactions[signatures.indexOf(params[0])] });
    const start = params[1].before ? signatures.indexOf(params[1].before) + 1 : 0;
    return Response.json({ jsonrpc: '2.0', id: 1, result: signatures.slice(start, start + params[1].limit).map((signature) => ({ signature, err: null })) });
  });
  const [, , controls, status, pager, rows] = container.children;
  const [sourceLabel, field, load, more, fileOptions, viewLabel] = controls.children;
  viewLabel.children[0].value = 'events';
  viewLabel.children[0].onchange();
  sourceLabel.children[0].value = 'position';
  sourceLabel.children[0].onchange();
  const [newer, range, older] = pager.children;
  const file = fileOptions.children[1].children[0];
  const visibleSignatures = () => rows.children.map((row) => row.children.at(-1).href.split('/').at(-1));
  file.files = [new File([JSON.stringify(transactions)], 'history.json')];
  await file.onchange();
  assert.equal(pager.hidden, false);
  assert.deepEqual(visibleSignatures(), signatures.slice(0, 100));
  older.onclick();
  assert.deepEqual(visibleSignatures(), signatures.slice(100));
  assert.equal(range.textContent, '101〜104件目');
  assert.equal(more.hidden, true);
  newer.onclick();
  assert.deepEqual(visibleSignatures(), signatures.slice(0, 100));

  field.children[1].value = position;
  await load.onclick();
  for (let i = 1; i < 13; i++) await more.onclick();
  assert.match(status.textContent, /約定 104件/);
  assert.equal(older.disabled, false);
  older.onclick();
  assert.deepEqual(visibleSignatures(), signatures.slice(100));
  assert.equal(more.hidden, false);
  await more.onclick();
  assert.equal(more.hidden, true);
});

test('GMTrade reconstructs closed lifecycles with exact recorded fee totals and keeps gaps uncertain', async () => {
  const { gmtradePositions } = await import('../extension/gmtrade.js');
  const open = tx({ id: 1, beforeId: 0, before: 0, after: 8, slot: 510 });
  const close = tx({ id: 3, beforeId: 2, before: 6, after: 0, slot: 515 });
  const reopened = tx({ id: 4, beforeId: 0, before: 0, after: 5, slot: 516 });
  const [current, closed] = gmtradePositions(importGmtrade([close, reopened, open, tx()]).events);
  assert.equal(current.closed, false);
  assert.equal(current.gross, null);
  assert.equal(closed.closed, true);
  assert.equal(closed.complete, true);
  assert.equal(closed.gross, '-3.00000000000000000003');
  assert.equal(closed.fees.order, '0.00105');
  assert.equal(closed.afterCosts, '-3.00300000000000000003');
  assert.equal(gmtradePositions(importGmtrade([open, close]).events)[0].afterCosts, null);
  const nextClose = tx({ id: 5, beforeId: 4, before: 5, after: 0, slot: 518 });
  const [latest, incomplete] = gmtradePositions(importGmtrade([open, reopened, nextClose]).events);
  assert.equal(incomplete.complete, false);
  assert.equal(latest.complete, true);
  assert.equal(latest.closed, true);
});

const ownerRecord = {
    id: '000000000515-Abcde-000001-000000-000001', user: program, store: pda, position,
    marketToken: position, order: program, ts: '2026-12-08T17:27:17.000Z', slot: '515', flags: '1',
    tradeId: '3', beforeTradeId: '2', afterTradeId: '3', beforeSizeInTokens: '2000000000', afterSizeInTokens: '0',
    beforeSizeInUsd: String(200n * unit), afterSizeInUsd: '0', executionPrice: '10800000000000',
    priceImpactValue: '-1000', priceImpactDiff: '0', pnlPnl: String(-unit-1n), pnlUncappedPnl: String(-unit-1n),
    pricesLongMin: '10800000000000', pricesShortMin: '100000000000000',
    feesOrderFeeForReceiverAmount: '100', feesOrderFeeForPoolAmount: '250', feesLiquidationFeeAmount: '50',
    feesLiquidationFeeForReceiverAmount: '10', feesTotalBorrowingFeeAmount: '400', feesBorrowingFeeForReceiverAmount: '100',
    feesFundingFeeAmount: '200', feesClaimableFundingFeeLongTokenAmount: '7', feesClaimableFundingFeeShortTokenAmount: '3',
};

test('GMTrade owner pages reject cross-owner rows and preserve exact event values', async () => {
  const { gmtradeOwnerPage } = await import('../extension/gmtrade.js');
  const record = ownerRecord;
  const load = (rows, extra = {}) => gmtradeOwnerPage(program, { ...extra, fetcher: async (url, init) => {
    assert.equal(new URL(url).hostname, 'gmx-solana-sqd.squids.live');
    assert.equal(init.credentials, 'omit');
    assert.equal(JSON.parse(init.body).variables.owner, program);
    return Response.json({ data: { tradeEvents: rows } });
  } });
  const page = await load([record]);
  assert.equal(page.next, null);
  assert.equal(page.events[0].continuous, false);
  assert.equal(page.events[0].pnl, '-1.00000000000000000001');
  assert.equal(page.events[0].fees.order.valueUsd, '0.00035');
  const sol = (await load([{ ...record, marketToken: '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc' }])).events[0];
  assert.equal(sol.symbol, 'SOL');
  assert.equal(sol.marketName, 'SOL/USD [USDC-USDC]');
  assert.equal(sol.quantitySol, '2');
  assert.equal(sol.executionUsd, '108');
  assert.equal(page.events[0].symbol, undefined);
  await assert.rejects(load([{ ...record, user: position }]), /口座/);
  await assert.rejects(load([{ ...record, ts: 'now' }]), /時刻/);
  await assert.rejects(load([{ ...record, ts: '2026-02-30T12:00:00Z' }]), /時刻/);
  await assert.rejects(load([record, record]), /取得順/);
});

test('GMTrade recent closes skip later pages and preserve expanded matches when spot coverage changes', async t => {
  const time = Date.UTC(2026, 9, 15), bar = 300000;
  const spot = Array.from({ length: 13 }, (_, i) => ({
    time: time + (i - 13) * bar, open: 50, high: 51, low: 50, close: 51, volume: 20,
  }));
  const { container, refresh } = mountGmtrade(t, { spot, selection: { cutoff: time + bar, side: 'long' } });
  const record = (slot, when) => ({
    ...ownerRecord, marketToken: '6UU9sF5fryafHDYPcmVcV7ucfnYs6iMVcvb8p7SBQgTc',
    slot: String(slot), id: String(slot).padStart(12, '0') + '-Abcde-000001-000000-000001',
    ts: new Date(when).toISOString(),
  });
  const later = Array.from({ length: 100 }, (_, i) => record(615 - i, time + 2 * bar));
  const open = {
    ...record(514, time), flags: '5', tradeId: '2', beforeTradeId: '0', afterTradeId: '2',
    beforeSizeInTokens: '0', afterSizeInTokens: ownerRecord.beforeSizeInTokens,
    beforeSizeInUsd: '0', afterSizeInUsd: ownerRecord.beforeSizeInUsd,
  };
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json({
    data: { tradeEvents: calls++ === 0 ? later : [record(515, time + bar), open] },
  }));
  const [, , controls, , , rows, status] = container.children;
  const [, field, load] = controls.children;
  field.children[1].value = program;
  await load.onclick();
  assert.equal(calls, 2);
  assert.match(status.textContent, /比較基準の現物足または出来高が不足/);
  assert.equal(rows.children.length, 0);
  const complete = [...spot, { ...spot[0], time }];
  refresh(complete);
  assert.match(status.textContent, /一致 1件。.*純損益集計を保留/);
  assert.equal(rows.children.length, 1);
  const [position] = rows.children;
  position.open = true;
  refresh([...complete]);
  assert.equal(rows.children[0], position);
  assert.ok(position.open);
});
