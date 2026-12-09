import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  loadBulkPositions,
  loadPacificaHistory,
  loadJupiterTrades,
  loadJupiterPositionReview,
  loadPhoenixPositions,
} from '../extension/account.js';
import { parseHistory, reconstructPositions } from '../extension/review.js';

const account = '11111111111111111111111111111111';
test('Phoenix requires matching uninitialized authority and PDA before a missing user can show zero closes', async () => {
  const state = {authority:account, traderPdaIndex:2, slot:123, slotIndex:0,
    snapshot:{version:1,capabilities:{state:'uninitialized'},subaccounts:[]}};
  const read = (data, message='User not found') => loadPhoenixPositions(account,2,{fetcher:async url =>
    url.pathname.includes('/positions') ? Response.json({error:message},{status:404}) : Response.json(data)});
  assert.deepEqual(await read(state), []);
  await assert.rejects(read({...state, traderPdaIndex:1}));
  await assert.rejects(read({...state,snapshot:{...state.snapshot,capabilities:{state:'active'}}}), /404/);
  await assert.rejects(read(state,'Not Found'), /404/);
});
const t = 1796500000000;
const fill = (id, side, amount, price) => ({
  history_id: id,
  symbol: 'SOL',
  side,
  amount,
  price,
  fee: '0.10',
  created_at: t + id,
});
const funding = {
  history_id: 99,
  symbol: 'SOL',
  side: 'bid',
  amount: '1',
  payout: '-0.2',
  created_at: t + 2,
};
const page = (data, next = null) => ({ success: true, data, has_more: next !== null, next_cursor: next });
function mockPacifica({
  trades, payments = [page([])], snapshots = [[], []],
  markets = [{ symbol: 'SOL', instrument_type: 'perpetual' }, { symbol: 'SOL-USDC', instrument_type: 'spot' }],
}) {
  return async (url, init) => {
    assert.equal(init.credentials, 'omit');
    assert.equal(url.origin, 'https://api.pacifica.fi');
    if (url.pathname.endsWith('/info')) {
      assert.equal(url.searchParams.size, 0);
      return Response.json({ success: true, data: markets });
    }
    assert.equal(url.searchParams.get('account'), account);
    if (url.pathname.endsWith('/positions')) return Response.json({ success: true, data: snapshots.shift() });
    const values = url.pathname.endsWith('/trades/history') ? trades : payments;
    return Response.json(values.shift());
  };
}

test('Pacifica reads all cursor pages and reconciles fee and funding signs', async () => {
  const newest = fill(3, 'close_long', '1', '120');
  const oldest = fill(1, 'open_long', '1', '100');
  const fetcher = mockPacifica({
    trades: [page([newest], 'next'), page([oldest])],
    payments: [page([funding])],
  });
  const history = await loadPacificaHistory(account, { fetcher });
  const { closed } = reconstructPositions(parseHistory(history));
  assert.equal(closed.length, 1);
  assert.equal(closed[0].netExact, '19.6');
});

test('Pacifica imports only perpetual fills, including when an intermediate page contains only spot', async () => {
  const spot = (id, side) => ({ ...fill(id, side, '2', '60'), symbol: 'SOL-USDC', spot_fee: null });
  const trades = [
    page([fill(4, 'close_long', '1', '110')], 'A'),
    page([spot(3, 'open_short'), spot(2, 'open_long')], 'B'),
    page([fill(1, 'open_long', '1', '100')]),
  ];
  const history = await loadPacificaHistory(account, { fetcher: mockPacifica({ trades }) });
  assert.deepEqual(history.events.map((event) => event.symbol), ['SOL', 'SOL']);
  assert.equal(reconstructPositions(parseHistory(history)).closed[0].netExact, '9.8');
  const unknown = [{ ...fill(1, 'open_long', '1', '10'), symbol: 'UNKNOWN' }];
  await assert.rejects(loadPacificaHistory(account, { fetcher: mockPacifica({ trades: [page(unknown)] }) }), /市場種別/);
});

test('incomplete Pacifica history and malformed pagination cannot become a flat ledger', async () => {
  const read = (trades) => loadPacificaHistory(account, { fetcher: mockPacifica({ trades }) });
  await assert.rejects(read([page([fill(1, 'close_short', '2', '1')])]), /ゼロ/);
  await assert.rejects(read([page([fill(1, 'open_short', '2', '1')])]), /現在の建玉/);
  await assert.rejects(read([{ success: true, data: [], has_more: true, next_cursor: null }]), /ページ/);
  await assert.rejects(
    read([page([fill(1, 'open_short', '2', '1')], 'A'), page([fill(2, 'open_short', '2', '1')], 'A')]),
    /ページ/
  );
  await assert.rejects(read([page([{ ...fill(1, 'open_short', '2', '1'), fee: null }])]), /手数料/);
});

