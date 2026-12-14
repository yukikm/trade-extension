// Five production order panels, worker estimates and tracking-only controls.
// Synthetic order fields, exchange candles and account receipts stay local.
const assert = require('node:assert/strict');
const path = require('node:path');
const {chromium} = require('playwright');
const {extension,launchOptions,panelDriver,pauseUntil} = require('./extension-browser.cjs');
const venues = {bulk:'https://app.bulk.trade/trade/SOL-USD',pacifica:'https://app.pacifica.fi/trade/SOL',
  phoenix:'https://www.phoenix.trade/SOL',jupiter:'https://jup.ag/perps/long/SOL',gmtrade:'https://gmtrade.xyz/trade/SOL-USD'};
const account = '11111111111111111111111111111111';

async function check(browser,venue) {
  const page = await browser.newPage({locale:'en-US',timezoneId:'UTC'});
  const errors=[];
  page.on('pageerror',e=>errors.push(e.stack));
  const url = new URL(venues[venue]);
  await page.route('**/*',route=>{
    const u=new URL(route.request().url());
    if(u.href===url.href) return route.fulfill({contentType:'text/html',body:'<!doctype html><button id="order" style="position:absolute;right:30px;top:100px">Order</button>'});
    if(u.origin===url.origin && /^\/[a-z0-9-]+\.js$/.test(u.pathname)) return route.fulfill({contentType:'application/javascript',path:path.join(extension,u.pathname.slice(1))});
    return route.abort();
  });
  await page.goto(url.href);
  await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
  await page.clock.setFixedTime(new Date('2026-12-07T12:00Z'));
  await page.evaluate(async ({venue,account})=>{
    await import('/i18n-core.js');
    await import('/order-decision.js');
    const {createGuardService}=await import('/guard-evidence.js');
    const {createLiveService}=await import('/live-worker.js');
    const bar=300000, now=Date.now(), start=now-12*bar;
    const candle = (time,price)=>({time,open:price,high:price,low:price,close:price,volume:1});
    const bars = Array.from({length:12},(_,i)=>start+i*bar);
    window.data={reads:0,saved:[],missing:false,clicks:0};
    document.querySelector('#order').onclick=()=>data.clicks++;
    const lookup=createGuardService({readPosition:async()=>{throw Error('unexpected guard position read');},
      readHistory:async (v,a,p,s,fetcher,clock,from,basis)=>{
        if (v!==venue || a!==account || basis!=='posted-cashflows') throw Error('invalid account scope');
        data.reads++;
        return {cashflows:[{time:from+1,amount:'75'},{time:from+2,amount:'-25'}],dailyComplete:!data.missing,
          dailyReason:data.missing?'Missing receipts':null,coverage:venue+' market receipts'};
      }});
    const live=createLiveService({fetcher:async()=>{throw Error('offline');},
      savePlan:async p=>data.saved.push(p),load:async()=>({until:now,perpFetchedAt:now,retrievedAt:now,perpSource:venue,
        spot:bars.map((t,i)=>candle(t,i===3?100.5:100)),perp:bars.map((t,i)=>candle(t,i===8?70:100))})});
    await live.refresh(venue,'tab');
    chrome.runtime={connect:window.fixtureGuardConnect,onMessage:{addListener(){},removeListener(){}},sendMessage:async msg=>{
      if(msg.type==='read-venue') return {available:true,context:{venue,symbol:'SOL'}};
      if(msg.type==='live-market') return live.refresh(venue,'tab');
      if(msg.type==='live-estimate') return live.estimate(venue,'tab',msg.draft);
      if(msg.type==='live-save') return live.save('tab',msg.id);
      if(msg.type==='live-guard-settings' && msg.operation==='read') return {ok:true,record:null};
      if(msg.type==='live-guard' && msg.dailyOnly) return lookup(venue,msg);
      if(msg.type==='live-guard-invalidate'){lookup.invalidate(venue,msg);return {ok:true};}
      return {ok:false};
    }};
    // The synthetic ticket reports one bound SOL long. P&L uses real replay
    // candles, receipt aggregation, worker validation, and the saved-plan path.
    window.PerpAtlasBinding={create:({onChange})=>({
      pick:unit=>onChange({status:'bound',side:'long',unit,value:1,rawValue:'1',fingerprint:'size'}),
      reset(){},refresh(){},destroy(){},tracks(){return false;}
    })};
    await import('/history-market.js');
    await import('/live-guard-ui.js');
    await import('/panel-layout.js');
    await import('/content.js');
  },{venue,account});
  const panel=await panelDriver(page);
  await panel.setUnit('SOL');
  await panel.click('#pick-size');
  await panel.select('source','manual');
  await panel.read(root=>{
    for(const [id,v] of Object.entries({manual:'100',ratio:'200',fee:'0',slip:'0',carry:'0'})){
      const field=root.getElementById(id);if(field){field.value=v;field.dispatchEvent(new Event('input',{bubbles:true}));}
    }
    root.getElementById('daily').open=true;
  });
  await panel.click('#'+venue+'-daily-settings');
  await panel.read((root,key)=>{
    const input=[...root.querySelectorAll('label')].find(label=>/Public trading account address|取引口座の公開アドレス/.test(label.textContent)).querySelector('input');
    input.value=key;
    input.dispatchEvent(new Event('input',{bubbles:true}));
  },account);
  await panel.click('#'+venue+'-daily-only');
  const values=()=>panel.read(root=>['d1','d2'].map(id=>root.querySelector('#'+id+' .private-amount')?.getAttribute('aria-label')));
  await pauseUntil(async()=>panel.read(root=>root.querySelector('#daily-status .private-amount')?.getAttribute('aria-label')==='$50.00'),
    7000,venue+' account-wide receipts');
  assert.deepEqual(await values(),['—','—']);
  assert.match(await panel.read(root=>root.getElementById('daily-status').textContent),/独立評価|Independent matched/);
  await panel.click('#save');
  await page.waitForFunction(()=>data.saved.length===1);
  const saved=await page.evaluate(()=>data.saved[0].dailyProjection);
  assert.deepEqual([saved.baselineExact,saved.current,saved.comparison,saved.source,saved.account],['50',null,null,venue,account]);
  await page.locator('#order').click();
  assert.equal(await page.evaluate(()=>data.clicks),1);
  await page.evaluate(()=>{data.missing=true;});
  await page.clock.setFixedTime(new Date('2026-12-07T12:00:31Z'));
  await pauseUntil(async()=>!(await values())[0],7000,venue+' expired or missing receipts');
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS '+venue+' daily-only panel, incomplete independent evidence, saved source, expiry and unpaused order');
}
(async()=>{const browser=await chromium.launch(launchOptions(false,true,'en-US'));
  try{for(const venue of Object.keys(venues))await check(browser,venue);}finally{await browser.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
