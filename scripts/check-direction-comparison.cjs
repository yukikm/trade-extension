// Run the on-device comparison on a packaged-style dashboard, with no network.
const assert = require('node:assert/strict');
const { launchInstalled, workerInfo } = require('./extension-browser.cjs');
async function check(locale) {
  const browser = await launchInstalled(locale, ['--host-resolver-rules=MAP * ~NOTFOUND']);
  try {
    const { manifest } = await workerInfo(browser, locale);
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
    const checkReasons=await page.evaluate(async()=>{
      const {assistanceInput,assistanceSpec}=await import('./assistance-contract.js');
      const {directionView}=await import('./direction-view.js');
      const local={long_net:2,short_net:-1,holdout_count:5,verdict:'uncertain'};
      const invalid=assistanceInput('direction',{...local,verdict:'long',reason:'reversal'},'ja');
      const reports=['reversal','tie','periodTie','breakEven','missing','insufficient'].map(reason=>{
        const verdict='uncertain';
        const payload=assistanceInput('direction',{...local,reason},'en');
        const spec=assistanceSpec(payload);
        const report={reason,verdict,market:'BTC',asOf:0,holdMinutes:5,notional:'100',count:10,missing:2,
          long:{mean:'2',worstDecileMean:'-6'},short:{mean:'-1',worstDecileMean:'-8'},
          periods:[{start:0,end:5,count:4,gap:'7'},{start:5,end:10,count:6,gap:'-1'}]};
        const render=focus=>directionView(report,focus).querySelector('[data-direction-focus]').textContent;
        return [payload.facts[3],render(spec.focus[0]),render(spec.focus[1]),
          assistanceSpec({...payload,facts:[...payload.facts.slice(0,3),'direction_long_reversal']})];
      });
      return {reports,invalid};
    });
    assert.equal(checkReasons.invalid,null);
    assert.equal(new Set(checkReasons.reports.map(r=>r[0])).size,6);
    for (const [,pro,con,tampered] of checkReasons.reports) {
      assert.equal(tampered,null);
      assert.match(pro,locale==='en-US'?/^Evidence/:/^判断の根拠/);
      assert.match(con,locale==='en-US'?/^Counterevidence/:/^反対材料/);
    }
    assert.match(checkReasons.reports[0][1],/7 USD \/ -1 USD/);
    assert.match(checkReasons.reports[0][2],/-6 USD \/ -8 USD/);
    assert.match(checkReasons.reports[4][1],/Missing 2|欠損 2/);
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
