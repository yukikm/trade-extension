// Same offline transport as check-launcher. Use the real worker handlers,
// account probe, exchange parser and closed shadow panel. No wallet or network.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions, panelDriver, pauseUntil } = require('./extension-browser.cjs');
const manifest = require('../extension/manifest.json');
const id = 'a'.repeat(32), origin = 'http://127.0.0.1:54876';
const venue = 'https://app.pacifica.fi/trade/SOL';
const owner = '1'.repeat(32), changed = '1'.repeat(31) + '2';
const fixture = `<!doctype html><meta charset="utf-8"><body style="margin-left:420px">
<div class="desktop:shrink-0"><button aria-label="Switch account" aria-haspopup="menu" aria-expanded="false" title="${owner}">Wallet</button></div>
<section id="placeorder-section"><div role="group" data-segmented-control="direction">
<button aria-pressed="true">Buy SOL</button><button aria-pressed="false">Sell SOL</button></div>
<input placeholder="Amount"></section>
<table hidden aria-label="Trade History"><thead><tr><th>Market</th><th>Side</th><th>Quantity</th><th>Entry</th><th>Exit</th><th>Realized PnL</th><th>Time</th></tr></thead>
<tbody><tr><td>SOL</td><td>Short</td><td>2 SOL</td><td>150</td><td>149</td><td>$1.98</td><td>2025-06-05T10:15:00Z</td></tr></tbody></table>`;

