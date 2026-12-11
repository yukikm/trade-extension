import test from 'node:test';
import assert from 'node:assert/strict';
import { createGuardService } from '../extension/guard-evidence.js';
import { gmtradeOwnerPage, gmtradePositions } from '../extension/gmtrade.js';
import { nativeEntryPlan } from '../extension/native-plan.js';
import { account, guardFixtures } from './venue-guard-fixtures.js';
const now = Date.UTC(2026, 11, 10, 6, 0, 0);
const config = {account, pdaIndex:0, subaccount:0, timeZone:'UTC', lossThreshold:'2.2', cooldownMs:60000};
function fixture() {
  const data = guardFixtures(now);
  let clock = now;
  const lookup = createGuardService({clock:() => clock, fetcher:async (url, options) => {
    assert.equal(options.credentials, 'omit');
    const {hostname, pathname} = new URL(url);
    if (hostname === 'gmx-solana-sqd.squids.live') {
      assert.equal(JSON.parse(options.body).variables.owner, account);
      return Response.json({data:{tradeEvents:data.tradeEvents}});
    }
    assert.equal(hostname, 'perp-api.phoenix.trade');
    if (pathname.includes('/trader/state/')) return Response.json(data.state);
    return Response.json({ data:pathname.endsWith('/trades') ? data.fills : [data.summary], nextCursor:null, hasMore:false });
  }});
  return {data, advance: () => { clock += 5000; }, check:async (venue, patch) => (await lookup(venue,{...config,...patch})).rules[0]};
}
for (const venue of ['phoenix','gmtrade']) {
  test(venue + ' uses opt-in final-close daily P&L, independently of cooldowns and prior day fills', async () => {
    const {data,check} = fixture();
    const daily = {dailyLimit:'2.2', dailyBasis:'closed-positions', lossThreshold:''};
    // All costs on a lifecycle belong to its final close, even if opened yesterday.
    data.tradeEvents[1].ts = data.summary.openedAt = data.fills[0].timestamp = new Date(now-86400000).toISOString();
    assert.equal((await check(venue)).status,'active');
    assert.deepEqual(await check(venue, daily), {
      label:'当日決済分の損失上限', status:'active', time:data.closed, until:Date.UTC(2026,11,11),
    });
    assert.equal((await check(venue,{...daily,dailyLimit:'2.200000000000000001'})).status,'inactive');
    assert.equal((await check(venue,{...daily,timeZone:'America/Chicago'})).status,'inactive');
    assert.equal((await check(venue,{...daily,timeZone:'Asia/Tokyo'})).until,Date.UTC(2026,11,10,15));
  });
  test(venue + ' incomplete and future settlements cannot activate the daily rule', async () => {
    for (const scenario of ['partial','future']) {
      const {data,check} = fixture();
      if (scenario === 'partial') {
        data.tradeEvents.pop();
        data.fills.pop();
      } else {
        data.tradeEvents[0].ts = data.summary.closedAt = data.fills[1].timestamp = new Date(now + 1000).toISOString();
      }
      assert.equal((await check(venue,{dailyLimit:'1',dailyBasis:'closed-positions'})).status,'unknown');
    }
  });
  test(venue + ' cooldown requires confirmed fees, close time and a supported scope', async () => {
    const {data, check} = fixture();
    assert.deepEqual(await check(venue), {label:'損失決済後の待機', status:'active', time:data.closed, until:data.closed+60000});
    assert.equal((await check(venue,{lossThreshold:'2.200000000000000001'})).status,'inactive');
    await assert.rejects(check(venue,{dailyLimit:'1'}));
    if (venue === 'phoenix') assert.equal((await check(venue,{subaccount:1})).status,'inactive');
    else await assert.rejects(check(venue,{subaccount:1}));
  });
  test(venue + ' future-dated closes cannot trigger a pause from cached history', async () => {
    const {data, check, advance} = fixture();
    const future = new Date(now + 2000).toISOString();
    data.tradeEvents[0].ts = data.summary.closedAt = data.fills[1].timestamp = future;
    assert.equal((await check(venue)).status,'unknown');
    advance();
    assert.equal((await check(venue)).status,'unknown');
  });
  test(venue + ' native entry recording rejects non-SOL quantities and unrelated scopes', () => {
    const action = {...config, clickedAt:now, eventId:crypto.randomUUID(), value:1, rawQuantity:'1', unit:'SOL',
      side:'long', purpose:venue === 'phoenix' ? 'increase' : 'open-or-increase'};
    const save = patch => nativeEntryPlan(venue, {...action,...patch}, null, now);
    assert.equal(save().subaccount, venue === 'phoenix' ? 'PDA 0 / 0' : null);
    for (const patch of [{unit:'USD'}, {purpose:'reverse'}, {subaccount:1}, {pdaIndex:1}])
      assert.throws(() => save(patch));
    if (venue === 'phoenix') {
      const confirmation = {route:'phoenix.order-button.v1',activation:'click',decision:'pass',observedAt:now};
      for (const purpose of ['reverse','reduce','close']) {
        const record = save({purpose,confirmation,inputRevision:0,documentId:'doc-a'});
        assert.equal(record.capture.purpose,purpose);
        assert.equal(record.subaccount,'PDA 0 / 0');
      }
    }
  });
}
test('Phoenix holds a loss if the exchange summary cannot be verified against individual fills', async () => {
  for (const change of [o => o.summary.complete = false, o => o.fills.pop(), o => o.summary.netPnl = '-9',
    o => o.fills[0].fees = '0.2']) {
    const {data,check} = fixture();
    change(data);
    assert.equal((await check('phoenix')).status,'unknown');
  }
});
const daily = { dailyLimit:'2', dailyBasis:'closed-positions', lossThreshold:'' };
test('Phoenix keeps the verified order of closes within one millisecond when the daily loss recovers', async () => {
  for (const lossFirst of [true,false]) {
    const {summary, fills, state} = guardFixtures(now);
    const stamp = n => summary.closedAt.replace('.000Z', '.000' + n + 'Z');
    const winner = {...summary, marketSymbol:'BTC', positionId:'win', avgExitPrice:'103', realizedPnl:'3', netPnl:'2.8',
      openKey:{...summary.openKey,slotIndex:3}, closeKey:{...summary.closeKey,slotIndex:3}, closedAt:stamp(lossFirst ? 2 : 1)};
    summary.closedAt = fills[1].timestamp = stamp(lossFirst ? 1 : 2);
    const wins = [{...fills[0], ...winner.openKey},
      {...fills[1], ...winner.closeKey, timestamp:winner.closedAt, price:'103', realizedPnl:'3'}];
    const lookup = createGuardService({clock:() => now, fetcher:async url => {
      const path = new URL(url).pathname;
      if (path.includes('/trader/state/')) return Response.json(state);
      const data = path.endsWith('/positions') ? [winner,summary] : path.endsWith('/win/trades') ? wins : fills;
      return Response.json({data, nextCursor:null, hasMore:false});
    }});
    const result = await lookup('phoenix', {...config, ...daily});
    assert.equal(result.rules[0].status, lossFirst ? 'active' : 'inactive');
  }
});
test('GMTrade preserves indexer order for daily loss and recovery in the same second', async () => {
  for (const lossFirst of [true,false]) {
    const {data, check} = fixture();
    const [close, open] = data.tradeEvents;
    const later = event => ({...event, ts:close.ts, slot:String(Number(event.slot)+2),
      id:event.id.replace(/^\d{12}/, String(Number(event.slot)+2).padStart(12, '0'))});
    const nextClose = later(close);
    const winner = lossFirst ? nextClose : close;
    winner.pnlPnl = winner.pnlUncappedPnl = '300000000000000000000';
    data.tradeEvents.unshift(nextClose, later(open));
    assert.equal((await check('gmtrade', daily)).status, lossFirst ? 'active' : 'inactive');
  }
});
test('GMTrade holds only the daily total if a missing close could fall in the current day', async () => {
  for (const reopenedToday of [true, false]) {
    const {data, check} = fixture();
    const open = data.tradeEvents[1];
    if (!reopenedToday) open.ts = new Date(now - 86400000).toISOString();
    data.tradeEvents.push({ ...open, ts: new Date(now - 2 * 86400000).toISOString(),
      slot: '0', id: '000000000000' + open.id.slice(12) });
    const daily = { dailyLimit: '2', dailyBasis: 'closed-positions', lossThreshold: '' };
    assert.equal((await check('gmtrade', daily)).status, reopenedToday ? 'unknown' : 'active');
    assert.equal((await check('gmtrade')).status, 'active');
  }
});
test('GMTrade cannot certify the daily total when tokens and USD disagree about a final close', async () => {
  for (const field of ['afterSizeInTokens','afterSizeInUsd']) {
    const {data, check} = fixture();
    data.tradeEvents[0][field] = '1';
    assert.equal((await check('gmtrade',daily)).status,'unknown');
  }
});
test('an inconsistent GMTrade partial close cannot trigger a cooldown after the final fill', async () => {
  const {data, check} = fixture();
  const [partial] = data.tradeEvents;
  const last = {...partial, slot:'3', tradeId:'3', afterTradeId:'3', beforeTradeId:'2',
    id:partial.id.replace('000000000002-', '000000000003-'), beforeSizeInTokens:'1', beforeSizeInUsd:'0',
    pnlPnl:'0', pnlUncappedPnl:'0'};
  partial.afterSizeInTokens = '1';
  data.tradeEvents.unshift(last);
  assert.equal((await check('gmtrade')).status,'unknown');
});
test('Phoenix keeps an independently verified loss when a different fill request is unavailable', async () => {
  const {summary, fills, state, closed} = guardFixtures(now);
  const other = {...summary, positionId:'unavailable', marketSymbol:'BTC'};
  for (const outcome of ['offline', 'partial', 'unavailable', 'wrong-account', 'missing-user', 'malformed']) {
    const lookup = createGuardService({clock:() => now, fetcher:async url => {
      const path = new URL(url).pathname;
      if (path.includes('/trader/state/')) return Response.json(state);
      const page = data => ({data, nextCursor:null, hasMore:false});
      if (path.endsWith('/positions')) return Response.json(page([other, summary]));
      if (path.endsWith('/fixture/trades')) return Response.json(page(fills));
      if (outcome === 'offline') throw Error('offline');
      if (outcome === 'partial') return Response.json(page(fills), {status:206});
      if (outcome === 'unavailable') return new Response('', {status:503});
      if (outcome === 'missing-user') return Response.json({error:'User not found'}, {status:404});
      if (outcome === 'malformed') return new Response('{');
      return Response.json(page(fills.map(f => ({...f, userPubkey:'other'}))));
    }});
    if (['wrong-account', 'missing-user', 'malformed'].includes(outcome)) {
      await assert.rejects(lookup('phoenix', config), /照合|HTTP 404|応答形式/);
      continue;
    }
    assert.deepEqual((await lookup('phoenix', config)).rules[0],
      {label:'損失決済後の待機', status:'active', time:closed, until:closed + 60000});
    assert.equal((await lookup('phoenix', {...config, lossThreshold:'3'})).rules[0].status, 'unknown');
  }
});
test('GMTrade holds a loss with claimable funding, an unrecognized market, missing entry or unknown oracle', async () => {
  for (const change of [o => o.tradeEvents[0].feesClaimableFundingFeeShortTokenAmount = '1',
    o => o.tradeEvents.forEach(e => e.marketToken = account), o => o.tradeEvents.pop(),
    o => o.tradeEvents[0].pricesShortMax = '0']) {
    const {data,check} = fixture();
    change(data);
    assert.equal((await check('gmtrade')).status,'unknown');
  }
});

test('GMTrade compares 20-place losses at the smallest cooldown threshold without rounding trade P&L', async () => {
  for (const [amount, status, exact] of [
    ['-99', 'inactive', '-0.00000000000000000099'],
    ['-100', 'active', '-0.000000000000000001'],
    ['-101', 'active', '-0.00000000000000000101'],
  ]) {
    const {data, check} = fixture();
    for (const event of data.tradeEvents) event.feesOrderFeeForReceiverAmount = '0';
    data.tradeEvents[0].pnlPnl = data.tradeEvents[0].pnlUncappedPnl = amount;
    const {events} = await gmtradeOwnerPage(account, {fetcher:async () => Response.json({data})});
    assert.equal(gmtradePositions(events)[0].tradeNetExact, exact);
    assert.equal((await check('gmtrade', {lossThreshold:'0.000000000000000001'})).status, status);
  }
});
