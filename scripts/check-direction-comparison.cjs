// Run the on-device comparison on a packaged-style dashboard, with no network.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
async function check(locale) {
  const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const { manifest } = await workerInfo(browser);
    const page = await browser.newPage(), network = [], errors = [];
    page.on('request', r => { if (/^https?:/.test(r.url())) network.push(r.url()); });
    page.on('pageerror', e => errors.push(e.message));
    await page.goto('chrome-extension://' + manifest.id + '/dashboard.html?mode=demo');
    await page.locator('#save:enabled').waitFor({ timeout:10000 });
    const settings = page.locator('#assistance-settings');
    const before = await page.locator('#draft').evaluate(form => [...new FormData(form)]);
    await settings.locator(':scope > summary').click();
    const result = settings.locator('.direction-comparison');
    await result.waitFor({timeout:5000});
    assert.match(await result.innerText(), locale === 'en-US' ? /Worst 10% mean/ : /下位10%平均/);
    assert.deepEqual(await page.locator('#draft').evaluate(form => [...new FormData(form)]), before);
    const reports = await page.evaluate(async () => {
      const { directionView } = await import('./direction-view.js');
      return ['tie','bothNegative','missing','reversal','consistent'].map((reason,i) =>
        directionView({reason,verdict:['uncertain','wait','uncertain','uncertain','short'][i],
          market:'BTC',asOf:0,holdMinutes:5,notional:'100',count:10,missing:0}).textContent);
    });
    const expected = locale==='en-US' ? [/tied/,/Skip both/,/missing/,/ranking changes/,/Short advantage/] :
      [/差がありません/,/両方見送り/,/不足/,/入れ替わり/,/ショート優位/];
    reports.forEach((message,i)=>assert.match(message,expected[i]));
    await page.selectOption('#asset','ETH');
    await page.locator('#save:enabled').waitFor();
    assert.match(await result.innerText(), /ETH/);
    await page.locator('[data-page="plans"]').click();
    await result.waitFor({state:'detached',timeout:3000});
    assert.deepEqual([network,errors],[[],[]]);
  } finally { await browser.close(); }
}
(async()=>{ for (const locale of ['ja-JP','en-US']) await check(locale);
  console.log('PASS direction comparison JA/EN · selected market, stale evidence, unchanged ticket, no network');
})().catch(error=>{ console.error(error); process.exitCode=1; });