async function check(lang) {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const context = await browser.newContext({ locale: lang, viewport:{width:1080,height:850} });
    const reads = [], errors = [], messages = [];
    context.on('weberror', e => errors.push(e.error().message));
    await context.route('**/*', route => {
      const url = new URL(route.request().url());
      if (url.href === venue) return route.fulfill({ contentType:'text/html', body:fixture });
      if (url.origin === origin) {
        if (url.pathname === '/') return route.fulfill({ contentType:'text/html', body:'<main></main>' });
        if (/^\/[a-z0-9-]+\.(js|css)$/.test(url.pathname))
          return route.fulfill({path:path.join(extension, url.pathname.slice(1))});
      }
      if (url.origin === 'https://api.pacifica.fi') {
        const account = url.searchParams.get('account');
        const fill = {account,symbol:'SOL',amount:'1',fee:'0.02'};
        const data = {
          trades:[{event_type:'fulfill_maker',symbol:'SOL',created_at:Date.now(),price:'124.25'}],
          info:[{symbol:'SOL',instrument_type:'perpetual'}],positions:[], 'funding/history':[],
          'trades/history':[
            {...fill,history_id:2,created_at:Date.now()-4*60_000,side:'close_long',price:'124',pnl:'4'},
            {...fill,history_id:1,created_at:Date.now()-36*60_000,side:'open_long',price:'120'},
          ],
        }[url.pathname.slice(8)];
        if (account) reads.push(account);
        if (data) return route.fulfill({headers:{'access-control-allow-origin':'*'},
          json:{success:true, data:account === changed ? [] : data, has_more:false}});
      }
      return route.abort();
    });
    const page = await context.newPage(), bg = await context.newPage();
    await page.goto(venue);
    await bg.goto(origin);
    await page.bringToFront();
    const panel = await panelDriver(page);
    const sender = { id, tab:{id:1}, documentId:'fixture', frameId:0, url:venue };
    await page.exposeFunction('send', message => {
      messages.push(message);
      return bg.evaluate(({message,sender}) => new Promise(resolve => {
        if (!window.receive(message,sender,resolve)) resolve(null);
      }), {message,sender});
    });
    await page.exposeFunction('preference', value => bg.evaluate(value => {
      window.values = value;
      window.onChange?.({'perp-atlas/auto-history':{}}, 'local');
    }, value));
    await page.evaluate(({id,lang,origin}) => {
      const listeners = [], changes = new Set();
      Object.assign(chrome, {
        runtime:{id,getURL:path => origin + '/' + path,sendMessage:window.send,
          onMessage:{addListener:f => listeners.push(f),removeListener:()=>{}}},
        i18n:{getUILanguage:()=>lang},
        storage:{local:{get:async()=>({}),set:async v => {
          await window.preference(v);
          for (const fn of changes) fn({'perp-atlas/auto-history':{newValue:v['perp-atlas/auto-history']}}, 'local');
        }},onChanged:{addListener:f=>changes.add(f),removeListener:f=>changes.delete(f)}},
      });
      window.dashboard = msg => new Promise(resolve => {
        for (const listener of listeners)
          if (listener(msg,{id,url:origin+'/dashboard.html#journal',frameId:0},resolve)) return;
        resolve(null);
      });
    }, {id,lang,origin});
    await bg.exposeFunction('execute', async ({ source, args, files }) => {
      if (files) {
        assert.deepEqual(files,manifest.content_scripts[0].js);
        for (const file of files) await page.addScriptTag({ path:path.join(extension,file) });
        return [];
      }
      const result = await page.evaluate(({source,args}) => (0,eval)('('+source+')')(...args), {source,args});
      return [{ documentId:sender.documentId,result }];
    });
    await bg.exposeFunction('relay', message => page.evaluate(m => window.dashboard(m), message));
    await bg.evaluate(async ({id,lang,manifest,venue}) => {
      const tab = {id:1,url:venue};
      Object.assign(chrome, {
        runtime:{id,getManifest:()=>manifest,onMessage:{addListener:fn=>window.receive=fn}},
        i18n:{getUILanguage:()=>lang},
        action:{onClicked:{addListener:()=>{}}},
        tabs:{get:async()=>tab,query:async()=>[tab],getCurrent:async()=>({windowId:1,openerTabId:1}),
          sendMessage:(_,msg)=>window.relay(msg)},
        storage:{local:{get:async()=>window.values ?? {}},onChanged:{addListener:fn=>window.onChange=fn}},
        scripting:{executeScript:({func,args=[],files})=>window.execute({source:func?.toString(),args,files})},
      });
      await import('/background.js');
    }, {id,lang,manifest,venue});
    const state = () => panel.read(root => {
      const line = root.querySelector('#auto-history-line'), item = root.querySelector('#auto-history');
      return {status:line?.dataset.status, summary:line?.querySelector('.activity-latest b')?.ariaLabel, text:item?.innerText,
        labels:Array.from(item?.querySelectorAll('b')??[], b=>b.ariaLabel),
        overflow:item && item.scrollWidth-item.clientWidth};
    });
    const until = async status => {
      try { await pauseUntil(async()=> (await state())?.status === status,8500,status); }
      catch (error) { console.error(await state(), errors, reads, messages.map(m=>m.type)); throw error; }
    };
    // No interaction at all before the most recent fill appears.
    await until('ready');
    assert.match((await state()).summary,/1 SOL/);
    assert.equal(await page.locator('input').inputValue(),'');
    assert.equal(messages.some(m=>JSON.stringify(m).includes(owner)),false);
    assert.deepEqual(reads,[owner,owner,owner,owner]);
    if (process.env.PANEL_SCREENSHOTS)
      await page.locator('aside').screenshot({path:path.join(process.env.PANEL_SCREENSHOTS,'order-'+lang+'.png')});
    await panel.manage();
    await panel.click('#auto-history-line');
    const loaded = await state();
    assert.ok(loaded.labels.some(x=>x.includes('+$4.00')));
    assert.ok(loaded.overflow <= 1);
    assert.doesNotMatch(loaded.text,/11111111|4\.00|JSON/);
    if (process.env.PANEL_SCREENSHOTS)
      await page.locator('aside').screenshot({path:path.join(process.env.PANEL_SCREENSHOTS,'history-'+lang+'.png')});
    await bg.evaluate(async () => {
      const {mountAutoReview} = await import('/auto-review.js');
      window.controller = new AbortController();
      mountAutoReview(document.querySelector('main'),'pacifica','SOL',controller.signal);
    });
    await bg.locator('#auto-review[data-status=ready]').waitFor({timeout:4000});
    assert.match(await bg.locator('#auto-review').innerText(),/\+\$4\.00/);
    await bg.evaluate(()=>controller.abort());
    assert.equal(reads.length,4);
    await panel.click('#toggle');
    assert.equal((await state()).status, 'loading');
    await panel.click('#toggle');
    await until('ready');
    assert.equal(reads.length,4);
    await page.locator('[title]').first().evaluate((button,value)=>button.title=value,changed);
    await pauseUntil(async()=> (await state()).labels.includes('…11112'));
    assert.deepEqual((await state()).labels,['…11112']);
    assert.deepEqual(reads.slice(4),[changed,changed,changed,changed]);
    await page.evaluate(()=> {
      document.querySelector('[aria-label="Switch account"]').remove();
      document.querySelector('table').hidden = false;
    });
    await until('screen');
    assert.ok((await state()).labels.some(x=>x.includes('+$1.98')));
    await panel.click('#auto-history-toggle');
    await until('off');
    assert.equal((await state()).labels.length,0);
    await panel.click('#auto-history-toggle');
    await until('screen');
    assert.equal(reads.length,8);
    assert.deepEqual(errors,[]);
    console.log('PASS '+lang+' already-open tab, account history, dashboard, switch, screen fallback, opt-out');
  } finally { await browser.close(); }
}
(async()=>{ for(const lang of ['ja-JP','en-US']) await check(lang); })().catch(e=>{console.error(e);process.exitCode=1;});
