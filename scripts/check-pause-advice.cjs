// Synthetic isolated world. The exchange, dashboard port and permission store
// are local fixtures. No navigation or request reaches a real trading service.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {launchOptions}=require('./extension-browser.cjs');
(async()=>{
  const browser=await chromium.launch(launchOptions(false));
  try {
    const page=await browser.newPage(),errors=[];
    page.on('pageerror',error=>errors.push(error.message));
    await page.route('**/*',route=>route.request().isNavigationRequest()?route.fulfill({contentType:'text/html',body:
      '<div class="desktop:shrink-0"><button aria-haspopup="menu" aria-label="Switch account" aria-expanded="false" title="11111111111111111111111111111111">A</button></div>'+
      '<main id="placeorder-section"><input id="quantity" value="1"><div class="flex"><button class="flex-1" id="entry">Long / Buy</button></div>'+
      '<button id="exit">Close</button><button id="cancel">Cancel</button></main><div id="mount"></div>'}):route.abort());
    await page.goto('https://app.pacifica.fi/trade/SOL');
    await page.addScriptTag({path:require.resolve('./guard-port-fixture.js')});
    await page.clock.setFixedTime(new Date('2026-01-01T12:00:00Z'));
    for(const file of ['order-decision.js','history-market.js','pause-advice.js','live-guard-ui.js'])
      await page.addScriptTag({path:path.join(__dirname,'../extension',file)});
    await page.evaluate(()=>{
      const runtimeId='fixture',url='chrome-extension://fixture/dashboard.html';
      const event=()=>{const listeners=new Set();return {addListener(fn){listeners.add(fn);},removeListener(fn){listeners.delete(fn);},
        emit(...args){for(const fn of listeners) fn(...args);}};};
      const account='1'.repeat(32),scope={account,pdaIndex:0,subaccount:0},permission='perp-atlas/assistance/v1/pause';
      window.log=[]; window.actions=0;
      for (const id of ['entry','exit','cancel']) document.getElementById(id).onclick=()=>window.actions++;
      const port=window.port={name:'perp-pause-source-v1',sender:{id:runtimeId,origin:'chrome-extension://fixture',url},onMessage:event(),
        onDisconnect:event(),disconnect(){this.onDisconnect.emit();},postMessage(m){window.log.push(m);}};
      window.classify=(focus='review_rule',id=window.log.at(-1)?.id)=>{
        port.onMessage.emit({op:'result',focus,id,expiresAt:Date.now()+5000});
      };
      window.authorize=on=>chrome.storage.onChanged.emit({[permission]:{newValue:on}},'local');
      chrome.storage={onChanged:event(),local:{get:async key=>({[key]:true})}};
      chrome.runtime={connect:window.fixtureGuardConnect,id:runtimeId,onConnect:event(),onMessage:event(),getURL:path=>'chrome-extension://fixture/'+path,
        getManifest:()=>({content_security_policy:{extension_pages:"script-src 'self'; object-src 'self'; frame-ancestors 'none'"}}),
        sendMessage:async m=>{
        if(m.type==='live-guard-invalidate') return {ok:true};
        if(m.type!=='live-guard') throw Error('Unexpected request');
        const now=Date.now();
        const daily=window.posted ? {...scope,venue:'pacifica',basis:'posted-cashflows',timeZone:'UTC',
          status:'verified',currency:'USD',net:'-2',start:now-10000,end:now+60000,asOf:now,validUntil:now+60000} : undefined;
        return window.evidence={...scope,daily,ruleRevision:'rev',symbol:'SOL',ok:true,observedAt:now,validUntil:now+5000,
          position:'0',mode:'net',rules:[window.base ? {status:'active',until:now+30000,label:'Rule'} : {status:'inactive',label:'Rule'}],
          sourceFreshness:window.certified?{verified:true,ledgerAt:now,positionAt:now,validUntil:now+2000}:undefined};
      }};
      window.PerpAtlasDirection={pacificaOrder:()=>({status:'bound',side:'long'})};
      window.PerpAtlasGuardSettings={mount({sync}){window.activate=(base=false,certified=true,posted=true)=>{
        window.base=base; window.certified=certified; window.posted=posted;
        sync({...scope,ruleRevision:'rev',dailyLimit:'10',timeZone:'UTC',...(posted && {dailyBasis:'posted-cashflows'})});
      };return {};}};
      const input=document.getElementById('quantity');
      window.guard=PerpAtlasGuard.mount({container:document.getElementById('mount'),venue:'pacifica',active:()=>true,
        getOrder:()=>({status:'bound',unit:'SOL',input,rawValue:input.value,value:Number(input.value),side:'long',fingerprint:input.value})});
      window.activate();
      document.querySelector('#mount details').open=true;
      const reject=overrides=>{
        let closed=false;
        chrome.runtime.onConnect.emit({...port,sender:{...port.sender,...overrides},disconnect(){closed=true;}});
        if(!closed) throw Error('Untrusted sender was accepted');
      };
      for(const sender of [{id:'other'},{origin:'https://app.pacifica.fi'},{url:url+'.other'},
        {url:'chrome-extension://fixture/daily-editor.html'},{frameId:2},{tab:{}}]) reject(sender);
      const manifest=chrome.runtime.getManifest;
      for(const policy of ["script-src 'self'", "frame-ancestors 'self'; frame-ancestors 'none'"]) {
        chrome.runtime.getManifest=()=>({content_security_policy:{extension_pages:policy}});
        reject({});
      }
      chrome.runtime.getManifest=()=>({...manifest(),web_accessible_resources:[{resources:['dashboard.html']}]});
      reject({});
      chrome.runtime.getManifest=manifest;
      const frame={...port.sender,url:'chrome-extension://fixture/panel.html',frameId:1,documentId:'active'};
      reject(frame);
      window.PerpAtlasDetails={owns:(sender,view)=>sender.url===frame.url &&
        sender.documentId===frame.documentId && view==='dashboard'};
      reject({...frame,documentId:'stale'});
      reject({...frame,origin:'https://app.pacifica.fi'});
      chrome.runtime.onConnect.emit(port);
      window.otherLog=[];
      window.other={...port,sender:frame,onMessage:event(),onDisconnect:event(),postMessage(m){window.otherLog.push(m);}};
      chrome.runtime.onConnect.emit(other);
    });
    const clicks=()=>page.evaluate(()=>actions);
    const click=async(id,delta)=>{
      const before=await clicks(); await page.locator('#'+id).click();assert.equal(await clicks(),before+delta,id);
    };
    const activate=async(base=false,verified=true,mode='enforce')=>{
      await page.evaluate(([b,v])=>activate(b,v),[base,verified]);
      await page.locator('#pause-'+mode).click();
      assert.equal(await page.evaluate(()=>log.at(-1)?.op),'source');
    };
    assert.equal(await page.evaluate(()=>log.length),0);
    await page.evaluate(()=>activate(false,false,false));
    await page.getByText(/AIの観察には日次上限の集計方法/).waitFor();
    assert.equal(await page.locator('#pause-observe').isDisabled(),true);
    assert.equal(await page.evaluate(()=>log.length),0);
    await activate(false,true,'observe');
    await page.evaluate(()=>classify());
    await click('entry',1);
    await page.getByText(/過剰停止候補 1件/).waitFor({timeout:1500});
    const record=await page.locator('#mount ol li').first().textContent();
    assert.match(record,/pacifica \/ SOL \/ long.*休止条件の確認.*日次残枠 正.*待機残り ゼロ.*対象件数 正.*期限/);
    const picker=page.locator('button[aria-label="Switch account"]');
    await picker.evaluate(b=>b.title='1'.repeat(31)+'2');
    await page.getByText(/取引所の口座が変わったため/).waitFor();
    assert.equal(await page.locator('#mount ol li').count(),0);
    assert.doesNotMatch(await page.locator('#mount').innerText(),/一致率|過剰停止候補/);
    assert.equal(await page.locator('#pause-observe').isDisabled(),true);
    const afterSwitch=await page.evaluate(()=>log.length);
    await picker.evaluate(b=>b.title='1'.repeat(32));
    await page.locator('#pause-observe:enabled').waitFor();
    assert.equal(await page.locator('#pause-off').isDisabled(),true);
    assert.equal(await page.evaluate(()=>log.length),afterSwitch);
    await activate(false,false);
    const initial=await page.evaluate(()=>{
      const offer=log.at(-1),now=Date.now();
      evidence.sourceFreshness={verified:true,positionAt:now,ledgerAt:now,validUntil:now+2000};
      classify('review_rule',offer.id);
      return [offer.until-now,log.at(-1).id!==offer.id,log.at(-1).until-now];
    });
    // This Pacifica button may open a confirmation. Fresh source clocks can
    // replace the observation but cannot turn this ticket into a final route.
    assert.deepEqual(initial,[5000,true,5000]);
    await click('entry',1);
    await activate();
    await page.evaluate(()=>{
      const id=log.at(-1).id;
      evidence.sourceFreshness.validUntil+=1000;
      classify('review_rule',id);
    });
    await click('entry',1);
    await activate();
    const once=await page.evaluate(()=>{
      const first=log.at(-1),second=otherLog.at(-1);
      classify('ask_user',first.id);
      classify('review_rule',first.id);
      other.onMessage.emit({op:'result',id:second.id,focus:'review_rule',expiresAt:Date.now()+5000});
      return [first.id!==second.id,otherLog.at(-1).op,otherLog.at(-1).id===second.id];
    });
    assert.deepEqual(once,[true,'withdraw',true]);
    await click('entry',1);
    await activate();
    await page.evaluate(()=>{
      const first=log.at(-1).id,second=otherLog.at(-1).id;
      classify('review_rule',first);
      classify('ask_user',first);
      other.onMessage.emit({op:'cancel',id:first});
      other.onMessage.emit({op:'cancel',id:second});
      other.onMessage.emit({op:'result',id:second,focus:'ask_user',expiresAt:Date.now()+5000});
    });
    await click('entry',1);
    await page.evaluate(()=>port.onMessage.emit({op:'cancel',id:log.at(-1).id}));
    await click('entry',1);
    await activate();await page.evaluate(()=>classify());await click('entry',1);
    await click('exit',1);await click('cancel',1);
    await activate();await page.evaluate(()=>{classify();document.getElementById('quantity').value='2';});
    await click('entry',1);
    await activate();await page.evaluate(()=>{const id=log.at(-1).id;
      const q=document.getElementById('quantity');q.value='3';q.dispatchEvent(new Event('input',{bubbles:true}));
      q.value='2';classify('review_rule',id);});
    await click('entry',1);
    await activate(false,false);await page.evaluate(()=>classify());await click('entry',1);
    await activate(true);await page.evaluate(()=>classify('ask_user'));await click('entry',1);
    await page.evaluate(()=>authorize(false));await click('entry',1);
    await page.evaluate(()=>authorize(true));await activate();await page.evaluate(()=>classify());
    await page.locator('#pause-off').click();await click('entry',1);
    await activate(false,true,'observe');
    await page.evaluate(()=>classify());
    const target=page.locator('#pause-target');
    await target.selectOption('increase');
    assert.equal(await page.evaluate(()=>log.at(-1)?.op),'withdraw');
    assert.equal(await page.locator('#pause-off').isDisabled(),true);
    const beforeTarget=await page.evaluate(()=>log.length);
    await page.locator('#pause-enforce').click();
    assert.equal(await page.evaluate(()=>log.length),beforeTarget,'new entry is outside increase-only consent');
    await target.selectOption('open');
    assert.equal(await page.locator('#pause-off').isDisabled(),true);
    await page.locator('#pause-observe').click();
    assert.equal(await page.evaluate(()=>log.at(-1)?.op),'source');
    await page.evaluate(()=>classify());
    await click('entry',1);
    await page.getByText(/過剰停止候補 1件/).waitFor({timeout:1500});
    await target.selectOption('increase');
    assert.equal(await page.locator('#mount ol li').count(),0);
    await activate();await page.evaluate(()=>{classify();port.disconnect();});await click('entry',1);
    await page.evaluate(()=>guard.destroy());
    assert.deepEqual(errors,[]);
    console.log('Live pause advice · local classification, edits, revocation, observation and fallback passed');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
