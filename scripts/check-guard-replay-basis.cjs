// Local Chromium acceptance for replay basis selection and previously saved rules.
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const {once} = require('node:events');
const {chromium} = require('playwright');
const {extension,launchOptions} = require('./extension-browser.cjs');

(async () => {
  const server=http.createServer((req,res)=>{
    if (req.url === '/') {res.end('<!doctype html><div id="replay"></div>');return;}
    if (!/^\/[a-z0-9-]+\.js$/.test(req.url)) {res.writeHead(404);res.end();return;}
    const script=path.join(extension,req.url);
    if (!fs.existsSync(script)) {res.writeHead(404);res.end();return;}
    res.setHeader('Content-Type','application/javascript');
    fs.createReadStream(script).pipe(res);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  let browser;
  try {
    browser=await chromium.launch(launchOptions(false));
    const page=await browser.newPage();
    await page.goto('http://127.0.0.1:'+server.address().port);
    await page.evaluate(async()=>{
      const {createGuardReplay}=await import('./guard-replay-ui.js');
      const account='1'.repeat(32),venue='phoenix',subaccount='PDA 0 / 0',start=Date.UTC(2026,10,2);
      const position=(slot,symbol,time,close,net) => ({native:true,id:symbol,nativeId:symbol,account,venue,subaccount,symbol,side:'long',
        openedAt:time,closedAt:close,netExact:net,grossExact:net,feesExact:'0',fundingExact:'0',costExact:'0',
        events:[{id:slot+'/0/0',action:'新規',time,fee:'0',reportedRealizedPnl:'0',intervalFunding:'0'},
          {id:(slot+1)+'/0/0',action:'決済',time:close,fee:'0',reportedRealizedPnl:net,intervalFunding:'0'}]});
      const base=position(1,'SOL',start-2000,start+2000,'-5');
      base.fundingExact='2';base.netExact='-7';
      delete base.events[0].intervalFunding;
      const selected=position(4,'BTC',start,start+100,'1');
      chrome.storage={local:{get:async key=>({[key]:{venue,version:window.savedVersion,config:{
        account,subaccount:0,pdaIndex:0,dailyLimit:'2',lossThreshold:'',cooldownMs:0,timeZone:'America/New_York',
        ...(window.savedBasis && {dailyBasis:window.savedBasis})}}})}};
      const replay=createGuardReplay({demo:false,onInspect(){}});
      document.getElementById('replay').append(replay.panel);
      replay.update([base,selected],[selected]);
    });
    await page.locator('summary').first().click();
    const basis=page.locator('[name=dailyBasis]'), daily=page.locator('[name=dailyLimit]');
    const field=page.locator('[name=lossThreshold]'), table=page.locator('[data-guard-stats] tbody tr').first();
    const load=page.locator('.review-tools button').first();
    assert.equal(await basis.inputValue(),'closed-positions');
    await daily.fill('2');await field.fill('');
    assert.equal(await table.locator('td').last().innerText(),'1');
    await basis.selectOption('posted-cashflows');
    assert.equal(await table.locator('td').nth(7).innerText(),'1');
    for (const [index,saved] of ['posted-cashflows','closed-positions',''].entries()) {
      const version=7+index;
      await page.evaluate(([basis,version])=>{window.savedBasis=basis; window.savedVersion=version;},[saved,version]);
      await load.click();
      await page.waitForFunction(v=>document.querySelector('.guard-replay .review-status').textContent.includes('v'+v),version);
      assert.equal(await page.locator('[name=timeZone]').inputValue(),'America/New_York');
      assert.equal(await basis.inputValue(),saved || 'closed-positions');
      assert.equal(await daily.inputValue(),saved ? '2' : '');
      assert.equal(await basis.isDisabled(),!saved);
    }
    console.log('PASS historical replay restores posted, closed and legacy daily settings in Chromium');
  } finally {await browser?.close();server.close();}
})().catch(e=>{console.error(e);process.exitCode=1;});
