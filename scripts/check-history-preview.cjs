// Installed dashboard and real exchange parsers. All exchange traffic is
// intercepted, with a blocked resolver and proxy from browser startup.
const assert = require('node:assert/strict');
const {launchInstalled,workerInfo} = require('./extension-browser.cjs');
const {readJournal} = require('./history-fixture.cjs');

const at = Date.UTC(2026,9,15);
const nano = n => String(BigInt(at+n) * 1000000n);
const mint = 'So11111111111111111111111111111111111111112';

function fixture(owner,phoenix,reads,options) {
  // Same schema and order lifecycle as the import and order-link fixtures.
  const bulk = {symbol:'SOL-USD',iso:false,reduceOnly:false,trigger:null};
  const open = {...bulk,orderId:'1'.repeat(31)+'4',orderType:'limit',tif:'gtc',price:11,
    originalSize:3,size:3,filledSize:0,vwap:0,maker:true,status:'resting',timestamp:nano(3)};
  const ended = {...bulk,orderId:'1'.repeat(31)+'5',side:'buy',orderType:'market',tif:'ioc',price:0,
    originalSize:2,executedSize:1,vwap:13.5,status:'cancelledIoc',slot:4,timestamp:nano(4),sequence:2};
  const page = {startSlot:0,endSlot:5,asOfSlot:5,coverage:'complete',hasMore:false,nextCursor:null};
  const trade = {owner,mint,positionPubkey:'cycle',side:'long',txHash:'jup-first',action:'Increase',
    size:'100',pnl:null,fee:'0.15',borrowFee:'0.10',price:'50',createdTime:at/1000};
  return async route => {
    const request = route.request(), url = new URL(request.url());
    const json = data => route.fulfill({json:data,...options.response});
    if (url.origin === 'https://mainnet-api1.bulk.trade' && url.pathname === '/api/v1/account') {
      const {user,type} = request.postDataJSON();
      assert.equal(user,owner);
      reads.push(type);
      if (type === 'positions') return json({page,data:[{owner,iso:false,symbol:bulk.symbol,openTime:nano(1),closeTime:nano(2),
        closeSlot:2,sequence:1,quantity:'1',totalVolume:'2',avgOpenPrice:'10',avgClosePrice:'12',realizedPnl:'2',fees:'-0.02',funding:'0'}]});
      if (type === 'fullAccount') return json([{fullAccount:{kind:'MasterEOA',owner,positions:[],openOrders:[open]}}]);
      if (type === 'openOrders') return json([{openOrder:open}]);
      if (type === 'orderHistory') return json({page,data:[ended]});
    }
    if (url.origin === 'https://api.pacifica.fi' && url.pathname.startsWith('/api/v1/')) {
      const path = url.pathname.slice(8);
      const data = {
        info:[{symbol:'SOL',instrument_type:'perpetual'}],positions:[],
        'trades/history':[1,3].map(id => ({symbol:'SOL',history_id:id,order_id:100+id,amount:'1',price:id===1?'10':'12',
          fee:'0.01',side:id===1?'open_long':'close_long',created_at:at+id})),
        'funding/history':[{symbol:'SOL',history_id:2,created_at:at+2,side:'bid',amount:'1',payout:'0.03'}],
      }[path];
      if (data) {
        if (path !== 'info') assert.equal(url.searchParams.get('account'),owner);
        reads.push(path);
        return json({success:true,data,has_more:false});
      }
    }
    if (url.origin === 'https://perps-api.jup.ag' && url.searchParams.get('walletAddress') === owner) {
      reads.push(url.pathname);
      if (url.pathname === '/v2/trades') return json({count:2,dataList:[
        {...trade,txHash:'jup-add',size:'0',collateralUsdDelta:'-5',createdTime:trade.createdTime+1},trade]});
    }
    if (url.origin === 'https://perp-api.phoenix.trade' && url.pathname.startsWith('/v1/users/'+owner+'/positions')) {
      assert.equal(url.searchParams.get('traderPdaIndex'),'0');
      const fills = url.pathname.endsWith('/'+phoenix.summary.positionId+'/trades');
      reads.push(fills?'fills':'positions');
      return json({data:fills?phoenix.fills:[phoenix.summary],hasMore:false,nextCursor:null});
    }
    return route.abort();
  };
}

