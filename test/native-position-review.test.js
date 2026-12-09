import test from 'node:test';
import assert from 'node:assert/strict';
import { nativeSolEntry, nativeScope, phoenixReplayPosition } from '../extension/native-position-review.js';
import { loadExitDay } from '../extension/market.js';
import { replayExit } from '../extension/exit-replay.js';

const bar = 300_000, t = Date.UTC(2026, 10, 11);
const key = (slot) => ({slot,slotIndex:0,eventIndex:1});
const p = {symbol:'SOL', complete:true, openedAt:t, closedAt:t+240000, side:'short',
  entrySize:'3', exitSize:'3', openKey:key(1), closeKey:key(4), net:'-2', totalFees:'0.14'};
const trades = [
  ['open','2','100','-2','0.10'], ['increase','1','99','-3','-0.01'],
  ['reduce','2','100.5','-1','0.03'], ['close','1','100','0','0.02'],
].map(([action,quantity,price,sizeAfter,fee],i) =>
  ({action,quantity,price,sizeAfter,fee,...key(i+1),time:i === 3 ? p.closedAt : t+i*1000}));

test('native spot review requires Jupiter native opening time and SOL mint, or a complete Phoenix SOL position', () => {
  const jup = {...p,mint:'So11111111111111111111111111111111111111112',verifiedOpening:true};
  assert.equal(nativeSolEntry('jupiter',jup),true);
  assert.equal(nativeSolEntry('jupiter',{...jup,mint:'SOL'}),false);
  assert.equal(nativeSolEntry('jupiter',{...jup,verifiedOpening:false}),false);
  assert.equal(nativeSolEntry('phoenix',{...p,complete:false}),false);
  assert.equal(nativeSolEntry('phoenix',{...p,symbol:'JitoSOL'}),false);
});

test('Phoenix exit replay reconciles exact base sizes, short residuals, signed fees and both action keys', async () => {
  const {position} = phoenixReplayPosition(p,[...trades].reverse());
  assert.equal(position.events.length,2);
  const exitTime = t+3*bar, now = t+5*86400000;
  const perp = await loadExitDay('phoenix','SOL',exitTime,{now,fetcher:async(href, options)=>{
    const u = new URL(href), from = Number(u.searchParams.get('from')), to = Number(u.searchParams.get('to'));
    assert.equal(u.pathname,'/v1/candles_v2/SOL');
    assert.equal(from,t);
    assert.equal(to,t+86400000);
    assert.equal(options.credentials,'omit');
    return Response.json({symbol:'SOL',timeframe:'5m',from,to,bars:[
      {time:exitTime,isFinal:true,open:90,high:91,low:88,close:89,volume:2,tradeCount:2},
    ]});
  }});
  const result = replayExit({position,perp,venue:'phoenix',holdMinutes:15,asOf:now});
  assert.equal(result.status,'reference');
  assert.equal(result.quantity,3);
  assert.equal(result.entryFees,0.09);
  for (const changed of [{closedAt:t},{openKey:key(3)},{symbol:'ETH'},{entrySize:'4'},{totalFees:'0.15'},{side:'long'}])
    assert.ok(phoenixReplayPosition({...p,...changed},trades).reason);
  for (const bad of [[...trades,trades[1]],trades.slice(1),trades.map((r,i)=>i===2?{...r,sizeAfter:'-2'}:r)])
    assert.ok(phoenixReplayPosition(p,bad).reason);
});


test('native selected-candle scope excludes later closes, wrong side and unverified or unobserved spot regimes', () => {
  const ref = {move:1,volumeRatio:1};
  const selected = {cutoff:p.closedAt,side:'short',reference:ref};
  const closed = [
    {...p,closedAt:p.closedAt+1},
    {...p,complete:false},
    {...p,side:'long'},
    {...p,move:-1},
    {...p,missing:true},
    {...p,volumeRatio:0.99},
    p,
  ];
  const getContext = (row) => row.missing ? null : {move:row.move??1,volumeRatio:row.volumeRatio??2};
  const scope = nativeScope('phoenix',closed,true,selected,getContext);
  assert.equal(scope.scoped.length,6);
  assert.equal(scope.eligible.length,4);
  assert.deepEqual(scope.shown,[p]);
  const gm = [{...p,closed:false,lastAt:t},{...p,closed:true,lastAt:p.closedAt}];
  assert.deepEqual(nativeScope('gmtrade',gm,true,selected,getContext).shown,[gm[1]]);
  assert.equal(nativeScope('phoenix',closed,true,{...selected,reference:null},getContext).shown.length,0);
});
