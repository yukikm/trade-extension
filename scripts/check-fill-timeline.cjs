// Production journal, venue importers and row/candle navigation in Chromium.
// The five exchange histories and price series are local synthetic fixtures.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');
const { tx, unit } = require('./gmtrade-rpc-fixture.cjs');
const bar = 300_000, start = Date.UTC(2026,11,1);

async function check(locale) {
  const browser = await chromium.launch(launchOptions(false,true,locale));
  try {
    const page = await browser.newPage({locale});
    const errors = [], historical = [];
    page.on('pageerror', e => errors.push(e.message));
    await page.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.origin === 'https://mainnet-api1.bulk.trade' && url.pathname === '/api/v1/klines') {
        historical.push(url.href);
        const wanted = [start-bar, start].filter(t=>t>=Number(url.searchParams.get('startTime')) && t<=Number(url.searchParams.get('endTime')));
        return route.fulfill({json:wanted.map(t=>[t,121,129,120,123,87])});
      }
      if (url.origin !== 'http://localhost:8754') return route.abort();
      if (url.pathname === '/') return route.fulfill({contentType:'text/html',body:'<article id="source"></article><section id="journal"></section>'});
      if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto('http://localhost:8754/');
    await page.addScriptTag({path:path.join(extension,'click-rows.js')});
    const records = [tx(1,0,2,100),tx(2,2,3,101),tx(3,3,2,102,unit),tx(4,2,0,103,2n*unit)];
    await page.evaluate(async ({start,bar,records}) => {
      const { parseHistory } = await import('./review.js');
      const { importGmtrade, gmtradePositions, gmtradeImport } = await import('./gmtrade.js');
      const { jupiterImport } = await import('./jupiter-import.js');
      const { loadPhoenixPositions } = await import('./account.js');
      const { phoenixImport } = await import('./phoenix-import.js');
      const { writeReviewHistory } = await import('./click-history.js');
      const account = '1'.repeat(32);
      const native = gmtradeImport(gmtradePositions(importGmtrade(records).events,'rpc'),'rpc').positions;
      const times = [start,start+1,start+bar,start+bar+1];
      const actions = ['新規','増玉','部分決済','決済'];
      const rows = ['2','1','1','2'].map((size,i) => ({
        kind:actions[i], remaining:['2','3','2','0'][i],
        row:{time:times[i],positionId:'jupiter-position',mint:'sol',symbol:'SOL',side:'long',kind:'fill',
          action:i<2?'Increase':'Decrease',price:String(i+100),size,fee:'0.1',borrowFee:'0.02',pnl:i<2?null:'1',txHash:'jupiter-tx-'+i},
      }));
      native.push(...jupiterImport(account,{account,positions:[{id:'jupiter-position',mint:'sol',symbol:'SOL',
        side:'long',verified:true,verifiedOpening:true,openedAt:times[0],closedAt:times[3],
        gross:'2',net:'1.6',fees:'0.4',borrow:'0.08',events:rows}]}).positions);
      const fees = '0.1', symbol = 'SOL';
      const iso = i => new Date(times[i]).toISOString(), key = i => ({slot:i+1,slotIndex:2,eventIndex:0});
      const envelope = data => Response.json({data,nextCursor:null,hasMore:false});
      const summary = {userPubkey:account,traderPdaIndex:0,subaccountIndex:1,positionId:'phoenix-position',
        marketSymbol:symbol,side:'long',status:'closed',complete:true,openedAt:iso(0),closedAt:iso(3),
        openKey:key(0),closeKey:key(3),entrySize:'3',exitSize:'3',avgEntryPrice:'100',avgExitPrice:'101',
        fees:'0.4',fundingPayment:'0',realizedPnl:'3',netPnl:'2.6'};
      const trades = ['open','increase','reduce','close'].map((action,i) => ({action,size:['2','1','1','2'][i],
        sizeAfter:['2','3','2','0'][i],fees,funding:'0',realizedPnl:i<2?'0':String(i-1),...key(i),
        price:i<2?'100':'101',timestamp:iso(i)}));
      native.push(...(await phoenixImport(account,0,await loadPhoenixPositions(account,0,{fetcher:async()=>envelope([summary])}),
        {fetcher:async()=>envelope(trades.toReversed())})).positions);
      if (native.length !== 3) throw Error('Venue import fixture failed: '+native.map(p=>p.venue));
      const events = [];
      for (const venue of ['bulk','pacifica']) {
        const fill = {venue,account,type:'fill',symbol:venue==='bulk'?'SOL-USD':'SOL',fee:'0.1',quantity:'1',price:'100'};
        for (let i=0;i<4;i++) events.push({...fill,id:venue+'-'+i,side:i<2?'buy':'sell',quantity:['2','1','1','2'][i],
          time:i===1?times[0]:times[i],sourceOrder:i,price:String(100+i),orderId:'split-'+(i<2?0:1)});
        for (let i=1;i<=101;i++) {
          const time=start+(i+2)*bar;
          events.push({...fill,id:'next-open-'+i,time,side:'buy'}, {...fill,id:'next-close-'+i,time:time+1,side:'sell'});
        }
      }
      window.file=await writeReviewHistory({...parseHistory({version:1,startsFlat:true,events}),nativePositions:native});
      const make = (time,close,volume,availableAt=time+bar) => ({time,open:95,low:90,high:110,close,volume,availableAt,availabilityBasis:'published'});
      window.spot=[make(start-bar,98,456),make(start,102,321),make(start,108,654,start+bar+1)];
      window.perp=[make(start-bar,99,23),make(start,103,null),make(start+bar,109,567)];
    },{start,bar,records});
    for (const venue of ['bulk','pacifica','phoenix','jupiter','gmtrade']) {
      const result = await page.evaluate(async ({venue,start,bar})=>{
        const { keyedClickHistory, clickSummary, candleActivity, reviewRowEvidence, resolveClickPosition } = await import('./click-history.js');
        const { renderReview } = await import('./review-ui.js');
        const { accountKey } = await import('./similar-trades.js');
        const { reviewPositions } = await import('./review-history.js');
        const p = reviewPositions(window.file).closed.findLast(p=>p.venue===venue);
        const event=p.events.at(-1);
        const size=event.quantity??event.sizeUsd??event.quantitySol, price=event.price??event.executionUsd;
        const headers=['Market','Side','Quantity','Fill price','Time'];
        const cells=['SOL','Long',size+(venue==='jupiter'?' USD':' SOL'),price,new Date(event.time).toISOString()];
        if (venue==='jupiter' || venue==='gmtrade') {
          headers.push(venue==='jupiter'?'Transaction ID':'Trade ID'); cells.push(venue==='jupiter'?event.id:event.tradeId);
        }
        if (venue==='gmtrade') { headers.push('Position address'); cells.push(event.position); }
        const table=document.createElement('table');
        table.setAttribute('aria-label','Trade History');
        for (const [row,values,cell] of [[table.createTHead().insertRow(),headers,'th'],[table.createTBody().insertRow(),cells,'td']])
          for (const value of values) {const node=document.createElement(cell);node.textContent=value;row.append(node);}
        document.querySelector('#source').replaceChildren(table);
        const evidence=PerpAtlasRows.read(table.tBodies[0].rows[0].cells[2],venue);
        const rows=(await keyedClickHistory(window.file)).get(venue+'/SOL');
        const fromRow=clickSummary(rows,await reviewRowEvidence(evidence));
        if (venue==='gmtrade') {
          const withoutId = {...evidence,id:undefined,idKind:undefined};
          if (clickSummary(rows,await reviewRowEvidence(withoutId))?.matchKey !== fromRow?.matchKey)
            throw Error('Position-address-only evidence did not corroborate the correct fill');
          for (const id of [undefined,event.id]) {
            const wrong = await reviewRowEvidence({...withoutId, id, idKind:id && 'fill',
              positionAddress:'11111111111111111111111111111111'});
            if (clickSummary(rows,wrong)?.matchKey) throw Error('Conflicting GMTrade position address');
          }
          for (const positionAddress of [undefined,'11111111111111111111111111111111']) {
            const weak = await reviewRowEvidence({...evidence,positionAddress});
            if (clickSummary(rows,weak)?.matchKey) throw Error('GMTrade local trade sequence crossed position scope');
          }
        }
        for (const e of p.events.filter(e=>['新規','増玉','部分決済'].includes(e.action))) {
          const from=e.time-e.time%bar;
          if (!candleActivity(rows,from,from+bar).items.some(i=>i.time===e.time && i.matchKey===fromRow?.matchKey))
            throw Error('Intermediate fill did not open its own position');
        }
        const t=event.time-event.time%bar;
        const fromCandle=candleActivity(rows,t,t+bar).items.find(i=>i.action==='決済');
        if(!fromRow?.matchKey || fromCandle?.matchKey!==fromRow.matchKey) throw Error('Navigation mismatch '+venue+' '+JSON.stringify(evidence));
        const target=await resolveClickPosition(window.file,{venue,symbol:'SOL',matchKey:fromCandle.matchKey,openedAt:p.openedAt,closedAt:p.closedAt});
        if (target?.id!==p.id) throw Error('Wrong position');
        renderReview(document.querySelector('#journal'),{venue,spot:window.spot,perp:window.perp,sourceSymbol:'SOL',
          focusTrade:{positionId:target.id,asset:target.symbol,group:accountKey(target),revision:window.file.revision}});
        window.focusFixture = {venue,focusTrade:{positionId:target.id,asset:target.symbol,group:accountKey(target),revision:window.file.revision}};
        return event.id;
      },{venue,start,bar});
      const box=page.locator('.review-fill-timeline');
      await box.waitFor();
      const text=await box.innerText();
      assert.equal(await box.locator('tbody tr').count(),4,venue);
      assert.ok(text.includes(result));
      assert.match(text,/456 USD/);
      assert.match(text,locale.startsWith('en')?/Range \(low–high\)/:/値幅（安値–高値）/);
      if(venue==='gmtrade') {
        assert.match(text,/2000000000/);
        assert.match(text,/TradeEvent/);
      } else {
        assert.match(text,/321 USD/);
        const cells=box.locator('tbody tr').nth(2).locator('td');
        assert.ok(!(await cells.nth(5).innerText()).includes('654 USD'),'no future revision');
        assert.ok((await box.locator('tbody tr').nth(3).innerText()).includes('654 USD'),'revision available at event');
      }
      if(venue==='jupiter') {
        assert.equal(await box.locator('tbody tr').first().locator('td').nth(1).innerText(),'2 USD');
        assert.match(text,/fee - borrowFee/);
      }
      if(['jupiter','gmtrade'].includes(venue)) assert.match(text,/No trade volume in source|原典に取引出来高なし/);
      else assert.match(text,/23 SOL/);
      if (venue === 'phoenix' || venue === 'pacifica')
        assert.match(await box.locator('tbody tr').first().locator('td').nth(6).innerText(), /99 USDC/);
      if (venue === 'phoenix') assert.match(text, /USDC \/ SOL/);
      if (venue === 'bulk') {
        const receipt = await page.evaluate(async start => {
          const {parseHistory,reconstructPositions} = await import('./review.js');
          const {fillTimeline} = await import('./fill-timeline.js');
          const {clickSummary,keyedClickHistory} = await import('./click-history.js');
          const fill = {venue:'bulk',type:'fill',symbol:'SOL-USD',account:'local',quantity:'1',price:'10',fee:'0'};
          const reversal = {...fill,id:'42',time:start+1,side:'sell',quantity:'2',fee:'0.2',
            cash:{currency:'USDC',decimals:6,conversion:{kind:'observed',time:start+1,
              rate:'1.000000000000000005',market:'USDC/USD',source:'Fixture FX'}}};
          const file = parseHistory({version:1,startsFlat:true,events:[
            {...fill,id:'41',time:start,side:'buy'},reversal,{...fill,id:'43',time:start+2,side:'buy'}]});
          const positions = reconstructPositions(file).closed;
          const options = {context:()=>null,perp:[],demo:false,peers:positions,draft:{}};
          const details = fillTimeline(positions[1],{...options,venue:'bulk'});
          const api = {...positions[0],venue:'pacifica',importSource:'exchange'};
          const native = fillTimeline(api,{...options,peers:[api],venue:'pacifica',draft:{}});
          const index = (await keyedClickHistory(file)).get('bulk/SOL');
          const match = clickSummary(index,{id:'41',idKind:'fill',price:10,quantity:1,time:start,side:'long'});
          return {text:details.textContent,unit:native.querySelector('tbody tr').cells[2].textContent,
            matched:Boolean(match?.matchKey),net:match?.matched?.net};
        },start);
        assert.match(receipt.text,/-0.2 USDC/);
        assert.match(receipt.text,/-0.200000000000000001 USD/);
        assert.match(receipt.text,/position allocation unknown|建玉別の配分は未確定/);
        assert.match(receipt.unit,/USDC \/ SOL/);
        assert.equal(receipt.matched,true);
        assert.equal(receipt.net,null);
      }
      if(venue==='bulk'||venue==='pacifica') {
        assert.match(text,/split-0/);
        assert.equal(await page.locator('#journal .review-tools select').nth(1).inputValue(),'all');
      }
      // The journal's own row opens the same lifecycle again.
      const toggle=page.locator('#journal button[aria-expanded=true]').last();
      await toggle.click();
      assert.equal(await box.count(),0);
      await page.locator('#journal button[aria-expanded=false]').last().click();
      assert.ok((await box.innerText()).includes(result));
      if (venue === 'bulk') {
        // Another chart symbol must never supply candles for this trade.
        await page.evaluate(async()=>{
          const {renderReview}=await import('./review-ui.js');
          renderReview(document.querySelector('#journal'),{...window.focusFixture,sourceSymbol:'BTC',spot:window.spot,perp:window.perp});
        });
        assert.doesNotMatch(await box.innerText(),/456 USD|23 SOL/);
        await box.getByRole('button').click();
        await box.getByText('Close 123 USD',{exact:true}).or(box.getByText('終値 123 USD',{exact:true})).first().waitFor();
        assert.equal(historical.length,2,'two UTC days straddle the first event');
        assert.ok(historical.every(href=>new URL(href).searchParams.get('symbol')==='SOL-USD'));
        assert.doesNotMatch(historical.join(''),/1111111111|split-/);
        assert.ok((await box.innerText()).includes(result));
      }
    }
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
(async()=>{for(const locale of ['ja-JP','en-US']) await check(locale);console.log('Fill timeline: five venues in Japanese and English');})()
  .catch(error=>{console.error(error);process.exitCode=1;});
