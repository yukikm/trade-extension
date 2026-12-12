// Exercise the content script in offline Chromium. Every observation starts
// with a real click and only the outbound worker message is recorded here.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');

async function main() {
  const options=launchOptions(false);
  options.args.push('--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>');
  const browser=await chromium.launch(options);
  try {
    const page=await browser.newPage({offline:true});
    await page.setContent('<button id="entry">Place order</button>');
    await page.addScriptTag({path:path.resolve(__dirname,'../extension/submission-notice.js')});
    const errors=[];
    page.on('pageerror',e=>errors.push(e.message));
    async function check(venue,html,expected=null,change,whileReading) {
      await page.evaluate(({venue,html,change,whileReading})=>{
        document.querySelectorAll('[role=status],#rival').forEach(n=>n.remove());
        window.calls=[];
        window.PerpAtlasAccountSnapshot={nativeAction:()=>true};
        window.PerpAtlasSubmission.watch({venue,id:'plan',token:'token',validUntil:Date.now()+5000,
          active:()=>true,isEntry:el=>el.id==='entry',onStatus(){},send:async(type,data)=>{
            window.calls.push([type,data.value??null]);
            if (whileReading && type==='live-result') {
              if (whileReading==='hide') document.querySelector('[role=status]').style.display='none';
              else document.querySelector('#rival').style.display='block';
              await new Promise(resolve=>setTimeout(resolve,350));
            }
            return {ok:true};
          }});
        document.querySelector('#entry').onclick=()=>{
          const notice=document.createElement('div');
          notice.setAttribute('role','status');
          notice.innerHTML=html;
          document.body.append(notice);
          if (whileReading) notice.insertAdjacentHTML('afterend',
            '<div id="rival" role="alert" style="display:none">Order accepted · Order ID: 456</div>');
          if (change) setTimeout(()=>notice.innerHTML=change,20);
        };
      },{venue,html,change,whileReading});
      await page.locator('#entry').click();
      const calls=[[expected?'live-result':'live-result-abort',expected]];
      if (whileReading) calls.push(['live-result-abort',null]);
      await page.waitForFunction(total=>window.calls.length>=total,calls.length,{timeout:3000});
      assert.deepEqual(await page.evaluate(()=>window.calls),calls,html);
    }
    const id='12345678901234567890', packet='order:40/2/0/5', sig='1'.repeat(64);
    const link='<a href="https://solscan.io/tx/'+sig+'">View on Solscan</a>';
    for (const heading of ['Order cancellation failed · Existing order was accepted','Existing order accepted',
      'Order change accepted','Close order placed','Order not submitted','Order cancelled','Order rejected',
      'Order submission failed','Order confirmed for cancellation','注文の変更を受け付けました']) {
      await check('pacifica',heading+' · Order ID: '+id);
      await check('gmtrade',heading+' · '+link);
    }
    for (const suffix of ['/99','-1','#2','+9',' · Order ID: '+id,' changed','。失敗']) {
      await check('pacifica','Order accepted · Order ID: '+id+suffix);
      await check('phoenix','Order accepted · '+packet+suffix);
    }
    await check('pacifica','Order accepted · Order ID: '+id,null,'Order failed · Order ID: '+id);
    for (const state of ['hide','rival']) await check('pacifica','Order accepted · Order ID: '+id,id,null,state);
    for (const venue of ['phoenix','gmtrade','jupiter']) {
      await check(venue,'Transaction confirmed · '+link);
      await check(venue,'Order placed · '+link+link);
      await check(venue,'Order placed · '+link.replace(sig,sig+'/99'));
      await check(venue,'Order placed · '+link,sig);
    }
    await check('pacifica','Order accepted · Order ID: '+id,id);
    await check('pacifica','注文を受け付けました。 注文番号：'+id,id);
    await check('phoenix','Order submitted · '+packet,packet);
    assert.deepEqual(errors,[]);
    console.log('PASS full order notices, one exact ID, explorer links, changed and failed notices');
  } finally { await browser.close(); }
}
main().catch(error=>{console.error(error);process.exitCode=1;});
