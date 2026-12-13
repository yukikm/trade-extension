import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardService } from '../extension/guard-evidence.js';

const account = '11111111111111111111111111111111';
const at = Date.UTC(2026, 11, 8, 13, 10);
const config = { account, timeZone: 'UTC', lossThreshold: '1', cooldownMs: 60000 };
const readHistory = async () => ({ closes: [{ time: at - 2000, pnl: '-1' }], closesComplete: true });
test('unverified pool identifiers cannot trigger a private guard read', async () => {
  let reads = 0;
  const lookup = createGuardService({ readHistory: async () => { reads++; return readHistory(); } });
  for (const venue of ['gmtrade','jupiter'])
    await assert.rejects(lookup(venue, { ...config, symbol:'HYPE' }));
  assert.equal(reads, 0);
});
test('guard caches one scope but samples current position on every read, expires during a delayed response', async () => {
  let now = at;
  const histories = [],
    positions = [];
  const lookup = createGuardService({
    clock: () => now,
    readHistory: async (...args) => {
      histories.push(args.slice(0, 4));
      return readHistory();
    },
    readPosition: async (...args) => {
      positions.push(args.slice(3));
      now += 3000;
      return '1';
    },
  });
  const a = await lookup('phoenix', config);
  assert.equal(a.rules[0].status, 'active');
  assert.deepEqual([a.validUntil,a.freshness.latencyMs,a.freshness.reason], [0,3000,'unmeasured_policy']);
  const b = await lookup('phoenix', config);
  assert.deepEqual([b.validUntil,b.freshness.latencyMs,b.freshness.historyReceivedAt], [0,3000,at]);
  await lookup('phoenix', { ...config, subaccount: 3 });
  assert.equal(histories.length, 2);
  assert.deepEqual(positions, [
    [0, 0, 'SOL'],
    [0, 0, 'SOL'],
    [0, 3, 'SOL'],
  ]);
  now += 31000;
  await lookup('phoenix', config);
  assert.equal(histories.length, 3);
  await assert.rejects(lookup('phoenix', { ...config, cooldownMs: 1 }));
});
test('guard history stays account-wide while current position and lot precision follow the order market', async () => {
  const markets = ['SOL','BTC','ETH','DOGE','1000PEPE'], sizes = [2, -0.003, 0.05, 2, 100];
  const amounts = markets.map((symbol,i) => ({symbol, size:sizes[i], price:100}));
  for (const venue of ['bulk','phoenix','pacifica']) {
    let histories = 0;
    const lookup = createGuardService({clock:() => at, readHistory:async () => { histories++; return readHistory(); },
      fetcher: async url => {
        if (venue === 'bulk') return Response.json([{ fullAccount:{owner:account,kind:'MasterEOA',openOrders:[],
          positions:amounts.map(p => ({...p, symbol:p.symbol+'-USD'}))} }]);
        if (venue === 'pacifica') return Response.json({success:true, data:String(url).includes('/orders?') ? [] :
          amounts.map(p => ({symbol:p.symbol, side:p.size > 0 ? 'bid' : 'ask', amount:String(Math.abs(p.size))}))});
        if (String(url).includes('exchange/markets')) return Response.json(markets.map((symbol,i) =>
          ({symbol,marketStatus:'active',baseLotsDecimals:i + 2})));
        return Response.json({authority:account,traderPdaIndex:0,slot:1,slotIndex:0,
          snapshot:{version:1,capabilities:{state:'active'},subaccounts:[{subaccountIndex:0, orders:[],splines:[],triggers:[],
            positions:amounts.map((p,i) => ({
              symbol:p.symbol, basePositionLots:String(p.size * 10 ** (i+2)), basePositionUnits:String(p.size),
              takeProfitTriggers:[],stopLossTriggers:[],conditionalTakeProfitTriggers:[],conditionalStopLossTriggers:[],
            }))}]}});
      }});
    for (const [i,symbol] of markets.entries()) {
      const result = await lookup(venue, {...config,symbol});
      assert.equal(result.symbol,symbol);
      assert.equal(result.position,String(sizes[i]));
    }
    amounts[1].symbol = 'btc';
    assert.equal((await lookup(venue,{...config,symbol:'BTC'})).position,null);
    amounts[1].symbol = 'BTC';
    await assert.rejects(lookup(venue, {...config,symbol:'DOGE-USD'}));
    assert.equal(histories,1);
  }
});
test('Phoenix current size needs own PDA, active subaccount, exact SOL lots and no pending changes', async () => {
  const base = {
    symbol: 'SOL',
    basePositionLots: '-143',
    basePositionUnits: '-1.43',
    takeProfitTriggers: [],
    stopLossTriggers: [],
    conditionalTakeProfitTriggers: [],
    conditionalStopLossTriggers: [],
  };
  const sub = { subaccountIndex: 3, positions: [base], orders: [], splines: [], triggers: [] };
  const state = {
    authority: account,
    traderPdaIndex: 7,
    slot: 123,
    slotIndex: 0,
    snapshot: { version: 1, capabilities: { state: 'active' }, subaccounts: [sub] },
  };
  const lookup = createGuardService({
    clock: () => at,
    readHistory,
    fetcher: async (url) =>
      Response.json(
        String(url).includes('exchange/markets')
          ? [{ symbol: 'SOL', marketStatus: 'active', baseLotsDecimals: 2 }]
          : state
      ),
  });
  const query = { ...config, pdaIndex: 7, subaccount: 3 };
  assert.equal((await lookup('phoenix', query)).position, '-1.43');
  assert.equal((await lookup('phoenix', { ...query, subaccount: 0 })).position, null);
  base.basePositionUnits = '0';
  assert.equal((await lookup('phoenix', query)).position, null);
  sub.positions = [];
  state.slot++;
  assert.equal((await lookup('phoenix', query)).position, '0');
  sub.orders = [{}];
  assert.equal((await lookup('phoenix', query)).position, null);
});
test('an order invalidates in-flight observations and cached history only for its account scope', async () => {
  let histories = 0, release;
  const lookup = createGuardService({
    clock: () => at,
    readHistory: async () => { histories++; return readHistory(); },
    readPosition: async (_venue, _account, _fetch, _pda, sub) => {
      if (sub === 3 && !release) await new Promise(resolve => { release = resolve; });
      return '0';
    },
  });
  const selected = {...config, subaccount:3};
  const before = lookup('phoenix', selected);
  await lookup('phoenix', config);
  lookup.invalidate('phoenix', selected);
  release();
  assert.equal((await before).validUntil, 0);
  await lookup('phoenix', config);
  const refreshed = await lookup('phoenix', selected);
  assert.equal(histories, 3);
  assert.equal(lookup.deliveryIsCurrent(refreshed), true);
  assert.equal(refreshed.validUntil, 0);
});

