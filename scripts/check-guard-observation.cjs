// Installed content script + MV3 worker, synthetic indexer only.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const {readFile} = require('node:fs/promises');
const {launchInstalled, workerInfo, panelDriver, pauseUntil} = require('./extension-browser.cjs');

async function run() {
  const {account,guardFixtures} = await import('../test/venue-guard-fixtures.js');
  const {verify} = await import('./verify-guard-observation.mjs');
  const browser = await launchInstalled('en-US',['--host-resolver-rules=MAP * ~NOTFOUND',
    '--disable-background-networking','--proxy-server=http://127.0.0.1:9','--proxy-bypass-list=<-loopback>']);
  try {
    const venue = 'https://gmtrade.xyz/trade/SOL-USD';
    await browser.route(/^https?:/, route => route.request().url() === venue ?
      route.fulfill({contentType:'text/html',body:'<main>Fixture</main>'}) : route.abort());
    const {worker} = await workerInfo(browser,'en');
    const {tradeEvents,closed} = guardFixtures(Date.now());
    await worker.evaluate(data => {
      globalThis.guardReads = 0;
      chrome.permissions.contains = async ({origins}) => origins[0] === 'https://gmx-solana-sqd.squids.live/*';
      globalThis.fetch = async url => {
        if (new URL(url).hostname !== 'gmx-solana-sqd.squids.live') throw Error('Network disabled');
        guardReads++;
        return Response.json({data:{tradeEvents:data}});
      };
    },tradeEvents);
    const page = await browser.newPage();
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(venue);
    await page.locator('aside[aria-label="Perp Atlas"]').waitFor();
    const panel = await panelDriver(page);
    const box = () => panel.read(root => root.getElementById('guard-observation')?.innerText);
    const field = (label,value) => panel.read((root,label,value) => {
      const input = [...root.querySelectorAll('label')].find(l => l.textContent === label).querySelector('input');
      input.value = value;
      input.dispatchEvent(new Event('input',{bubbles:true}));
    },label,value);
    await pauseUntil(() => panel.read(root => {
      const section = root.getElementById('guard-observation');
      if (!section?.hidden || !root.textContent.includes('Order safeguards')) return false;
      section.parentElement.open = true;
      section.open = true;
      return true;
    }),5000,'disabled timing controls');
    const address = 'Public trading account address';
    await field(address,account);
    await field('Loss on close that triggers a pause (USD)','2.2');
    await panel.click('Enable in this tab');
    await pauseUntil(() => panel.read(root => root.textContent.includes('This route has no measured freshness limit.')));
    assert.ok((await box()).includes('Start measuring'));
    await panel.read(root => root.querySelector('#guard-observation button').click());
    assert.ok((await box()).includes('Start measuring'),'untrusted click must not start recording');
    await panel.click('Start measuring');
    await panel.click('Mark comparison time');
    await pauseUntil(async () => (await box()).includes('Checks 1'),8000,'timed cached response');
    assert.equal(await worker.evaluate(()=>guardReads),1,'recording must not trigger fresh requests');
    const erase = async owner => {
      const reply = await worker.evaluate(async ({owner,url}) => {
        const [tab] = await chrome.tabs.query({url});
        return chrome.tabs.sendMessage(tab.id,{type:'account-erased',venue:'gmtrade',account:owner,markets:[]});
      },{owner,url:page.url()});
      assert.equal(reply?.invalidated,true);
    };
    const other = account.slice(0,-1)+'2';
    await erase(other);
    assert.match(await box(),/Recording.*Checks 1/);
    await field(address,other);
    await erase(other);
    assert.ok((await box()).includes('Stopped on account change'));
    const [download] = await Promise.all([page.waitForEvent('download',{timeout:5000}),panel.click('Save timing JSON')]);
    assert.equal(download.suggestedFilename(),'perp-atlas-timing.json');
    const raw = await readFile(await download.path(),'utf8');
    const report = JSON.parse(raw);
    for (const value of [account,tradeEvents[0].id,'2.2','positionId','ruleRevision','tradeId']) assert.ok(!raw.includes(value));
    assert.equal(report.endReason,'scope_changed');
    assert.ok(report.entries.some(e=>e.event==='marker'));
    const sample = report.entries.find(e=>e.event==='sample');
    assert.equal(sample.reason,'unmeasured_policy');
    assert.equal(sample.validUntil,null);
    assert.equal(sample.ttlMs,null);
    assert.equal(sample.history.sourceAt,closed);
    assert.equal(sample.stateFromHistory,true);
    assert.equal(sample.state.order,'first');
    assert.equal(verify(report).reused,1);
    const output = execFileSync(process.execPath,[require.resolve('./verify-guard-observation.mjs'),await download.path()],{encoding:'utf8'});
    assert.match(output,/samples: 1/);
    assert.ok(!output.includes(account) && !output.includes(String(closed)));
    await erase(account);
    assert.ok(await panel.read(root=>root.getElementById('guard-observation').hidden));
    await field(address,account);
    await panel.click('Enable in this tab');
    await pauseUntil(() => panel.read(root => root.textContent.includes('This route has no measured freshness limit.')));
    await panel.click('Start measuring');
    await panel.click('Stop measuring');
    await panel.click('Clear measurements');
    assert.match(await box(),/Start measuring/);
    await panel.click('Start measuring');
    await erase(account);
    assert.ok(await panel.read(root=>root.getElementById('guard-observation').hidden));
    assert.deepEqual(errors,[]);
    console.log('PASS installed timing opt-in, cached source, account switch, private JSON, local verification and clear.');
  } finally { await browser.close(); }
}
run().catch(error => { console.error(error); process.exitCode=1; });
