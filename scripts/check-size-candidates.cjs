const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
async function run(locale) {
  const b=await launchInstalled(locale,['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const {manifest}=await workerInfo(b, locale), page=await b.newPage();
    const errors=[], requests=[];
    page.on('pageerror',e=>errors.push(e.message));
    page.on('request',req=>{ if (/^https?:/.test(req.url())) requests.push(req.url()); });
    page.setDefaultTimeout(6500);
    await page.goto('chrome-extension://'+manifest.id+'/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor();
    const size=page.locator('#size-candidates');
    const before=await page.locator('#draft').evaluate(form=>[...new FormData(form)]);
    await size.locator('summary').click();
    const enter=(key,value)=>size.locator('input[name="'+key+'"]').fill(value);
    for (const [k,v] of Object.entries({lossBudget:'100',dailyRemaining:'80',position:'0',liquidation:'0.01',liquidity:'3',step:'0.01'}))
      await enter(k,v);
    await size.locator('button').click();
    const result=size.locator('.size-report');
    assert.match(await result.innerText(),/小さい候補|Smaller size/);
    assert.match(await result.innerText(),/損切り後の残枠|Budget after stop/);
    const hold = page.locator('#holdMinutes'), carry=page.locator('#carryBpsPerHour');
    const initialHold=await hold.inputValue(), initialCarry=await carry.inputValue();
    await hold.selectOption('60');
    assert.equal(await result.count(),0);
    await size.locator('button').click();
    assert.equal(await result.count(),1);
    await carry.evaluate(input=>input.closest('details').open=true);
    await carry.fill('100');
    assert.equal(await result.count(),0);
    await size.locator('button').click();
    assert.match(await result.innerText(),/(保有費用|Carry) [0-9.]*[1-9]/);
    await hold.selectOption(initialHold);
    assert.equal(await result.count(),0);
    await carry.fill(initialCarry);
    await enter('dailyRemaining','0');
    assert.equal(await result.count(),0);
    await size.locator('button').click();
    assert.match(await result.innerText(), /残枠がありません|No budget remains/);
    assert.deepEqual(await page.locator('#draft').evaluate(form=>[...new FormData(form)]),before);
    await page.selectOption('#asset','BTC');
    await page.locator('#save:enabled').waitFor();
    assert.equal(await result.count(),0);
    assert.equal(await size.locator('[name="position"]').inputValue(),'');
    assert.deepEqual([requests,errors],[[],[]]);
  } finally {await b.close();}
}
(async()=>{for(const locale of ['ja-JP','en-US']) await run(locale);
 console.log('PASS JA/EN sizing limits, zero budget, scope reset, no order mutation or network');
})().catch(e=>{console.error(e);process.exitCode=1;});