async function monitor(page) {
  // Wait for journal bootstrap before checking that even short-lived writes
  // or a scan that gets cleaned up afterwards cannot escape detection.
  const before = await readJournal(page);
  await page.evaluate(() => {
    window.writes = [];
    const transaction = IDBDatabase.prototype.transaction;
    IDBDatabase.prototype.transaction = function(names,mode,...rest) {
      if (mode === 'readwrite') writes.push('IndexedDB: '+names);
      return transaction.call(this,names,mode,...rest);
    };
    chrome.storage.onChanged.addListener((_,area) => writes.push('chrome.storage.'+area));
    const initial = JSON.stringify(localStorage);
    window.storageChanged = () => JSON.stringify(localStorage) !== initial;
    const nativeFetch = window.fetch;
    window.fetch = async (url,init) => {
      const response = await nativeFetch(url,init);
      if (window.holdNext && (String(url).includes(holdNext) || init?.body?.includes(holdNext))) {
        window.holdNext = null;
        const text = response.text.bind(response);
        response.text = async () => {
          const body = await text();
          // Simulate a response already read from the network when scope changes.
          await new Promise(resolve => { window.resumeRead = resolve; window.readSignal = init.signal; });
          return body;
        };
      }
      return response;
    };
  });
  return async () => {
    assert.deepEqual(await readJournal(page),before);
    assert.deepEqual(await page.evaluate(() => writes),[]);
    assert.equal(await page.evaluate(() => storageChanged()),false);
    assert.equal(await page.locator('[data-history-resume]:visible,[data-native-import]').count(),0);
  };
}

