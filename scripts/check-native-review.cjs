// Exercise native-account adapters through the installed extension, using fake
// public API responses because a wallet with no history has no entries to join.
const { readJournal } = require('./history-fixture.cjs');
const assert = require('node:assert/strict');
const { chromium } = require('playwright');
const { launchOptions, workerInfo } = require('./extension-browser.cjs');
const owner = '11111111111111111111111111111111', mint = 'So11111111111111111111111111111111111111112';
const t = Date.UTC(2026, 9, 15), bar = 300_000;
const key = (slot) => ({slot, slotIndex:0, eventIndex:1});
const date = (ms) => new Date(ms).toISOString();
const native = {positionId:'fixture', userPubkey:owner, traderPdaIndex:0, subaccountIndex:0,
  marketSymbol:'SOL', side:'long', status:'closed', complete:true, openedAt:date(t), closedAt:date(t+bar),
  openKey:key(1), closeKey:key(2), entrySize:'2', exitSize:'2', avgEntryPrice:'50', avgExitPrice:'55',
  fees:'0.30', fundingPayment:'0', realizedPnl:'10', netPnl:'9.70'};
const trade = (slot,action,price,sizeAfter) => ({...key(slot),timestamp:date(t+(slot-1)*bar),
  action,size:'2',price,sizeAfter,fees:'0.15',funding:'0'});
const snapshot = {positionPubkey:'fixture',assetMint:mint,asset:'SOL',side:'long',sizeUsd:'0',
  createdTime:t/1000,updatedTime:(t+bar)/1000};
const jup = (action,slot) => ({owner,positionPubkey:'fixture',txHash:'fake'+slot,mint,side:'long',action,
  size:'100',pnl:slot===1?null:'10',fee:'0.15',borrowFee:'0',price:'50',createdTime:(t+(slot-1)*bar)/1000});
const envelope = (data) => ({data,hasMore:false,nextCursor:null});

