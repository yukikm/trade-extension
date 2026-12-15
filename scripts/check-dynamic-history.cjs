// Run the declared panel scripts and worker handler on offline trading pages.
// These symbols deliberately do not occur in the extension's price models.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const scripts = require('../extension/manifest.json').content_scripts[0].js;
const examples = [
  ['bulk','https://app.bulk.trade/trade/ALPHA_42-USD', 'ALPHA_42', '<h1>ALPHA_42-USD</h1>'],
  ['pacifica','https://app.pacifica.fi/trade/1000PEPE', '1000PEPE',
    '<div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu" aria-expanded="false" title="11111111111111111111111111111111">Wallet</button></div>' +
    '<section id="placeorder-section"><div role="group" data-segmented-control="direction">' +
    '<button aria-pressed="true">Buy 1000PEPE</button><button aria-pressed="false">Sell 1000PEPE</button></div></section>'],
  ['phoenix','https://www.phoenix.trade/', 'NEW.V2',
    '<div data-testid="market-selector-controls"><button role="combobox">NEW.V2 10x</button></div>'],
  ['jupiter','https://jup.ag/perps/long/USDC-FUTURE-B', 'FUTURE-B',
    '<div id="perps-market-sidebar"><button aria-current="true" aria-label="Select FUTURE-B market">Trade</button></div>'],
  ['gmtrade','https://gmtrade.xyz/trade/kBONK-USD', 'KBONK',
    '<div class="trade-header"><div class="market-selector"><span class="token-symbol">kBONK/USD [ USDC-USDC ]</span></div></div>'],
  ['jupiter','https://jup.ag/perps/long/USDC', null, ''],
];
function pageData(code, header) {
  const trade = (symbol, qty, time) => '<tr><td>'+symbol+'</td><td>Long</td><td>'+qty+' '+symbol+'</td>' +
    '<td>$0.0025</td><td>$0.003</td><td>+$'+(qty*0.0005).toFixed(2)+'</td><td>'+time+'</td></tr>';
  return '<!doctype html><meta charset="utf-8"><body style="margin-left:420px">'+header+
    '<table aria-label="Trade History"><thead><tr><th>Market</th><th>Side</th><th>Quantity</th>' +
    '<th>Entry</th><th>Exit</th><th>Realized PnL</th><th>Time</th></tr></thead><tbody>' +
    trade(code || 'ALPHA_42', 1000, '2025-06-05T00:23:00Z') +
    trade('TESTNEXT', 777, '2025-06-05T00:22:00Z') + '</tbody></table>';
}
async function check(browser, [venue, url, symbol, header]) {
  const page = await browser.newPage({locale:'ja-JP'});
  const errors = [], unexpected = [], accounts = [];
  page.on('pageerror', error => errors.push(error.message));
  let empty = false;
  await page.route('**/*', route => {
    const req = new URL(route.request().url());
    if (req.href === url) return route.fulfill({contentType:'text/html', body:pageData(symbol,header)});
    if (req.origin === new URL(url).origin && req.pathname === '/panel.html')
      return route.fulfill({contentType:'text/html', body:'<!doctype html><body></body>'});
    if (req.origin === new URL(url).origin && /^\/__panel__\/[\w-]+\.js$/.test(req.pathname))
      return route.fulfill({path:path.join(extension,path.basename(req.pathname))});
    if (venue === 'pacifica' && req.hostname === 'api.pacifica.fi') {
      const account = req.searchParams.get('account');
      const fill = { account, symbol:'BTC', amount:'10000', fee:'0.01' };
      const data = {
        info:['BTC','ETH'].map(symbol => ({symbol, instrument_type:'perpetual'})),positions:[], 'funding/history':[],
        'trades/history':empty ? [] : [
          {...fill,symbol:'ETH',history_id:4,created_at:Date.now()-60000,side:'close_short',price:'0.0025',pnl:'5'},
          {...fill,symbol:'ETH',history_id:3,created_at:Date.now()-120000,side:'open_short',price:'0.003'},
          {...fill,history_id:2,created_at:Date.now()-240000,side:'close_long',price:'0.003',pnl:'5'},
          {...fill,history_id:1,created_at:Date.now()-2400000,side:'open_long',price:'0.0025'},
        ],
      }[req.pathname.slice(8)];
      if (account) accounts.push(account);
      if (data) return route.fulfill({ headers:{'Access-Control-Allow-Origin':'*'}, json:{success:true, data, has_more:false} });
    }
    unexpected.push(req.href);
    return route.abort();
  });
  await page.goto(url);
  const panel = await panelDriver(page);
  await page.evaluate(async () => {
    const id = 'history-fixture';
    const tab = () => ({id:5,url:location.href});
    const listeners = [];
    const send = (message, sender) => new Promise(resolve => {
      if (!listeners.some(fn => fn(message,sender,resolve))) resolve(null);
    });
    const runtime = {
      id, getURL: filename => new URL(filename,location.origin+'/').href,
      onMessage: { addListener: fn => listeners.push(fn), removeListener: fn => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i,1);
      } },
      // Isolate the account and history fixture from the public price service.
      sendMessage: message => ['live-market','live-click-market'].includes(message.type)
        ? Promise.resolve({ok:false}) : send(message,{id,tab:tab(),url:location.href,frameId:0,documentId:'page'}),
    };
    Object.assign(chrome, {
      runtime, i18n:{getUILanguage:()=> 'ja-JP'},
      tabs:{get:async()=>tab(),create:async options=>{window.opened=options;}},
      action:{onClicked:{addListener(){}}}, storage:{local:{get:async()=>({})}},
      permissions:{contains:async()=>false},
      scripting:{executeScript:async({func,args})=>[{result:func(...args),documentId:'page'}]},
    });
    window.fromReview = (venue,symbol) => send({type:'read-auto-review',venue,symbol},
      {id,frameId:0,url:runtime.getURL('dashboard.html')+'#journal'});
    window.attachReview = key => send({type:'panel-detail', op:'attach', key, documentId:'review'},
      {id,url:runtime.getURL('background.js')});
    await import('/__panel__/background.js');
  });
  for (const file of scripts) await page.addScriptTag({path:path.join(extension,file)});
  const editable = ['bulk', 'pacifica'].includes(venue) || venue === 'jupiter' && !!symbol;
  if (editable) {
    await pauseUntil(() => panel.read(root => root.querySelector('#panel-order')?.checkVisibility()), 5000, 'order tab');
    assert.equal(await panel.read(root => root.querySelector('#unit').options[1].value), symbol);
    await panel.click('#panel-review');
  }
  const state = () => panel.read(root => {
    const section = root.querySelector('#auto-history');
    return {status:section?.dataset.status, visible:section?.checkVisibility(),
      heading:section?.querySelector('h3')?.textContent, labels:[...section?.querySelectorAll('.activity b')??[]].map(n=>n.ariaLabel),
      hidden:root.querySelector('#trade')?.hidden && root.querySelector('#unsupported')?.hidden};
  });
  const until = async (predicate, label) => {
    try { return await pauseUntil(async () => {const x=await state();return x && predicate(x) && x;},8000,label); }
    catch (e) { console.error(venue,await state(),errors,unexpected); throw e; }
  };
  const expectAccount = venue === 'pacifica';
  const before = await until(s => s.status === (expectAccount?'ready':'screen'),url);
  assert.equal(before.visible, true);
  assert.equal(before.hidden, !editable);
  assert.ok(before.heading.includes('全銘柄'));
  assert.equal(before.labels.some(t=>t.includes('TESTNEXT')), !expectAccount);
  if (expectAccount) assert.ok(before.labels.some(t=>t.includes('+$5.00')));
  const snapshot = await page.evaluate(([v,s])=>window.fromReview(v,s),[venue,symbol]);
  assert.ok(!Object.hasOwn(snapshot, 'reminderRows'));
  assert.deepEqual(snapshot.rows.map(r=>r.symbol), expectAccount ? ['ETH','ETH','BTC','BTC'] : [symbol || 'ALPHA_42','TESTNEXT']);
  assert.match(await panel.read(root => root.querySelector('#auto-history .trend-run').textContent),
    expectAccount ? /直近4件/ : /直近2件/);
  if (process.env.PANEL_SCREENSHOTS && (expectAccount || !symbol))
    await page.locator('aside').screenshot({path:path.join(process.env.PANEL_SCREENSHOTS,expectAccount?'new-market.png':'all-markets.png')});
  await panel.click('#dashboard');
  const key = await pauseUntil(() => panel.read(root =>
    root.querySelector('#panel-detail iframe')?.src.split('#')[1]), 5000, 'review frame');
  const opened = await page.evaluate(key => window.attachReview(key), key);
  assert.equal(opened.view,'dashboard');
  assert.equal(new URL(opened.href).searchParams.get('symbol'),symbol);
  assert.equal(new URL(opened.href).hash,'#journal');
  assert.equal(await page.evaluate(()=>window.opened),undefined);
  await panel.click('#detail-back');
  if (venue === 'phoenix' || venue === 'bulk') {
    await page.evaluate(venue => {
      if (venue === 'phoenix') document.querySelector('[role=combobox]').textContent='TESTNEXT 5x';
      else {
        document.querySelector('h1').textContent='TESTNEXT-USD';
        history.pushState({},'', '/trade/TESTNEXT-USD');
      }
    },venue);
    if (venue === 'bulk') {
      await pauseUntil(() => panel.read(root => root.querySelector('#unit')?.options[1].value === 'TESTNEXT'), 5000, 'new order ticker');
      await panel.click('#panel-review');
    }
    await pauseUntil(async () => (await page.evaluate(v=>window.fromReview(v,'TESTNEXT'),venue))?.status === 'screen',
      8000, 'selected market switch');
    const after = await until(s=>s.status==='screen' && s.heading.includes('全銘柄'),'all markets after switch');
    assert.ok(after.labels.some(t=>t.includes('777 TESTNEXT')));
    assert.ok(after.labels.some(t=>t.includes(symbol)), 'chart changes do not filter the same table');
    assert.equal(await page.evaluate(([v,s])=>window.fromReview(v,s),[venue,symbol]),null);
  }
  if (expectAccount) {
    // An empty account page can still use the visible table, and must
    // discard the previous account's verified result.
    empty = true;
    await page.locator('[aria-label="Switch account"]').evaluate(b=>b.title='11111111111111111111111111111112');
    const onScreen = await until(s => s.status === 'screen', 'visible fill on an empty API page');
    assert.ok(onScreen.labels.some(t=>t.includes('+$0.50')));
    assert.equal(onScreen.labels.some(t=>t.includes('+$5.00')),false);
  }
  assert.equal(accounts.length, expectAccount ? 8 : 0);
  assert.deepEqual(unexpected,[]);
  assert.deepEqual(errors,[]);
  await page.close();
  console.log('PASS',venue,symbol ?? 'all visible symbols',expectAccount?'automatic API':'screen');
}
(async()=>{
  const browser=await chromium.launch(launchOptions(false));
  try { for(const example of examples) await check(browser,example); }
  finally { await browser.close(); }
})().catch(e=>{console.error(e);process.exitCode=1;});
