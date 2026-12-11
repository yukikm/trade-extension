// Real journal rendering, plan lookup and replay with a temporary browser database.
const assert=require('node:assert/strict');
const path=require('node:path');
const {chromium}=require('playwright');
const {extension,launchOptions}=require('./extension-browser.cjs');
(async()=>{
  const browser=await chromium.launch(launchOptions(false,true));
  try {
    for (const locale of ['ja-JP','en-US']) {
      const page=await browser.newPage({locale});
      page.setDefaultTimeout(4000);
      const external=[],errors=[];
      page.on('pageerror',e=>errors.push(e.message));
      await page.route('**/*',route=>{
        const url=new URL(route.request().url());
        if(url.origin!=='http://localhost:9311') {external.push(url.href);return route.abort();}
        if (url.pathname==='/') return route.fulfill({contentType:'text/html',body:
          '<select id="mode"><option value="live">Live</option></select><details id="assistance-settings"></details><main id="review-body"></main>'});
        if (!/^\/[a-z0-9-]+\.js$/.test(url.pathname))return route.abort();
        return route.fulfill({contentType:'application/javascript',path:path.join(extension,url.pathname.slice(1))});
      });
      await page.goto('http://localhost:9311/');
      await page.evaluate(async()=>{
        const {renderReview,readReviewChat}=await import('./review-ui.js');
        const {scenario,replay}=await import('./analysis.js');
        const {addPlan}=await import('./storage.js');
        const {parseHistory}=await import('./review.js');
        const {freezePlanEvidence}=await import('./plan-evidence.js');
        const {planForDisplay}=await import('./plan-labels.js');
        const {useCommittedHistory,historyRevisionKey}=await import('./review-history.js');
        const time=Date.UTC(2025,11,7), venue='bulk', symbol='SOL';
        const plan={id:'plan-a',mode:'live',venue,symbol,side:'long',account:'A',time,
          inputUnit:'SOL',inputValue:2,notional:200,entryPrice:100,takeProfitPrice:110,stopLossPrice:90,
          feeBps:10,slippageBps:0,carryBpsPerHour:10,holdMinutes:30};
        plan.exits=scenario(plan);
        const bars=Array.from({length:36},(_,i)=>{
          const price=i%12===3?102:100;
          return {time:time-(36-i)*300000,open:price,close:price,high:price,low:price,volume:10};
        });
        const market={spot:bars,perp:bars,mode:'live',exchange:venue,symbol};
        const sim=replay({...plan,...market,asOf:time});
        plan.reproduction=await freezePlanEvidence(market,sim,plan,time);
        await addPlan(plan);
        const entry={type:'fill',venue,account:'A',symbol:'SOL-USD',time:time+1000,id:'1',side:'buy',
          quantity:'2',price:'100',fee:'0.05',orderId:'order-a',planId:plan.id};
        const exit={...entry,id:'2',time:time+4000,side:'sell',orderId:'close',planId:null,price:'106',fee:'0.05'};
        const events=[entry,exit,{...entry,account:'B',id:'3',planId:null},{...exit,account:'B',id:'4'}];
        const file={...parseHistory({version:1,startsFlat:true,events}),revision:'rev-1',accountRevisions:{
          '["bulk","A"]':'owner-a','["bulk","B"]':'owner-b'},orderLinks:[],bulkOrders:[],nativePositions:[]};
        useCommittedHistory(file);
        localStorage.setItem(historyRevisionKey,JSON.stringify(file.revision));
        const container=document.getElementById('review-body');
        window.readReviewSource=()=>readReviewChat(container);
        window.calls=[];
        const {initAssistanceSettings}=await import('./assistance-settings.js');
        const settings=initAssistanceSettings({readEvidence:feature=>feature==='chat'?readReviewSource():null,
          api:{runtime:{id:'fixture',connect:()=>{throw Error('unexpected transmission');}},
            storage:{local:{get:async key=>({[key]:true})},session:{get:async()=>({})}}}});

        renderReview(container,{plans:[planForDisplay(plan)],venue,focusPlan:plan.id,previewChat:()=>{
          calls.push(readReviewSource());
          const cancel=settings.previewChat();
          return ()=>{cancel();calls.push('cancelled');};
        }});
      });
      const chat=page.locator('.review-chat');
      assert.equal(await chat.count(),1,await page.locator('#review-body').innerText());
      await chat.locator('select').selectOption('0');
      await chat.getByText(/公開標本と決済実績を照合|Saved public sample and settlement verified/).waitFor();
      if (locale==='ja-JP') {
        // Type in the same task as opening the newly verified comparison, before its queued toggle.
        const draft=await chat.locator('details.evidence-chat').evaluate(box=>{
          const field=box.querySelector('input');
          const toggled=new Promise(resolve=>box.addEventListener('toggle',()=>resolve(field.value),{once:true}));
          box.open=true;
          field.focus();
          field.value='BTCの損益は？';
          field.dispatchEvent(new Event('input',{bubbles:true}));
          return toggled;
        });
        assert.equal(draft,'BTCの損益は？','Opening the verified comparison must preserve the first draft');
      } else await chat.locator('summary').click();
      const input=chat.locator('input');
      const log=chat.getByRole('log');
      const review=chat.getByRole('button',{name:/Preview AI comparison|AI比較の送信内容/});
      for (const question of locale==='en-US' ? ["What was Bob's BTC profit?",'How many losing trades?'] :
          ['BTCの損益は？','負けた取引は何件？']) {
        await input.fill(question);
        await input.press('Enter');
        await chat.getByText(/対象や条件を照合できません|requested scope or conditions could not be verified/).waitFor();
        assert.equal(await log.innerText(),'');
        assert.equal(await review.isVisible(),false);
        assert.equal(await page.evaluate(()=>readReviewSource()),null);
      }
      await input.fill(locale==='en-US'?'plan and net and sample count?':'計画差と純損益と件数は？');
      await input.press('Enter');
      assert.equal(await log.getByRole('button').count(),3,await chat.innerText());
      const source=await page.evaluate(()=>readReviewSource());
      assert.equal(source.owner.account,'A');
      assert.equal(source.values.history_net,'11.9');
      assert.equal(source.values.sample_count,3);
      assert.ok(Number(source.values.plan_delta)<0);
      await log.getByRole('button').first().click();
      assert.equal(await page.evaluate(()=>document.activeElement.cellIndex),5);
      await review.click();
      await chat.getByRole('button',{name:/Review AI consent|AIの送信確認へ/}).click();
      assert.equal(await page.evaluate(()=>calls.length),1);
      const settings=page.locator('#assistance-settings');
      assert.equal(await settings.locator('select').inputValue(),'chat');
      const send=settings.getByRole('button',{name:/^Review request$|^送信内容を確認$/});
      await send.waitFor();
      assert.equal(await send.isDisabled(),true);
      assert.equal(await log.getByRole('button').count(),3);
      await page.evaluate(()=>window.openAnswer=readReviewSource().openEvidence);
      assert.equal(await page.evaluate(()=>openAnswer('plan_delta') && document.activeElement.cellIndex),5);
      assert.match(await page.evaluate(()=>openAnswer('history_net') && document.activeElement.innerText),/11\.9/);
      assert.equal(await page.evaluate(()=>openAnswer('sample_count') &&
        document.activeElement.matches('details.plan-evidence[open]')),true);
      await page.getByText(/評価件数 3|Evaluated 3/).first().waitFor();
      await page.evaluate(()=>localStorage.setItem('perp-review.revision.v2','"outdated"'));
      assert.equal(await page.evaluate(()=>readReviewSource()),null);
      assert.equal(await page.evaluate(()=>openAnswer('plan_delta')),false);
      await page.waitForFunction(()=>calls.at(-1)==='cancelled');
      assert.equal(await log.innerText(),'');
      await page.evaluate(()=>window.dispatchEvent(new Event('perp-plans-changed')));
      assert.equal(await chat.count(),0);
      await page.evaluate(()=>localStorage.setItem('perp-review.revision.v2','"rev-1"'));
      const accounts=page.locator('select[data-review-accounts]');
      const b=await accounts.evaluate(select=>[...select.options].find(o=>JSON.parse(o.value)[1]==='B').value);
      await accounts.selectOption(b);
      await page.locator('.review-table tr').filter({hasText:/未照合|Unlinked/}).locator('button[aria-expanded]').first().click();
      assert.equal(await chat.locator('select').isVisible(),false);
      await chat.locator('summary').click();
      await input.fill(locale==='en-US'?'plan and net?':'計画と損益は？');
      await input.press('Enter');
      assert.match(await log.innerText(),/could not be matched|照合できません/);
      assert.equal(await log.getByRole('button').count(),0);
      assert.equal(await page.evaluate(()=>readReviewSource()),null);
      assert.deepEqual(errors,[]);assert.deepEqual(external,[]);
      await page.close();
    }
    console.log('PASS review chat JA/EN · selected settlement, exact plan delta, replayed count, source cell and invalidation');
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
