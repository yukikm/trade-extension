// Exercise the dashboard component with synthetic quote and receipt data.
const assert = require('node:assert/strict');
const path = require('node:path');
const { chromium } = require('playwright');
const { extension, launchOptions } = require('./extension-browser.cjs');

(async () => {
  const browser = await chromium.launch(launchOptions(false));
  try {
    const page = await browser.newPage();
    await page.route('http://localhost/**', async route => {
      const name = new URL(route.request().url()).pathname.slice(1);
      if (name.endsWith('.js') && /^[\w-]+\.js$/.test(name))
        return route.fulfill({path:path.join(extension,name),contentType:'text/javascript'});
      return route.fulfill({contentType:'text/html',body:'<!doctype html><meta charset="utf-8"><details open></details>'});
    });
    await page.goto('http://localhost/');
    const at = Date.UTC(2026,0,1);
    await page.evaluate(async at => {
      const { mountPoolQuotes } = await import('/pool-quote-ui.js');
      const { setLanguage } = await import('/i18n.js');
      if (setLanguage) await setLanguage('en');
      const draft = {notional:'100',compareNotional:'200',side:'long'};
      const market = {mode:'live',exchange:'jupiter',symbol:'SOL'};
      const sim = {sim:{cases:[{entryTime:at}],orderSignals:[{entryTime:at},{entryTime:at-300_000}]}};
      const render = mountPoolQuotes(document.querySelector('details'),() => render(market,sim,at,draft),() => ({nativePositions:window.imported || []}));
      render(market,sim,at,draft);
      window.setSize = amount => { draft.compareNotional=amount; render(market,sim,at,draft); };
    },at);
    const quote = size => ({slot:1,side:'long',sizeUsdDelta:String(size*1e6),positionSizeUsd:String(size*1e6),
      averagePriceUsd:'50000000',openFeeUsd:'10000',priceImpactFeeUsd:'1000'});
    const archive = {version:1,venue:'jupiter',symbol:'SOL',side:'long',pool:'JLP',operation:'open',source:'Synthetic',
      marketMint:'So11111111111111111111111111111111111111112',collateral:'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v',
      snapshots:[{at,slot:1,availableLiquidityUsd:'500',oracleUsdPerUnit:'50',
        quotes:[{...quote(100),receipt:{account:'A',position:'P',event:'E'}},quote(200)]}]};
    await page.locator('input[type=file]').first().setInputFiles({name:'quotes.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(archive))});
    await page.waitForFunction(()=>document.querySelector('table'));
    const text = await page.locator('details').innerText();
    assert.match(text,/1\/2/); assert.match(text,/0\/4/); assert.match(text,/No matching quote pair 2|対応する見積りペアなし 2/);
    assert.match(text,/No imported history|照合する履歴なし/);
    assert.match(text,/No receipt reference|約定明細の指定なし/);
    await page.evaluate(()=>window.setSize('100.0'));
    assert.equal(await page.locator('table').count(),0);
    assert.match(await page.locator('details').innerText(),/Both notionals are equal|大小の元本が同額/);
    const { rpcFixture } = await import('../test/jupiter-pool-fixture.js');
    const { captureJupiterBank, readJupiterBank } = await import('../extension/jupiter-pool-bank.js');
    const bank = await captureJupiterBank('SOL','long',rpcFixture()), state = readJupiterBank(bank,'SOL','long');
    await page.evaluate(({mint,time}) => {
      window.imported = [{native:true,venue:'jupiter',side:'long',symbol:'SOL',account:'user',positionId:'position',
        openedAt:time,marketMint:mint,collateralMint:mint,events:[{type:'usdFill',time,id:'fill',
          sizeUsd:'100',price:'51',fee:'0.07',reportedFee:'0.08',borrow:'0.01'}]}];
      window.setSize('200');
    },{mint:state.collateralMint,time:state.at+1000});
    const bankPanel = page.locator('details section').last();
    await bankPanel.locator('input[type=file]').setInputFiles({name:'bank.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(bank))});
    const receipts = bankPanel.locator('label select:visible');
    await receipts.first().selectOption({index:1});
    const compared = await bankPanel.locator('table').innerText();
    assert.match(compared,/-0\.02/); assert.match(compared,/Unverified|未確認/);
    assert.equal(await bankPanel.locator('table').count(),1);
    await page.evaluate(()=>window.setSize('300'));
    assert.equal(await bankPanel.locator('table').count(),0);
    console.log('Paired quotes, receipt exclusions and identical decimal notionals verified in Chromium.');
  } finally { await browser.close(); }
})().catch(err => { console.error(err); process.exitCode = 1; });
