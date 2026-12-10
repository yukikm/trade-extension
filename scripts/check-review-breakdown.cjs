const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

const bar = 300000, start = Date.UTC(2026,0,1);
const ledger = [], trades = [];
function addPosition(i,account) {
  const symbol = i % 4 === 0 ? 'BTC' : 'SOL', short = i % 3 === 0;
  const gross = [-5,0,5,10][i%4], time = start + 2*i*bar;
  const missing = i === 100, fee = i % 2 ? 1 : 0, funding = i % 2 ? -1 : 0;
  const common = {venue:'bulk',account,symbol,importSource:account === 'B' ? 'exchange' : 'file'};
  ledger.push({...common,type:'fill',id:'open'+i,time,quantity:'1',side:short?'sell':'buy',price:'100',
    fee:String(missing ? 2 : fee),...(missing && {cash:{currency:'USDC',decimals:2}})},
    {...common,type:'funding',id:'fund'+i,time:time+10000,amount:String(funding)},
    {...common,type:'fill',id:'close'+i,time:time+60000,quantity:'1',side:short?'buy':'sell',
      price:String(100+(short?-gross:gross)),fee:'0'});
  if(account === 'A') trades.unshift({i,symbol,short,missing,net:gross-fee-funding,fee,funding});
}
for(let i=0;i<104;i++) addPosition(i,'A');
addPosition(500,'B');
const spot = Array.from({length:225},(_,i)=>{
  const time = start+(i-15)*bar;
  return {time,open:100,close:100,high:100+(i%4),low:100,volume:i%5===0 ? 30 : 10};
}).filter(b=>b.time!==start+2*95*bar-bar);
const money = x=> (x>0?'+':x<0?'-':'')+'$'+Math.abs(x).toFixed(2);
async function check(locale) {
  const browser = await chromium.launch(launchOptions(false,true,locale));
  try {
    const page = await browser.newPage({locale});
    page.setDefaultTimeout(6000);
    const errors = [];
    page.on('pageerror', e=>errors.push(e.message));
    const root = 'http://localhost:8765/';
    await page.route('**/*', route=>{
      const url=new URL(route.request().url());
      if(url.origin!==new URL(root).origin) return route.abort();
      if(url.pathname==='/') return route.fulfill({contentType:'text/html',body:'<main id="journal"></main>'});
      if(!/^\/[a-z0-9-]+\.js$/.test(url.pathname)) return route.abort();
      return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
    });
    await page.goto(root);
    await page.evaluate(async({ledger,spot,start})=>{
      const {historyKey,refreshStoredHistory}=await import('./review-history.js');
      const {renderReview}=await import('./review-ui.js');
      localStorage.setItem(historyKey,JSON.stringify({version:1,startsFlat:true,events:ledger}));
      await refreshStoredHistory();
      const {openHistoryScan} = await import('./history-pages.js');
      for (const address of ['B','foreign-wallet']) {
        const scan = await openHistoryScan(['live','bulk',address,'','account-api']);
        await scan.read('fills',null,async()=>[],()=>({next:null,count:2,oldest:start,newest:start+60000,missing:true}));
        await scan.finish();
      }
      renderReview(document.querySelector('#journal'),{venue:'bulk',spot});
    },{ledger,spot,start});
    const english=locale.startsWith('en');
    const panel=page.locator('.review-breakdown');
    await panel.locator(':scope > summary').click();
    const grouped=panel.getByLabel(english?'Group results by':'集計区分');

    const selected=page.locator('#journal');
    const period=selected.getByLabel(english?/^Period/:/^期間/);
    const byTime = new Map(spot.map(b=>[b.time,b]));
    function category(t,key) {
      if(key==='symbol') return t.symbol;
      if(key==='side') return t.short?'short':'long';
      if(key==='previous') {
        const prior=trades.find(x=>x.i===t.i-1);
        return !prior||prior.missing?'unknown':prior.net>0?'win':prior.net<0?'loss':'flat';
      }
      const time=start+(2*t.i-1)*bar, at=byTime.get(time);
      if(t.symbol!=='SOL'||!at) return 'unknown';
      if(key==='range') return at.high-at.low>=1?'wide':'quiet';
      const prior=Array.from({length:12},(_,i)=>byTime.get(time-(i+1)*bar)?.volume);
      if(prior.includes(undefined)) return 'unknown';
      prior.sort((a,b)=>a-b);
      return at.volume>=prior[5]+prior[6]?'high':'normal';
    }
    function expected(evaluated) {
      const nets=evaluated.map(t=>t.net).sort((a,b)=>a-b), n=nets.length;
      const sum=nets.reduce((a,b)=>a+b,0),tail=Math.ceil(n/10);
      return [String(n),money(sum),money(sum/n),money(Math.min(0,nets[0])),
        money(nets.slice(0,tail).reduce((a,b)=>a+b,0)/tail)+' ('+tail+')',
        money(-evaluated.reduce((a,t)=>a+t.fee,0)),money(0),money(0),money(0),money(-evaluated.reduce((a,t)=>a+t.funding,0))];
    }
    async function validate(wanted) {
      const evaluated=wanted.filter(t=>!t.missing);
      const cells=await panel.locator('[data-population] td').allTextContents();
      assert.equal(+cells[0],wanted.length);
      assert.equal(+cells[1],wanted.filter(t=>t.symbol==='SOL'&&t.i!==95).length);
      assert.equal(+cells[2],wanted.filter(t=>category(t,'volume')!=='unknown').length);
      assert.equal(+cells[3],evaluated.length);
      assert.equal(+cells[4],evaluated.length);
      if(evaluated.length) {
        const row=await panel.locator('table').nth(1).locator('tbody tr').first().locator('td').allTextContents();
        assert.deepEqual(row.slice(1),expected(evaluated));
      }
    }
    await validate(trades.slice(0,100));
    await selected.getByRole('button',{name:english?'Next':'次へ',exact:true}).click();
    await validate(trades.slice(0,100));
    await period.selectOption('all');
    await validate(trades);
    for(const dimension of ['symbol','side','range','volume','previous']) {
      await grouped.selectOption(dimension);
      const rows=await panel.locator('table').nth(1).locator('tbody tr').evaluateAll(rows=>
        rows.map(row=>[row.dataset.group,[...row.cells].slice(1).map(cell=>cell.textContent)]));
      const categories=new Set(trades.filter(t=>!t.missing).map(t=>category(t,dimension)));
      assert.equal(rows.length,categories.size);
      for(const [key,values] of rows) {
        assert.deepEqual(values,expected(trades.filter(t=>!t.missing&&category(t,dimension)===key)),dimension+' '+key);
      }
    }
    await grouped.selectOption('all');
    const exclusion=panel.locator('details').filter({has:page.getByText(english?'Net P&L unconfirmed (1)':'純損益が未確定 (1)',{exact:true})});
    await exclusion.locator('summary').first().click();
    await exclusion.getByRole('button').click();
    await exclusion.locator('.review-detail').waitFor();
    const regime = selected.getByLabel(english?/^Spot before entry/:/^開始直前の現物/);
    await regime.selectOption('volume');
    const withVolume = trades.filter(t=>!t.missing && category(t,'volume')==='high');
    const filteredCoverage=await panel.locator('[data-population] td').allTextContents();
    assert.equal(filteredCoverage[0],'104');
    assert.equal(+filteredCoverage[4],withVolume.length);
    assert.deepEqual((await panel.locator('table').nth(1).locator('tbody td').allTextContents()).slice(1),expected(withVolume));
    const unmatched = panel.locator('details').filter({has:page.getByText(english?/^Missing spot context \(/:/^現物足が未照合 \(/)});
    await unmatched.locator('summary').first().click();
    await unmatched.getByRole('button').click();
    await unmatched.locator('.review-detail').waitFor();
    await regime.selectOption('');
    await selected.getByLabel(english?/^Direction/:/^方向/).selectOption('short');
    await validate(trades.filter(t=>t.short));
    await selected.getByLabel(english?/^Market/:/^銘柄/).selectOption('BTC');
    await validate(trades.filter(t=>t.short&&t.symbol==='BTC'));
    const n=trades.filter(t=>t.short&&t.symbol==='BTC').length;
    await selected.getByText(english?new RegExp('In scope '+n+' · Spot matched 0 · Volume compared 0'):
      new RegExp('対象期間 '+n+'件 ／ 現物足照合 0件 ／ 出来高比較 0件')).waitFor();
    const accounts = selected.locator('[data-review-accounts]');
    const second = await accounts.locator('option').evaluateAll(options=>
      options.find(o=>JSON.parse(o.value)[1]==='B').value);
    await accounts.selectOption(second);
    await selected.getByLabel(english?/^Direction/:/^方向/).selectOption('');
    assert.deepEqual(await panel.locator('[data-population] td').allTextContents(),['1','0','0','1','1']);
    const retrieval = panel.locator('details').filter({has:page.getByText(english?'Source retrieval ranges and gaps':'取得元のページ範囲と欠損',{exact:true})});
    await retrieval.locator('summary').first().click();
    await retrieval.getByText(english?/Rows on incomplete pages/:/欠損を含む取得ページの明細範囲/).waitFor();
    assert.match(await retrieval.innerText(),/2026-01-01 00:00:00Z.*2026-01-01 00:01:00Z/);
    assert.doesNotMatch(await retrieval.innerText(),/foreign-wallet/);
    const scopes=await page.evaluate(async start=>{
      const {openHistoryScan,accountScans,rpcOwnerTag,scanProgress}=await import('./history-pages.js');
      const {reviewBreakdown}=await import('./review-breakdown-ui.js');
      const write=(scan,stream,details)=>scan.read(stream,null,async()=>[],()=>({next:null,count:2,oldest:start,newest:start+2000,...details}));
      const scope=['live','bulk','delta-fixture','','account-api'];
      const interval=(a,b)=>({unit:'ms',from:String(start+a),to:String(start+b)});
      const scan=await openHistoryScan(scope);
      await write(scan,'fills',{missing:true,sourceRange:interval(0,2000)}); await scan.finish();
      const next=await openHistoryScan(scope,{kind:'incremental'});
      await write(next,'fills',{oldest:start+3000,newest:start+3000,sourceRange:interval(3000,3000)});
      await next.finish();
      const later=await scanProgress(scope);
      const partial=await openHistoryScan(scope);
      await write(partial,'funding',{sourceRange:interval(0,2000)});
      await write(partial,'fills',{sourceRange:interval(0,1000)}); await partial.finish();
      const piece=await scanProgress(scope);
      const future=await openHistoryScan(scope);
      await write(future,'fills',{oldest:start,newest:start+9000}); await future.finish();
      const unverified=await scanProgress(scope);
      const last=await openHistoryScan(scope);
      await write(last,'fills',{sourceRange:interval(1001,2000)}); await last.finish();
      const completed=await scanProgress(scope);
      const gm={venue:'gmtrade',account:'gm-fixture',native:true};
      const position={...gm,historySource:'indexer',position:'rpc-fixture',nativeId:'cycle'};
      const rpc=await openHistoryScan(['live','gmtrade',position.position,'','rpc-position']);
      await write(rpc,'events',{missing:true,ownerTags:[await rpcOwnerTag(gm.account)]}); await rpc.finish();
      const ownerScan=await openHistoryScan(['live','gmtrade',gm.account,'','indexer']);
      await write(ownerScan,'events',{}); await ownerScan.finish();
      const retained=(await accountScans(gm,[position])).map(s=>s.source).sort();
      const phoenix={venue:'phoenix',account:'phoenix-fixture',subaccount:'PDA 0 / 1',native:true};
      const ps=[{...phoenix,symbol:'BTC',nativeId:'own'}, {...phoenix,symbol:'ETH',nativeId:'other-market'},
        {...phoenix,subaccount:'PDA 0 / 2',symbol:'BTC',nativeId:'other-subaccount'}];
      const ph=await openHistoryScan(['live','phoenix',phoenix.account,'0','account-api']);
      for (const name of ['positions','positions/own/trades','positions/other-market/trades','positions/other-subaccount/trades'])
        await write(ph,name,{missing:true});
      await ph.finish();
      function panel(account,positions,candidates,id,asset='') {
        const box=reviewBreakdown({file:{nativePositions:positions},account,stored:candidates,history:candidates,asset,
          matches:candidates,candidates,contexts:new Map(),conditions:{},state:{open:true,dimension:'all'},gapsFor:()=>[],inspect:()=>null});
        box.id=id;document.body.append(box);
      }
      panel(phoenix,ps,[],'phoenix-scope','BTC');
      panel(gm,[position],[],'gm-scope');
      const feeRows=[{id:'fee-paid',costExact:'1'},{id:'fee-received',costExact:'-1'}].map(p=>({...p,
        openedAt:start-60000,closedAt:start,venue:'bulk',symbol:'SOL',side:'long',netExact:'0',events:[]}));
      panel({venue:'bulk',account:'fees'},[],feeRows,'fee-scope');
      return {retained,later:[later.missing,later.oldest,later.affectedRanges],piece:piece.gaps[0].remaining,
        unverified:unverified.missing,resolved:completed.missing};
    },start);
    assert.deepEqual(scopes,{retained:['indexer','rpc-position'],later:[1,start+3000,[[start,start+2000]]],
      piece:[{unit:'ms',from:String(start+1001),to:String(start+2000)}],unverified:1,resolved:0});
    const detailsFor=id=>page.locator('#'+id).getByText(english?'Source retrieval ranges and gaps':'取得元のページ範囲と欠損',{exact:true});
    await detailsFor('gm-scope').click();
    await page.locator('#gm-scope').getByText(/rpc-position/).waitFor();
    await detailsFor('phoenix-scope').click();
    await page.locator('#phoenix-scope').getByText(english?/PDA-wide; attribution/:/PDA全体。選択中/).waitFor();
    const pda=await page.locator('#phoenix-scope').innerText();
    assert.match(pda,/PDA 0 \/ 1 · BTC · own/); assert.doesNotMatch(pda,/other-market|other-subaccount/);
    const feeEvidence=page.locator('#fee-scope');
    await feeEvidence.getByText(english?/Positions with incomplete itemization: 2/:/費目未確定の建玉 2件/).click();
    const feeText=await feeEvidence.innerText();
    assert.match(feeText,english?/2 unconfirmed · known 0 USD/:/未確定 2件 · 確認済み 0 USD/);
    for(const delta of ['-1','1']) assert.ok(feeText.includes((english?'Unitemized ':'未配賦 ')+delta+' USD'));
    assert.deepEqual(errors,[]);
    console.log('PASS '+locale+' review of 104 closes, account scope, exclusions, filters, paging, five groupings and signed cash.');
  } finally {await browser.close();}
}
(async()=>{for(const locale of ['en-US','ja-JP']) await check(locale);})().catch(e=>{console.error(e);process.exitCode=1;});