test('Pacifica rejects changing account balances and ambiguous funding timestamps', async () => {
  const open = fill(1, 'open_long', '1', '100');
  const position = { symbol: 'SOL', side: 'bid', amount: '1', updated_at: t };
  await assert.rejects(
    loadPacificaHistory(account, {
      fetcher: mockPacifica({
        trades: [page([open])],
        snapshots: [[], [position]],
      }),
    }),
    /取得中/
  );
  await assert.rejects(
    loadPacificaHistory(account, {
      fetcher: mockPacifica({
        trades: [page([open])],
        payments: [page([{ ...funding, created_at: t + 1 }])],
        snapshots: [[position], [position]],
      }),
    }),
    /同時刻/
  );
});

const bulkRow = {
  owner: account,
  symbol: 'SOL-USD',
  realizedPnl: '2',
  fees: '0.04',
  funding: '-0.1',
  avgOpenPrice: 100,
  avgClosePrice: 102,
  openTime: '1796500000000000000',
  closeTime: '1796500001000000000',
  closeSlot: 3,
  sequence: 1,
  closeReason: 'normal',
};
const bulkPage = (data, nextCursor = null) => ({
  data,
  page: {
    nextCursor,
    hasMore: nextCursor !== null,
    coverage: 'complete',
    minAvailableSlot: 1,
    startSlot: 1,
    endSlot: 5,
    asOfSlot: 5,
  },
});
test('Pacifica fills and BULK settlements retain JSON literals just below a half-cent', async () => {
  const literal = (payload) => new Response(JSON.stringify(payload).replace('"exact"', '101.004999999999999999'));
  const trades = [fill(1, 'open_long', 1, 100), fill(2, 'close_long', 1, 'exact')];
  const api = mockPacifica({ trades: [] });
  const history = await loadPacificaHistory(account, {
    fetcher: (url, init) => url.pathname.endsWith('/trades/history') ? literal(page(trades)) : api(url, init),
  });
  assert.equal(reconstructPositions(parseHistory(history)).closed[0].netExact, '0.804999999999999999');
  const response = await loadBulkPositions(account, {
    fetcher: async () => literal(bulkPage([{ ...bulkRow, realizedPnl: 'exact' }])),
  });
  assert.equal(response.positions[0].realized, '101.004999999999999999');
});
function mockBulk(responses, requests = []) {
  return async (url, init) => {
    assert.equal(url, 'https://mainnet-api1.bulk.trade/api/v1/account');
    assert.equal(init.method, 'POST');
    const query = JSON.parse(init.body);
    assert.equal(query.type, 'positions');
    assert.equal(query.user, account);
    requests.push(query);
    return Response.json(responses.shift());
  };
}

test('BULK fetches native closed positions across a stable slot window and retains provenance', async () => {
  const requests = [];
  const data = await loadBulkPositions(account, {
    fetcher: mockBulk(
      [
        bulkPage([bulkRow], 'next'),
        bulkPage([{ ...bulkRow, sequence: 0, closeTime: '1796500000001000000' }]),
      ],
      requests
    ),
  });
  assert.equal(requests[1].cursor, 'next');
  assert.equal(data.coverage, 'complete');
  assert.equal(data.positions.length, 2);
  assert.equal(data.positions[0].closedAt, t + 1000);
  assert.equal(data.positions[0].realized, '2');
  assert.equal(data.positions[0].funding, '-0.1');
});

test('BULK rejects inconsistent coverage, unexpected owner and repeated settlement rows', async () => {
  const read = (responses) => loadBulkPositions(account, { fetcher: mockBulk(responses) });
  await assert.rejects(read([bulkPage([{ ...bulkRow, owner: 'someone else' }])]), /異なる口座/);
  await assert.rejects(read([bulkPage([bulkRow, bulkRow])]), /重複/);
  const incomplete = bulkPage([bulkRow]);
  incomplete.page.minAvailableSlot = 2;
  await assert.rejects(read([incomplete]), /履歴期間/);
  assert.equal((await read([[{ positions: bulkRow }]])).coverage, 'unknown');
});

test('address validation occurs before network access', async () => {
  const fetcher = () => assert.fail('unexpected network');
  for (const address of ['secret key', '1'.repeat(44), 'a'.repeat(32)]) {
    await assert.rejects(loadPacificaHistory(address, { fetcher }), /32バイト/);
    await assert.rejects(loadBulkPositions(address, { fetcher }), /32バイト/);
  }
});