test('BULK and Pacifica never infer a flat account from a partial position or order response', async () => {
  for (const venue of ['bulk', 'pacifica']) {
    const payload = venue === 'bulk' ? [{fullAccount:{kind:'MasterEOA', owner:account, positions:[], openOrders:[]}}]
      : {success:true, data:[]};
    for (const path of venue === 'bulk' ? [''] : ['positions', 'orders']) {
      let partial;
      const lookup = createGuardService({clock:() => at, readHistory, fetcher: async url =>
        Response.json(payload, String(url).includes(path) ? partial : undefined)});
      assert.equal((await lookup(venue, config)).position, '0');
      for (partial of [{status:206}, {headers:{'Content-Range':'items 0-1/3'}}])
        assert.equal((await lookup(venue, config)).position, null, venue + ' ' + path);
    }
  }
});

test('Phoenix never treats a partial snapshot, ambiguous SOL row or partial market list as a verified position', async () => {
  const sol = {symbol:'SOL', basePositionLots:'-100', takeProfitTriggers:[], stopLossTriggers:[],
    conditionalTakeProfitTriggers:[], conditionalStopLossTriggers:[]};
  const sub = {subaccountIndex:0, positions:[], orders:[], splines:[], triggers:[]};
  const state = {authority:account, traderPdaIndex:0, slot:1, slotIndex:0,
    snapshot:{version:1, capabilities:{state:'active'}, subaccounts:[sub]}};
  const markets = [{symbol:'SOL', marketStatus:'active', baseLotsDecimals:2}];
  let stateOptions, marketOptions;
  const lookup = createGuardService({clock:() => at, readHistory, fetcher: async url =>
    String(url).includes('exchange/markets') ? Response.json(markets, marketOptions) : Response.json(state, stateOptions)});
  const position = async () => (await lookup('phoenix', config)).position;
  for (const options of [{status:206}, {headers:{'Content-Range':'items 0-1/3'}}]) {
    sub.positions = [];
    stateOptions = options;
    assert.equal(await position(), null);
    stateOptions = undefined;
    sub.positions = [sol];
    marketOptions = options;
    assert.equal(await position(), null);
    marketOptions = undefined;
    assert.equal(await position(), '-1');
  }
  for (const patch of [{symbol:'SOL '}, {symbol:'sol'}, {symbol:''}, {subaccountIndex:1}, {traderPdaIndex:1}]) {
    sub.positions = [{...sol, ...patch}];
    assert.equal(await position(), null);
  }
});
test('Pacifica accepts the public positions envelope and rejects an in-flight position change', async () => {
  let second = false;
  let unstable = false;
  const lookup = createGuardService({
    clock: () => at,
    readHistory,
    fetcher: async (url) => {
      let data = [];
      if (new URL(url).pathname.endsWith('/positions')) {
        data = [{ symbol: 'SOL', side: 'ask', amount: unstable && second ? '2' : '1', updated_at: at }];
        second = !second;
      }
      return Response.json({ success: true, data, error: null, code: null });
    },
  });
  assert.equal((await lookup('pacifica', config)).position, '-1');
  unstable = true;
  assert.equal((await lookup('pacifica', config)).position, null);
});