async function check(context,id,venue,owner,reads,options) {
  const page = await context.newPage();
  try {
    await page.goto('chrome-extension://'+id+'/dashboard.html?venue='+venue+'&symbol=SOL#journal');
    const preview = page.locator('#review-body [data-history-preview]');
    const box = page.locator('#review-body details').filter({has:page.locator('form [data-history-preview]')}).last();
    const summary = box.locator(':scope > summary');
    await summary.click();
    const input = box.getByLabel('Public Solana address');
    const status = box.getByText('Preview only. History was not saved.',{exact:true});
    const clear = box.getByRole('button',{name:'Clear preview'});
    const unchanged = await monitor(page);
    reads.length = 0;
    await input.fill(owner);
    assert.equal(reads.length,0,'Typing an address must not start a preview');
    await preview.click();
    await status.waitFor();
    const text = await box.textContent();
    if (venue === 'bulk') {
      assert.deepEqual(reads,['positions'],'orders require a separate click');
      assert.match(text,/BULK closed positions 1/);
      assert.match(text,/Avg. entry \$10 .* Avg. exit \$12/);
      await box.getByRole('button',{name:'View standard account orders and open orders'}).click();
      await box.getByText('Standard orders (SOL, BTC, ETH) · 2',{exact:true}).waitFor();
      assert.deepEqual(reads,['positions','fullAccount','openOrders','orderHistory','openOrders']);
      const open = box.locator('details').filter({hasText:'SOL · buy · open'});
      const ended = box.locator('details').filter({hasText:'SOL · buy · cancelledIoc'});
      assert.match(await open.textContent(),/Created .*Ordered \/ filled 3 \/ 0/);
      assert.match(await ended.textContent(),/Ended .*Ordered \/ filled 2 \/ 1/);
    } else if (venue === 'pacifica') {
      assert.match(text,/Fills and funding · 3/);
      assert.match(text,/Order ID 103.*Fill ID 3/);
      assert.match(text,/Cost \(negative for credits\) -0.03/);
      assert.deepEqual(reads.slice().sort(),['funding/history','info','positions','positions','trades/history']);
    } else if (venue === 'jupiter') {
      assert.deepEqual(reads,['/v2/trades']);
      assert.match(text,/Fills and collateral changes · 2/);
      assert.match(text,/Add collateral \$5/);
      assert.match(text,/Size \$100 .* Fill price \$50/);
    } else {
      assert.match(text,/Closed positions 1 · PDA 0/);
      assert.deepEqual(reads,['positions'],'do not request fills before selection');
      await box.locator('details summary').filter({hasText:'Net P&L'}).click();
      await box.getByRole('button',{name:'Load fills for this position'}).click();
      await box.getByText('2 fills',{exact:true}).waitFor();
      assert.deepEqual(reads,['positions','fills']);
      assert.match(await box.textContent(),/Open .*1 base units × \$100.*Close .*1 base units × \$98/);
      assert.doesNotMatch(await box.textContent(),/Compare exits using actual entries/);
    }
    await unchanged();
    await clear.click();
    assert.equal(await input.inputValue(),'');
    assert.equal(await box.locator('details').count(),0);
    await input.fill(owner);
    const hold = {bulk:'orderHistory',pacifica:'trades/history',jupiter:'/v2/trades',phoenix:'/trades'}[venue];
    await page.evaluate(value=>{window.holdNext=value;},hold);
    await preview.click();
    if (venue === 'bulk') await box.getByRole('button',{name:'View standard account orders and open orders'}).click();
    if (venue === 'phoenix') {
      await box.locator('details summary').filter({hasText:'Net P&L'}).click();
      await box.getByRole('button',{name:'Load fills for this position'}).click();
    }
    await page.waitForFunction(()=>!!window.resumeRead);
    if (venue === 'phoenix') await box.getByLabel('Trader PDA index').fill('1');
    else await input.fill(mint);
    assert.ok(await page.evaluate(()=>window.readSignal.aborted),'switch must abort pending preview');
    // Return to the original key before delivery so matching the current
    // address/PDA alone cannot wrongly make the expired request valid again.
    if (venue === 'phoenix') await box.getByLabel('Trader PDA index').fill('0');
    else await input.fill(owner);
    await page.evaluate(async () => {
      window.resumeRead();
      await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
    });
    assert.equal(await box.locator('details').count(),0,'late rows remained visible');
    assert.equal(await clear.count(),0);
    assert.equal(await status.count(),0);
    await unchanged();
    await input.press('Enter');
    await status.waitFor();
    // A consistent-looking body must not hide a partial HTTP response.
    for (const response of [{status:206},{headers:{'Content-Range':'bytes 0-99/150'}}]) {
      options.response = response;
      await preview.click();
      await box.locator('[role=status]').filter({hasText:/Partial (BULK|Pacifica) response|Could not reach the exchange API/}).waitFor();
      assert.equal(await box.locator('details').count(),0);
      assert.equal(await status.count(),0);
      await unchanged();
    }
    options.response = {};
    await preview.click();
    await status.waitFor();
    await summary.click();
    await page.waitForFunction(()=>document.querySelector('[data-history-preview]').form.querySelector('input').value==='');
    assert.equal(await box.locator('details').count(),0);
    await unchanged();
    console.log('PASS '+venue+' history preview, no writes, delayed and partial responses, Enter and dismissal.');
  } finally { await page.close(); }
}

async function main() {
  const {account,guardFixtures} = await import('../test/venue-guard-fixtures.js');
  const context = await launchInstalled('en-US',['--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']);
  try {
    const {manifest} = await workerInfo(context,'en');
    const reads = [], errors = [], options = {};
    context.setDefaultTimeout(6000);
    context.on('weberror',event=>errors.push(event.error().message));
    await context.route(/^https?:/,fixture(account,guardFixtures(at),reads,options));
    for (const venue of ['pacifica','jupiter','phoenix','bulk']) await check(context,manifest.id,venue,account,reads,options);
    assert.deepEqual(errors,[]);
  } finally { await context.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
