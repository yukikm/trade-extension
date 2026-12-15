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
    const now = Date.now();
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
        // The first losing close drops out of the 30-minute window while
        // the worker is still serving the very same cached history.
        const fills = [[1900,1770,-1],[900,130,-2],[110,90,-3],[60,30,4]].flatMap(([start,end,pnl],i) => {
          const fill = {account,symbol:'SOL',amount:'1',fee:'0.02'};
          return [
            {...fill,history_id:i*2+1,created_at:now-start*1000,side:'open_long',price:'120'},
            {...fill,history_id:i*2+2,created_at:now-end*1000,side:'close_long',price:String(120+pnl),pnl:String(pnl)},
          ];
        });
        const data = {
          trades:[{event_type:'fulfill_maker',symbol:'SOL',created_at:Date.now(),price:'124.25'}],
          info:[{symbol:'SOL',instrument_type:'perpetual'}],positions:[], 'funding/history':[],
          'trades/history':fills.reverse(),
        }[url.pathname.slice(8)];
        if (account) reads.push(account);
        if (data) return route.fulfill({headers:{'access-control-allow-origin':'*'},
          json:{success:true, data:account === changed ? [] : data, has_more:false}});
      }
      return route.abort();
    });
    const page = await context.newPage(), bg = await context.newPage();
    await page.clock.install({time:now});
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
      window.ports = [];
      Object.assign(chrome, {
        runtime:{id,getURL:path => origin + '/' + path,sendMessage:window.send,
          connect:({name}) => { window.ports.push(name); throw Error('Unexpected port: ' + name); },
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
    const losses = lang === 'ja-JP' ? /SOL.*30分間に損失の出た決済が3件/ : /SOL.*3 losing closes in 30 min/;
    const pace = lang === 'ja-JP' ? /SOL.*5分間に約定が5件/ : /SOL.*5 fills in 5 min/;
    const notice = () => panel.read(root => {
      const banner = root.querySelector('.panel-head #activity-notice');
      if (!banner?.checkVisibility()) return null;
      const label = banner.querySelector('.private-amount');
      return {label:label?.ariaLabel, text:banner.innerText, overflow:banner.scrollWidth-banner.clientWidth,
        tab:root.querySelector('#context-nav [aria-pressed=true]')?.id};
    });
    async function checkNotice(pattern, tab, source) {
      const banner = await notice();
      assert.equal(banner?.tab, tab, JSON.stringify(banner));
      assert.match(banner.label, pattern);
      if (source) assert.match(banner.label, source);
      assert.doesNotMatch(banner.text, /SOL|\d/);
      assert.ok(banner.overflow <= 1);
    }
    // No interaction at all before the most recent fill appears.
    await until('ready');
    await checkNotice(losses, 'panel-order', /費用前|gross/);
    assert.match((await state()).summary,/1 SOL/);
    assert.equal(await page.locator('input').inputValue(),'');
    assert.equal(messages.some(m=>JSON.stringify(m).includes(owner)),false);
    assert.deepEqual(reads,[owner,owner,owner,owner]);
    if (process.env.PANEL_SCREENSHOTS)
      await page.locator('aside').screenshot({path:path.join(process.env.PANEL_SCREENSHOTS,'order-'+lang+'.png')});
    await panel.manage();
    await checkNotice(losses, 'manage-tab');
    if (process.env.PANEL_SCREENSHOTS)
      await page.locator('aside').screenshot({path:path.join(process.env.PANEL_SCREENSHOTS,'plans-alert-'+lang+'.png')});
    await page.setViewportSize({ width:320, height:480 });
    await panel.read(root => root.querySelector('#position-change > summary').focus());
    await page.keyboard.press('Enter');
    await pauseUntil(() => panel.read(root => {
      const card = root.querySelector('.card'), head = root.querySelector('.panel-head');
      return root.getElementById('change-basis').checkVisibility() &&
        parseFloat(getComputedStyle(card).scrollPaddingTop) >= head.offsetHeight;
    }), 2000, 'resized reminder header');
    await checkNotice(losses, 'manage-tab');
    assert.ok(await panel.read(root => {
      const field = root.getElementById('change-basis');
      field.focus();
      field.scrollIntoView({block:'start'});
      const box = field.getBoundingClientRect();
      return box.top >= root.querySelector('.panel-head').getBoundingClientRect().bottom &&
        box.bottom <= innerHeight && root.elementFromPoint(box.x + 8, box.y + 8) === field;
    }), 'the sticky reminder leaves the focused position field accessible');
    await page.setViewportSize({ width:1080, height:850 });
    await panel.click('#panel-review');
    await checkNotice(losses, 'panel-review');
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
    await panel.click('#dismiss-activity');
    assert.equal(await notice(),null);
    await panel.simulator();
    await panel.click('#panel-review');
    await page.clock.fastForward(5000);
    assert.equal(await notice(),null, 'the same alert stays dismissed after a refresh');
    await page.clock.fastForward(50_000);
    await pauseUntil(async()=>pace.test((await notice())?.label),8500,'pace after the oldest loss expires');
    await checkNotice(pace, 'panel-review');
    assert.equal(reads.length,4, 'the alert respects the existing activity cache');
    await page.locator('[title]').first().evaluate((button,value)=>button.title=value,changed);
    await page.clock.fastForward(4500);
    await pauseUntil(async()=> (await state()).labels.includes('…11112'));
    assert.equal(await notice(),null);
    assert.deepEqual((await state()).labels,['…11112']);
    assert.deepEqual(reads.slice(4),[changed,changed,changed,changed]);
    await page.evaluate(()=> {
      document.querySelector('[aria-label="Switch account"]').remove();
      const table = document.querySelector('table');
      const row = table.tBodies[0].rows[0];
      table.tBodies[0].replaceChildren(...Array.from({length:5}, (_,i) => {
        const copy = row.cloneNode(true);
        if (i < 3) {
          copy.cells[4].textContent = '151';
          copy.cells[5].textContent = '-$2.02';
        }
        copy.cells[6].textContent = new Date(Date.now() - (i+1)*30_000).toISOString();
        return copy;
      }));
      table.hidden = false;
    });
    await page.clock.fastForward(4500);
    await until('screen');
    await checkNotice(losses, 'panel-review', /画面|On screen/);
    assert.ok((await state()).labels.some(x=>x.includes('+$1.98')));
    await panel.click('#auto-history-toggle');
    await until('off');
    assert.equal(await notice(),null);
    assert.equal((await state()).labels.length,0);
    await panel.click('#auto-history-toggle');
    await until('screen');
    await checkNotice(losses, 'panel-review', /画面|On screen/);
    // A generic P&L column cannot support a loss claim. The five dated
    // executions still qualify for a pace notice until the window expires.
    await page.getByRole('columnheader',{name:'Realized PnL'}).evaluate(th => th.textContent = 'PnL');
    await page.clock.fastForward(4500);
    await pauseUntil(async()=>pace.test((await notice())?.label),8500,'screen pace');
    await checkNotice(pace, 'panel-review', /画面|On screen/);
    await page.clock.fastForward(5*60_000);
    await pauseUntil(async()=>!(await notice()),8500,'screen notice expires');
    assert.equal((await state()).status,'screen');
    assert.equal(await page.locator('input').inputValue(),'');
    assert.deepEqual(await page.evaluate(()=>window.ports),[], 'no AI port opened');
    assert.equal(messages.some(m=>['live-click-commentary','live-analysis'].includes(m.type)),false);
    assert.equal(page.url(),venue);
    assert.equal(reads.length,8);
    assert.deepEqual(errors,[]);
    console.log('PASS '+lang+' cross-tab notices, dismissal, expiry, account switch, screen fallback, opt-out');
  } finally { await browser.close(); }
}
(async()=>{ for(const lang of ['ja-JP','en-US']) await check(lang); })().catch(e=>{console.error(e);process.exitCode=1;});