test('Pacifica retains exact BTC size for close vs. reversal and rejects unfinished snapshot pages', async () => {
  let continuation, change = false, reads = 0;
  const lookup = createGuardService({clock:() => at, readHistory, fetcher: async url => {
    const orders = new URL(url).pathname.endsWith('/orders');
    const more = continuation === (orders ? 'orders' : 'positions');
    if (orders) return Response.json({success:true, data:[], has_more:more});
    const size = change && ++reads === 2 ? '1' : '1.000000000000000001';
    return new Response(`{"success":true,"next_cursor":${more ? '"next"' : 'null'},
      "data":[{"symbol":"BTC","side":"bid","amount":${size},"updated_at":${at}}]}`);
  }});
  const position = async () => (await lookup('pacifica', {...config, symbol:'BTC'})).position;
  assert.equal(await position(), '1.000000000000000001');
  for (continuation of ['orders','positions']) assert.equal(await position(), null);
  continuation = null;
  change = true;
  assert.equal(await position(), null);
});

test('Phoenix history refresh retains chain order while account erasure removes it, including pending reads', async () => {
  let slot = 200, release, started;
  const wait = new Promise(resolve=>{started=resolve;});
  const lookup = createGuardService({clock:()=>at,readHistory,readPosition:async()=>{
    const version = {slot,slotIndex:0,position:'3',orderLot:{step:'1'}};
    if (slot === 201) { started(); await new Promise(resolve=>{release=resolve;}); }
    return version;
  }});
  const check = () => lookup('phoenix',config);
  assert.equal((await check()).position,'3');
  lookup.invalidateAccount('phoenix',account,{forgetPosition:false});
  slot = 199;
  assert.equal((await check()).position,null);
  slot = 201;
  const inFlight = check();
  await wait;
  lookup.invalidateAccount('phoenix',account);
  release();
  assert.equal((await inFlight).position,null);
  slot = 198;
  assert.equal((await check()).position,'3');
});

test('a newer Phoenix account PDA coordinate fences every market and subaccount independently of the selected leg', async () => {
  let slot = 100, index = 1;
  const lookup = createGuardService({clock:()=>at,readHistory,readPosition:async(_venue,_owner,_fetch,_pda,_sub,symbol)=>({
    slot,slotIndex:index,position:symbol === 'SOL' ? '1' : '3',orderLot:{step:'1'},
  })});
  const read = (symbol,pdaIndex=0,subaccount=0) => lookup('phoenix',{...config,symbol,pdaIndex,subaccount});
  const btc = await read('BTC');
  slot = 101;index = 0;
  const sol = await read('SOL');
  assert.equal(lookup.positionIsCurrent(btc),false);
  assert.equal(lookup.positionIsCurrent(sol),true);
  slot = 100;index = 9;
  assert.equal((await read('BTC')).position,null);
  assert.equal((await read('BTC',0,1)).position,null);
  assert.equal((await read('BTC',1)).position,'3');
  slot = 101;index = 0;
  assert.equal((await read('BTC')).position,'3');
});


test('Phoenix PDA witness covers other subaccounts and triggers while ignoring leg order and numeric formatting', async () => {
  const { phoenixStateDigest } = await import('../extension/phoenix-guard-clock.js');
  const sol = {symbol:'SOL',basePositionLots:'1',basePositionUnits:'1.0',takeProfitTriggers:[]};
  const btc = {symbol:'BTC',basePositionLots:'2',basePositionUnits:'0.02',takeProfitTriggers:[]};
  const sub = {subaccountIndex:1,positions:[sol,btc],orders:[],splines:[],triggers:[]};
  const state = {capabilities:{state:'active'},subaccounts:[{subaccountIndex:0,positions:[]},sub]};
  const original = await phoenixStateDigest(state,0);
  state.subaccounts.reverse();
  sub.positions.reverse();
  Object.assign(sol,{traderPdaIndex:0,subaccountIndex:1,basePositionUnits:'1.000'});
  assert.equal(await phoenixStateDigest(state,0),original);
  btc.basePositionLots = '3';
  assert.notEqual(await phoenixStateDigest(state,0),original);
  btc.basePositionLots = '2';
  btc.takeProfitTriggers.push({});
  assert.notEqual(await phoenixStateDigest(state,0),original);
  btc.takeProfitTriggers = [];
  sub.orders.push({});
  assert.notEqual(await phoenixStateDigest(state,0),original);
});