const jupiter = {
  txHash: 'txhash1',
  positionPubkey: 'position',
  owner: account,
  side: 'long',
  action: 'Decrease',
  mint: 'So11111111111111111111111111111111111111112',
  createdTime: t / 1000,
  size: '100',
  price: '101',
  pnl: null,
  fee: '0.10',
  borrowFee: '0.1',
};
test('Jupiter rejects malformed amounts, identifiers and timestamps before matching closes', async () => {
  const snapshot = { positionPubkey: jupiter.positionPubkey, assetMint: jupiter.mint, asset: 'SOL',
    side: 'long', sizeUsd: '0', createdTime: t / 1000 - 1, updatedTime: t / 1000 };
  const trades = [{ ...jupiter, txHash: 'open', action: 'Increase', createdTime: snapshot.createdTime },
    { ...jupiter, pnl: '1' }];
  const read = (patch, position = {}) => loadJupiterPositionReview(account, {
    now: t + 1000,
    fetcher(url) {
      const dataList = url.pathname === '/v2/trades' ? [trades[0], { ...trades[1], ...patch }] : [{ ...snapshot, ...position }];
      return Response.json({ dataList, count: dataList.length });
    },
  });
  assert.equal((await read({})).positions[0].verified, true);
  for (const patch of [{ size: ['100'] }, { fee: [0.1] }, { createdTime: [t / 1000] },
    { createdTime: t / 1000 + 0.5 }, { txHash: ' ' }, { positionPubkey: 'position ' }])
    await assert.rejects(read(patch));
  for (const position of [{ updatedTime: [t / 1000] }, { createdTime: t / 1000 - 0.5 },
    { positionPubkey: ' ' }, { assetMint: [jupiter.mint] }]) {
    const review = await read({}, position);
    assert.ok(review.warning);
    assert.equal(review.positions.some(p => p.verified), false);
  }
});

test('Jupiter reads every page for a fixed cutoff and preserves nullable PnL', async () => {
  const fetcher = async (url) => {
    assert.equal(url.searchParams.get('createdAtBefore'), String(t / 1000));
    const i = +url.searchParams.get('start');
    return Response.json({ count: 2, dataList: [{ ...jupiter, txHash: 'tx' + i }] });
  };
  const rows = await loadJupiterTrades(account, { fetcher, now: t });
  assert.equal(rows.length, 2);
  assert.match(rows[0].title, /SOL ロング減少/);
  assert.match(rows[0].lines[0], /未計上/);
  await assert.rejects(
    loadJupiterTrades(account, { fetcher: () => Response.json({ count: 2, dataList: [] }) }),
    /欠損/
  );
});

test('Jupiter distinguishes trades from collateral-only rows and preserves deposit/withdrawal direction', async () => {
  const data = [
    { ...jupiter, collateralUsdDelta: '-3.50' },
    { ...jupiter, txHash: 'deposit', size: '0', collateralUsdDelta: '-5.61', action: 'Increase' },
    { ...jupiter, txHash: 'withdraw', size: '0.00', collateralUsdDelta: '1.14' },
    { ...jupiter, txHash: 'no-delta', size: '0.00', collateralUsdDelta: '0.00' },
  ];
  const rows = await loadJupiterTrades(account, {
    fetcher: () => Response.json({ count: data.length, dataList: data }),
  });
  assert.deepEqual(rows.map((r) => r.kind), ['fill', 'collateral', 'collateral', 'unclassified']);
  assert.equal(rows[1].lines[0], '担保追加 $5.61');
  assert.equal(rows[2].lines[0], '担保引出 $1.14');
  assert.doesNotMatch(rows[1].lines.join(' '), /約定価格/);
});

const phoenix = {
  positionId: 'p',
  userPubkey: account,
  traderPdaIndex: 0,
  subaccountIndex: 1,
  marketSymbol: 'SOL',
  side: 'short',
  status: 'closed',
  complete: false,
  openedAt: new Date(t).toISOString(),
  closedAt: new Date(t + 360000).toISOString(),
  avgEntryPrice: '105',
  avgExitPrice: '100',
  fees: '0.4',
  realizedPnl: '5',
  fundingPayment: '-0.5',
  netPnl: '4.1',
};
test('Phoenix reports position completeness and validates PDA and wallet', async () => {
  const response = (data) => Response.json({ hasMore: false, nextCursor: null, data });
  const [p] = await loadPhoenixPositions(account, 0, {
    fetcher: (url) => {
      assert.equal(url.searchParams.get('status'), 'closed');
      assert.equal(url.searchParams.get('traderPdaIndex'), '0');
      return response([phoenix]);
    },
  });
  assert.match(p.title, /一部履歴の純損益 \$4.1/);
  await assert.rejects(
    loadPhoenixPositions(account, 0, { fetcher: () => response([{ ...phoenix, traderPdaIndex: 1 }]) }),
    /照合/
  );
});