async function check(page, id, venue, market, similar = false) {
  const historyCalls=[];
  if (market || similar) await page.clock.setFixedTime(new Date(t+12*bar));
  await page.context().route('https://**/*',async route=>{
    const u = new URL(route.request().url()), q = u.searchParams;
    let body;
    if (u.pathname.startsWith('/v1/users/') && u.pathname.endsWith('/positions')) {
      const others=Array.from({length:100},(_,i)=>({...native,positionId:'extra'+i,
        marketSymbol:i===99?'SOL':'ETH',openedAt:date(t-(i+1)*bar),closedAt:date(t-i*bar)}));
      body=envelope([native,...others]);
    } else if (u.pathname.includes('/positions/fixture/trades')) body=envelope([trade(2,'close','55','0'),trade(1,'open','50','2')]);
    else if (u.pathname==='/v2/positions') body={count:1,dataList:[snapshot]};
    else if (u.pathname==='/v2/trades') body={count:2,dataList:[jup('Decrease',2),jup('Increase',1)]};
    else if (similar && u.hostname === 'api.geckoterminal.com' && q.get('limit') === '864') {
      const rows = Array.from({length: 25}, (_,i) => [(t + (i-13)*bar)/1000, 50, 51, 50, 50.5, 20]);
      // The entry is covered but the selected candle's 12-bar baseline has a gap.
      if (venue === 'jupiter') rows.splice(15, 1);
      body = {data:{attributes:{ohlcv_list:rows}}};
    } else if (similar && u.pathname.endsWith('/history') && q.get('symbol') === 'SOLUSD') {
      body = {s:'ok', t:[(t+6*bar)/1000], o:[56], h:[57], l:[55], c:[56]};
    } else if (market && u.hostname==='api.geckoterminal.com' && q.get('limit')==='864') {
      await market.promise;
      body={data:{attributes:{ohlcv_list:[[(t+3*bar)/1000,54,55,53,54,30]]}}};
    } else if (u.hostname==='api.geckoterminal.com' && q.get('limit')==='876') {
      historyCalls.push(u);
      const until=(Number(q.get('before_timestamp'))+1)*1000;
      const rows=Array.from({length:876},(_,i)=>[(until-(i+1)*bar)/1000,50,51,50,50.5,20]);
      body={data:{attributes:{ohlcv_list:rows}}};
    } else if (u.pathname==='/v1/candles_v2/SOL' && q.get('from')===String(market||similar?t+(12-864)*bar:t)) {
      body={symbol:'SOL',timeframe:'5m',from:Number(q.get('from')),to:Number(q.get('to')),bars:[
        {time:t+3*bar,open:54,high:55,low:53,close:54,volume:30,isFinal:true,tradeCount:5},
        {time:t+6*bar,open:56,high:57,low:55,close:56,volume:30,isFinal:true,tradeCount:5}]};
    } else return route.abort();
    return route.fulfill({json:body});
  });
  const dashboard = 'chrome-extension://' + id + '/dashboard.html?venue=' + venue + '&symbol=SOL';
  await page.goto(dashboard + (similar ? '' : '#journal'));
  if (similar) await page.locator('#similar:enabled').click();
  else await page.locator('#status').filter({hasText:market?'公開市場の5分足を取得しています':'取得できませんでした'}).waitFor();
  const name = venue==='phoenix'?'Phoenix Perp':'Jupiter Perps';
  const panel = page.locator('details').filter({has:page.locator('summary',{hasText:name+' 公開アドレスで履歴を読む'})}).last();
  await panel.locator('summary').first().click();
  await panel.getByLabel('Solana公開アドレス').fill(owner);
  await panel.getByRole('button',{name:'履歴を取得',exact:true}).click();
  await panel.getByText(/入口を確認したSOL 1件/).waitFor();
  if (similar) {
    const summary = panel.locator('.review-similar');
    if (venue === 'jupiter') {
      await panel.getByText(/比較基準の現物足または出来高が不足/).waitFor();
      assert.equal(await summary.innerText(), '');
      await panel.getByRole('button',{name:'過去のSOL現物足を取得'}).click();
      await summary.getByText(/類似 1件のうち集計 1件/).waitFor();
    }
    assert.match(await summary.innerText(), /類似 1件のうち集計 1件/);
    assert.match(await summary.innerText(), /1回平均 \+\$9\.70.*下位10%平均 \+\$9\.70.*費用合計 \$0\.30/);
    assert.equal(historyCalls.length, venue === 'jupiter' ? 1 : 0);
    assert.equal((await readJournal(page)).revision, null);
    if (venue === 'phoenix') {
      await panel.getByLabel('表示対象').selectOption('all');
      await panel.locator('details > summary').filter({hasText:'SOL ロング'}).first().click();
      await panel.getByRole('button',{name:'この建玉の約定を取得'}).first().click();
      const hold = panel.getByLabel('出口を試す保有時間');
      await hold.selectOption('30');
      await panel.getByRole('button',{name:'過去のSOL現物足を取得'}).click();
      await summary.getByText(/類似 2件のうち集計 2件/).waitFor();
      assert.equal(await hold.count(), 1, 'Backfill discarded the opened Phoenix fills');
      assert.ok(await hold.isVisible());
      assert.equal(await hold.inputValue(), '30');
      await panel.getByLabel('Trader PDA index').fill('1');
    } else await panel.getByLabel('Solana公開アドレス').fill(mint);
    assert.equal(await summary.count(), 0, 'The prior account summary survived a change of account');
    return;
  }
  if (venue==='phoenix') {
    await panel.getByLabel('表示対象').selectOption('all');
    await panel.getByText(/表示対象 101.*入口を確認したSOL 2件/).waitFor();
    await panel.getByRole('button',{name:'次の100件',exact:true}).click();
  }
  assert.equal(historyCalls.length,0);
  await panel.getByRole('button',{name:'過去のSOL現物足を取得'}).click();
  await panel.getByText(venue==='phoenix'?/直前5分の現物足 2件・出来高中央値比 2件/:/直前5分の現物足 1件・出来高中央値比 1件/).waitFor();
  assert.equal(historyCalls.length,new Set(historyCalls.map(u=>u.href)).size);
  assert.ok(historyCalls.every(u=>![...u.searchParams.values()].includes(owner) &&
    !u.pathname.split('/').includes(owner)));
  await panel.locator('details > summary').filter({hasText:'SOL ロング'}).first().click();
  await panel.getByText(/入口直前のOrca SOL\/USDC現物足/).first().waitFor();
  if (venue==='phoenix') {
    await panel.getByRole('button',{name:'この建玉の約定を取得'}).first().click();
    const load=panel.getByRole('button',{name:'Phoenixの出口日の5分足を取得'});
    if (market) {
      // Fills and the selected hold time must survive the initial market response.
      await load.waitFor();
      const hold=panel.getByLabel('出口を試す保有時間');
      await hold.selectOption('30');
      market.resolve();
      await page.locator('#status').filter({hasText:'公開市場 · Phoenix Perp'}).waitFor();
      await panel.getByText('$11.79',{exact:true}).waitFor();
      assert.equal(await hold.inputValue(),'30');
      await hold.selectOption('15');
    } else await load.click();
    await panel.getByRole('columnheader',{name:'仮想の純損益'}).waitFor();
    await panel.getByText('$7.79',{exact:true}).waitFor();
  } else await panel.getByText(/試算保留　Jupiterの約定明細はUSD建て/).waitFor();
}
(async()=>{
  const context=await chromium.launchPersistentContext('',launchOptions(true));
  try {
    const {manifest}=await workerInfo(context, 'ja');
    for(const [venue,market,similar] of [
      ['phoenix'], ['jupiter'], ['phoenix',Promise.withResolvers()], ['phoenix',null,true], ['jupiter',null,true],
    ]){
      const page=await context.newPage();
      page.setDefaultTimeout(9000);
      try{await check(page,manifest.id,venue,market,similar);console.log('PASS '+venue+' installed native review fixture'+(market?' with delayed market':similar?' with similar positions':''));}
      finally{market?.resolve();await page.close();await context.unrouteAll({behavior:'wait'});}
    }
  } finally {await context.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1;});
