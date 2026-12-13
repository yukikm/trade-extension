// Run the dashboard from each packaged ZIP in isolated, offline Chromium profiles.
const assert = require('node:assert/strict');
const { execFileSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { once } = require('node:events');
const { access, mkdtemp, readFile, rename, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const path = require('node:path');
const { chromium } = require('playwright');
const { launchOptions } = require('./extension-browser.cjs');
const fixture = require('./distribution-fixtures.cjs');
const {replaceJournal} = require('./history-fixture.cjs');

const root = path.resolve(__dirname,'..'), dist = path.join(root,'dist');
const cases = ['numbers','unfilled','erasure'];
const requested = process.argv[2];
if ((requested && !cases.includes(requested)) || process.argv.length > 3) throw Error('Expected numbers, unfilled or erasure.');
const activeCases = requested ? [requested] : cases;
const version = require('../package.json').version;
const betaHost = 'https://perp-atlas-explanations.perp-atlas.workers.dev';
const money = n => (n < 0 ? '-$' : '$') + Math.abs(n).toFixed(2);
const label = (locale,ja,en) => locale === 'ja' ? ja : en;
const select = (page,id,value) => page.locator('#'+id).selectOption(value);

async function serve(folder) {
  const server = createServer(async (req,res) => {
    const name = new URL(req.url,'http://localhost').pathname.slice(1);
    if (!/^[a-zA-Z0-9_-]+\.(html|js|css|png|svg)$/.test(name)) return res.writeHead(404).end();
    try {
      const content = await readFile(path.join(folder,name));
      const type = {'.html':'text/html','.js':'text/javascript','.css':'text/css','.png':'image/png','.svg':'image/svg+xml'};
      res.writeHead(200,{'Content-Type':type[path.extname(name)],'Cache-Control':'no-store'}).end(content);
    } catch { res.writeHead(404).end(); }
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  return { origin:'http://127.0.0.1:'+server.address().port, close:()=>server.close() };
}

async function browserProfile(profile,origin,locale,scenario) {
  const options = launchOptions(false,true,locale);
  options.args.push('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1');
  const context = await chromium.launchPersistentContext(profile,{...options,locale,timezoneId:'UTC',serviceWorkers:'block'});
  context.setDefaultTimeout(6000);
  let data = fixture.quotes(scenario);
  const unexpected = [];
  await context.route('**/*',route=>{
    const url = new URL(route.request().url());
    if (url.origin === origin) return route.continue();
    let body;
    if (url.hostname === 'api.geckoterminal.com' && url.pathname === '/api/v2/networks/solana/pools/Czfq3xZZDmsdGdUyrNLtRhGc47cXcZtLG4crryfu44zE/ohlcv/minute') body = data.spot;
    else if (url.hostname === 'mainnet-api1.bulk.trade' && url.pathname === '/api/v1/klines' && url.searchParams.get('symbol') === 'SOL-USD') body = data.perp;
    else { unexpected.push(url.origin+url.pathname); return route.abort(); }
    return route.fulfill({json:body,headers:{'Access-Control-Allow-Origin':'*'}});
  });
  const page = await context.newPage();
  await page.clock.setFixedTime(new Date(fixture.now));
  return {context,page,unexpected,setScenario(name){data=fixture.quotes(name);}};
}
async function enter(page,origin,locale,changedFuture=false) {
  await page.goto(origin+'/dashboard.html?venue=bulk&symbol=SOL');
  await page.locator('html[lang='+locale+'] #chart [role=slider]').waitFor();
  await select(page,'signalMode','similar');
  await select(page,'holdMinutes','5');
  for (const [id,v] of [['notional','100'],['compareNotional','200'],['feeBps','0'],['slippageBps','0'],['carryBpsPerHour','0']]) {
    const field=page.locator('#'+id);
    if (!(await field.isVisible())) await field.locator('xpath=ancestor::details[1]/summary').click();
    await field.fill(v);
  }
  const chart = page.locator('#chart [role=slider]');
  await chart.press('End');
  // Confirm the replacement arrived at the far end of the chart before
  // returning to the original candle. A cached or rejected reply must fail.
  assert.equal(Number.parseFloat(await page.locator('#spot-change').textContent()),changedFuture ? 40 : -1);
  for (let i=fixture.bars-1;i>fixture.selected;i--) await chart.press('ArrowLeft');
}
async function row(page,locale,ja,en) {
  const label = locale === 'ja' ? ja : en;
  return page.locator('#metrics tr').filter({has:page.getByText(label,{exact:true})}).locator('td:not(:first-child)').allTextContents();
}
async function numbers(page,locale) {
  for (const [ja,en,small,large] of [
    ['勝った局面の平均','Average win',18,36],['負けた局面の平均','Average loss',-17,-34],
    ['全局面の平均','Average across all setups',4,8],['下位10%の平均','Worst 10% avg.',-30,-60],
  ]) assert.deepEqual(await row(page,locale,ja,en),[money(small),money(large)],en);
  const evidence = await page.locator('#evidence').textContent();
  assert.match(evidence,locale==='ja' ? /該当 100件のうち評価 100件/ : /Matches 100 · Evaluated 100/);
  assert.match(evidence,locale==='ja' ? /利益 60件 · 損失 40件/ : /Wins 60 · Losses 40/);
  assert.match(await page.locator('#estimate').textContent(), locale==='ja' ? /推定保留/ : /Expected value unavailable/);
  assert.notEqual(await page.locator('#top-profit').textContent(),'—');
  const daily = page.locator('#dailyPnl');
  if (!(await daily.isVisible())) await daily.locator('xpath=ancestor::details[1]/summary').click();
  await select(page,'dailyZone','UTC');
  await daily.fill('50');
  assert.deepEqual(await page.locator('#metrics tr').filter({hasText:label(locale,'下振れ後の当日損益','Daily P&L after downside')})
    .locator('td:not(:first-child)').allTextContents(),['—','—']);
  return Promise.all(['selected','spot-change','volume','entry','evidence','metrics'].map(id=>page.locator('#'+id).textContent()));
}
// A candle backtest alone cannot supply the daily loss tail. Register the
// independent order/settlement fixture before its evaluation period and use
// the released dashboard to save the eligible assessment and daily numbers.
async function saveDailyAssessment(page,locale) {
  const {holdoutFixture,hour} = await import('../test/fixtures/holdout.js');
  const bundle = holdoutFixture(fixture.now - 103*hour);
  await select(page,'signalMode','threshold');
  await select(page,'holdMinutes','15');
  await page.locator('#thresholdPct').fill('0.5');
  await page.locator('#holdout-assessment > details > summary').click();
  await page.clock.setFixedTime(bundle.rule.evaluationFrom-1000);
  const upload = (id,input) => page.locator('#'+id).setInputFiles({
    name:'synthetic-assessment.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(input)),
  });
  await upload('assessment-rule-file',{version:2,rule:bundle.rule});
  await page.locator('#holdout-assessment [role=status]').filter({hasText:/Rule registered|ルールを登録/}).waitFor();
  await page.clock.setFixedTime(fixture.now);
  await upload('assessment-evidence-file',bundle);
  await page.locator('#estimate').getByText(label(locale,
    '独立評価期間の期待損益　今回 +$4.00 ／ 比較 +$8.00',
    'Independent evaluation mean · Current +$4.00 / Comparison +$8.00'),{exact:true}).waitFor();
  const daily = page.locator('#dailyPnl');
  if (!(await daily.isVisible())) await daily.locator('xpath=ancestor::details[1]/summary').click();
  await select(page,'dailyZone','UTC');
  await daily.fill('50');
  assert.deepEqual(await page.locator('#metrics tr').filter({hasText:label(locale,
    '下振れ後の当日損益','Daily P&L after downside')}).locator('td:not(:first-child)').allTextContents(),[money(20),money(-10)]);
  await page.locator('#save').click();
  await page.locator('#save-msg').getByText(label(locale,'計画を保存しました。','Plan saved.'),{exact:true}).waitFor();
}
async function hundred(origin,profile,locale) {
  let session = await browserProfile(profile,origin,locale,'hundred');
  try {
    const {page} = session;
    await enter(page,origin,locale);
    const before = await numbers(page,locale);
    await page.locator('#execution-model summary').first().click();
    await page.locator('#execution-model input[type=file]').setInputFiles({
      name:'hundred-synthetic-books.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture.hundredBooks())),
    });
    await page.locator('#execution-maxGapBps').fill('10000');
    const estimate = page.locator('#execution-result').getByText(/Book model reference mean per trade|板モデルの参考成績/);
    await estimate.waitFor();
    assert.equal(await estimate.textContent(),label(locale,
      '板モデルの参考成績（1回平均）　今回 +$3.00 ／ 比較 +$6.00',
      'Book model reference mean per trade · Current +$3.00 / Comparison +$6.00'));
    assert.deepEqual(await row(page,locale,'全局面の平均','Average across all setups'),[money(4),money(8)]);
    await page.locator('#save').click();
    await page.locator('#save-msg:not(:empty)').waitFor();
    session.setScenario('future');
    await enter(page,origin,locale,true);
    assert.deepEqual(await numbers(page,locale),before,'Selected candle, matches and paired outcomes changed after future-only changes');
    session.setScenario('missing');
    await enter(page,origin,locale);
    assert.match(await page.locator('#evidence').textContent(),locale==='ja' ? /該当 100件のうち評価 99件/ : /Matches 100 · Evaluated 99/);
    session.setScenario('insufficient');
    await enter(page,origin,locale);
    assert.match(await page.locator('#evidence').textContent(),locale==='ja' ? /該当 100件のうち評価 0件/ : /Matches 100 · Evaluated 0/);
    assert.deepEqual(await row(page,locale,'全局面の平均','Average across all setups'),['—','—']);
    assert.notEqual(await page.locator('#top-profit').textContent(),'—');
    assert.match(await page.locator('#estimate').textContent(),locale==='ja' ? /推定保留/ : /Expected value unavailable/);
    await saveDailyAssessment(page,locale);
    assert.deepEqual(session.unexpected,[]);
  } finally { await session.context.close(); }
  session = await browserProfile(profile,origin,locale,'future');
  try {
    const {page} = session;
    await page.goto(origin+'/dashboard.html?venue=bulk&symbol=SOL#plans');
    const saved = page.locator('.plan-item').filter({hasText:/板の試算あり|Depth model saved/});
    await saved.waitFor();
    await saved.getByText(label(locale,
      '保存時の参考試算 100件 · 平均 $4.00 · 比較 $8.00 · 板の試算あり',
      'Estimate at save time · 100 · Average $4.00 · Comparison $8.00 · Depth model saved'),{exact:true}).waitFor();
    await saved.getByText(label(locale,
      '板モデルの参考成績（1回平均）　今回 +$3.00 ／ 比較 +$6.00',
      'Book model reference mean per trade · Current +$3.00 / Comparison +$6.00'),{exact:true}).waitFor({state:'attached'});
    const assessed = page.locator('.plan-item').filter({hasText:/独立評価期間の期待損益|Independent evaluation mean/});
    assert.deepEqual(await assessed.locator('tr').filter({has:page.getByText(
      label(locale,'下振れ後の当日損益','Daily P&L after downside'),{exact:true})})
      .locator('td:not(:first-child)').allTextContents(),[money(20),money(-10)]);
    assert.deepEqual(session.unexpected,[]);
  } finally { await session.context.close(); }
}

async function unfilled(origin,profile,locale) {
  const session = await browserProfile(profile,origin,locale,'three');
  try {
    const {page} = session;
    await enter(page,origin,locale);
    await page.locator('#execution-model summary').first().click();
    await page.locator('#execution-model input[type=file]').setInputFiles({
      name:'three-synthetic-orders.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(fixture.threeReceipts())),
    });
    const result = page.locator('#execution-result');
    await result.getByText(/Matched \d+\/3|共通 \d+\/3/).waitFor();
    const display = await result.innerText();
    const matched = /(?:Matched|共通) (\d+)\/3/.exec(display)?.[1];
    const expected = fixture.three.filter(row=>row.small.net != null && row.large.net != null);
    const means = ['small','large'].map(side => {
      const mean = expected.reduce((sum,row) => sum + row[side].net,0) / expected.length;
      return (mean > 0 ? '+' : '') + money(mean);
    });
    const meanCells = result.locator('tr').filter({has:page.getByText(
      label(locale,'共通局面の平均','Matched mean'),{exact:true},
    )}).locator('td');
    assert.deepEqual(await meanCells.allTextContents(),means);
    assert.deepEqual(session.unexpected,[]);
    assert.ok(matched === '2' && /(?:Unfilled|未約定)[^·]*0 \/ 1/i.test(display) && /(?:Partial|一部成立)[^·]*0 \/ 2/i.test(display) &&
      /(?:Unknown cost|費用不明) 1/i.test(display),
      'Issue #11 receipt coverage: expected 2/3, $8 / $9, one confirmed unfilled and one unknown cost; packaged UI displayed '+display);
    const complete = fixture.threeReceipts();
    const final = complete.orders.at(-1);
    final.costs = {id:'final-costs',orderId:final.orderId,exitOrderId:final.exitOrderId,through:final.exitAt,
      currency:'USD',complete:true,signedTotalUsd:'0',postings:[]};
    await page.locator('#execution-model input[type=file]').setInputFiles({
      name:'complete-orders.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(complete)),
    });
    await page.locator('#execution-minCount').fill('2');
    await page.locator('#execution-maxGapBps').fill('10000');
    await result.getByText(/Order receipt mean after costs|注文記録の平均純損益/).waitFor();
    const question = page.locator('#explain-size');
    await question.locator('.ai-question').click();
    await question.getByText(/Order and settlement receipts|注文・決済記録/).first().waitFor();
    assert.ok((await question.innerText()).includes('+$4.00'));
    assert.ok((await question.innerText()).includes('+$4.67'));
    assert.doesNotMatch(await question.innerText(),/Comparison on hold|集計保留/);
    await checkReceiptErasure(page,session.context,origin,locale);
  } finally { await session.context.close(); }
}

// Observe the ordinary upload/save path and a deletion from another open page.
async function checkReceiptErasure(page,context,origin,locale) {
  const personal = account => ({...fixture.threeReceipts(),account,source:'Personal statement for '+account});
  const upload = (p,account) => p.locator('#execution-model input[type=file]').setInputFiles({
    name:'orders.json',mimeType:'application/json',buffer:Buffer.from(JSON.stringify(personal(account))),
  });
  const save = async (p,account) => {
    await upload(p,account);
    await p.locator('#execution-result').getByText(new RegExp('Personal statement for '+account)).waitFor();
    await p.locator('#save').click();
    await p.waitForFunction(() => /計画を保存しました|Plan saved/.test(document.querySelector('#save-msg').textContent));
  };
  const peer = await context.newPage();
  await peer.clock.setFixedTime(new Date(fixture.now));
  await enter(peer,origin,locale);
  await peer.locator('#execution-model summary').first().click();
  await save(peer,'wallet-B');
  await save(page,'wallet-A');
  const baseId = await page.evaluate(async () => {
    const {allPlans,addPlan} = await import('./storage.js');
    const {eligiblePlans} = await import('./plan-link.js');
    const list = await allPlans();
    const source = list.find(p => p.receiptAccount === 'wallet-A');
    if (!source || source.account) throw Error('Receipt owner restricted a manual plan to a trading wallet');
    for (const [account,subaccount] of [['wallet-B',null],['wallet-A','1']]) {
      const position = {venue:source.venue, symbol:source.symbol, side:source.side, account, subaccount};
      if (eligiblePlans([source],position,[{time:source.time+1000}],{events:[]},[]).length !== 1)
        throw Error('Could not link a manual plan to the later order');
    }
    // Open two saved records attributed to different receipt / comparison sources.
    const stats = {count:1, wins:1, losses:0, flat:0, mean:73, total:73, winMean:73, tailMean:73, cost:0};
    const similarSnapshot = {symbol:'SOL', side:'long', range:'all', cutoff:source.time, stats,
      reference:{move:1,volumeRatio:1},coverage:{historical:1,scoped:1,eligible:1,available:1,missing:0,matched:1}};
    for (const [id,receiptAccount,referenceAccount] of [
      ['mixed-delete-similar','wallet-B','wallet-A'],['mixed-delete-receipt','wallet-A','wallet-B']]) {
      const original = list.find(p => p.receiptAccount === receiptAccount);
      await addPlan({...original,id,referenceAccount,similarSnapshot});
    }
    return source.id;
  });
  const plans = await context.newPage();
  await plans.goto(origin+'/dashboard.html?venue=bulk&symbol=SOL#plans');
  const article = id => plans.locator('.plan-item').filter({hasText:id});
  const savedA = article(baseId).filter({hasText:'Personal statement for wallet-A'});
  const removeSimilar = article('mixed-delete-similar'), removeReceipt = article('mixed-delete-receipt');
  for (const item of [removeSimilar,removeReceipt])
    await item.locator('.plan-similar > summary').filter({hasText:'+$73.00'}).waitFor();
  await savedA.waitFor();
  assert.match(await savedA.textContent(),/\+\$8\.00/);
  assert.match(await savedA.textContent(),/\+\$9\.00/);
  const erase = (account) => peer.evaluate(async account => {
    const {previewErasure,confirmErasure} = await import('./account-erasure.js');
    const scope = {venue:'bulk',account};
    const preview = await previewErasure(scope);
    await confirmErasure(scope,preview,[]);
  },account);
  await erase('wallet-A');
  await savedA.waitFor({state:'detached'});
  await removeSimilar.locator('.plan-similar').waitFor({state:'detached'});
  assert.match(await removeSimilar.textContent(),/Personal statement for wallet-B/);
  await removeReceipt.getByText(/Personal statement for wallet-A/).waitFor({state:'detached'});
  assert.match(await removeReceipt.locator('.plan-similar > summary').textContent(),/\+\$73\.00/);
  assert.deepEqual(await plans.evaluate(async () => {
    const {getPlan} = await import('./storage.js');
    const a = await getPlan('mixed-delete-similar'), b = await getPlan('mixed-delete-receipt');
    return [a.receiptAccount,a.referenceAccount ?? null,!!a.similarSnapshot,b.referenceAccount,b.receiptAccount ?? null,!!b.execution];
  }),['wallet-B',null,false,'wallet-B',null,false]);
  await page.waitForFunction(() => !document.querySelector('#execution-result').textContent.includes('Personal statement for wallet-A'));
  assert.equal(await page.locator('#execution-model input[type=file]').inputValue(),'');
  assert.match(await peer.locator('#execution-result').textContent(),/Personal statement for wallet-B/);
  const savedOwners = () => plans.evaluate(async () => (await (await import('./storage.js')).allPlans())
    .filter(p => p.execution?.basis === 'order-receipts').map(p => p.receiptAccount).sort());
  assert.deepEqual(await savedOwners(),['wallet-B','wallet-B']);

  // A fresh import after deletion is allowed. An import from before the next
  // deletion, whose wallet is discovered only when its file resolves, is stale.
  await save(page,'wallet-A');
  await page.evaluate(() => {
    const read = File.prototype.arrayBuffer;
    File.prototype.arrayBuffer = function() {
      File.prototype.arrayBuffer = read;
      return new Promise(resolve => { window.finishReceiptRead = () => resolve(read.call(this)); });
    };
  });
  await upload(page,'wallet-A');
  await page.waitForFunction(() => typeof window.finishReceiptRead === 'function');
  await erase('wallet-A');
  await page.evaluate(() => window.finishReceiptRead());
  await page.waitForFunction(() => /口座のデータが変更|Account data changed/.test(document.querySelector('#execution-model small').textContent));
  assert.equal(await page.locator('#execution-model input[type=file]').inputValue(),'');
  assert.doesNotMatch(await page.locator('#execution-result').textContent(),/Personal statement/);
  await page.locator('#save').click();
  await page.locator('#save-msg:not(:empty)').waitFor();
  assert.deepEqual(await savedOwners(),['wallet-B','wallet-B']);
  await plans.close();
  await peer.close();
  await checkLinkedPlanErasure(page);
}

// A later order belongs to the account where the user matched the plan. Either
// historical source may be erased first, even when it was the last source left.
async function checkLinkedPlanErasure(page) {
  const time = fixture.now;
  for (const sequence of ['ABC','BAC','CAB','BC','AC']) {
    const planId = 'linked-'+sequence, account = letter => planId+letter;
    const fill = {venue:'bulk',account:account('C'),type:'fill',id:'fill',orderId:'order',symbol:'SOL',
      time,side:'buy',quantity:'1',price:'100',fee:'0'};
    await replaceJournal(page,{version:1,startsFlat:true,events:[fill]});
    await page.evaluate(async ({sequence,planId,time}) => {
      const {addPlan} = await import('./storage.js');
      const {historyKey,loadStoredHistory} = await import('./review-history.js');
      const {writeReviewHistory} = await import('./click-history.js');
      const {orderIndex,confirmPlanOrder} = await import('./plan-link.js');
      const {reconstructPositions} = await import('./review.js');
      const plan = {id:planId,mode:'live',venue:'bulk',symbol:'SOL',side:'long',time:time-1000,
        ...(sequence.includes('A') && {receiptAccount:planId+'A',execution:{basis:'order-receipts'}}),
        ...(sequence.includes('B') && {referenceAccount:planId+'B',similarSnapshot:{stats:{mean:73}}})};
      await addPlan(plan);
      await navigator.locks.request(historyKey,async () => {
        const history = await loadStoredHistory(), positions = reconstructPositions(history);
        const link = confirmPlanOrder(plan,positions.open[0],'order',orderIndex(positions),history,[]);
        await writeReviewHistory({...history,revision:crypto.randomUUID(),orderLinks:[link]},undefined,undefined,history);
      });
    },{sequence,planId,time});
    let kept = true;
    for (const letter of sequence) {
      const result = await page.evaluate(async ({planId,account}) => {
        const {previewErasure,confirmErasure} = await import('./account-erasure.js');
        const {getPlan} = await import('./storage.js');
        const {loadStoredHistory} = await import('./review-history.js');
        const scope = {venue:'bulk',account};
        await confirmErasure(scope,await previewErasure(scope),[]);
        const plan = await getPlan(planId), history = await loadStoredHistory();
        return {plan:!!plan,links:history.orderLinks.map(link=>link.planId),fills:history.events.length,
          receipts:!!plan?.execution,similar:!!plan?.similarSnapshot};
      },{planId,account:account(letter)});
      if (letter === 'C') kept = false;
      const remaining = sequence.slice(sequence.indexOf(letter)+1);
      assert.deepEqual(result,{plan:kept,links:kept ? [planId] : [],fills:Number(kept),
        receipts:kept && remaining.includes('A'),similar:kept && remaining.includes('B')}, sequence+' erased '+letter);
    }
  }
}

async function erasure(folder,locale) {
  const script = path.join(__dirname,'check-account-erasure.cjs');
  try { await access(script); }
  catch (error) { if (error.code === 'ENOENT') throw Error('Issue #18 account erasure browser check is absent from this checkout.'); throw error; }
  const output = execFileSync(process.execPath,[script],{cwd:root,encoding:'utf8',
    env:{...process.env,PERP_ERASURE_EXTENSION:folder,PERP_ERASURE_LOCALE:locale}});
  // Require the fixture to attest to the locale and extracted dashboard it
  // actually served; an older English-only run against the checkout is distinct.
  assert.ok(output.includes('PASS '+locale+' '+folder),'Deletion check did not verify this ZIP and locale: '+output);
}
async function run() {
  const { betaManifestKey } = await import('./beta-identity.js');
  const report = { version, results:[] };
  const temp = await mkdtemp(path.join(dist,'.numbers-'));
  try {
    for (const kind of ['standard','beta']) {
      const name = 'perp-atlas-'+version+(kind==='beta' ? '-beta' : '')+'.zip';
      const zip = path.join(dist,name), folder = path.join(temp,kind);
      let sha256;
      try {
        sha256 = createHash('sha256').update(await readFile(zip)).digest('hex');
        // The script consumes the two releases built from this checkout. Refuse
        // paths or special entries outside the product's known regular files.
        execFileSync('python3',['-c',`
import pathlib, stat, sys, zipfile
archive, dest, source = map(pathlib.Path, sys.argv[1:])
files = {p.relative_to(source).as_posix() for p in source.rglob('*') if p.is_file() and not p.is_symlink()}
with zipfile.ZipFile(archive) as z:
    if sorted(z.namelist()) != sorted(files) or any(not stat.S_ISREG(i.external_attr >> 16) for i in z.infolist()):
          sys.exit('Unexpected ZIP paths or entry types')
    z.extractall(dest)
`,zip,folder,path.join(root,'extension')]);
        const manifest = JSON.parse(await readFile(path.join(folder,'manifest.json'),'utf8'));
        assert.equal(manifest.version,version);
        assert.equal(manifest.key,kind==='beta' ? betaManifestKey : undefined);
        assert.equal(manifest.host_permissions.includes(betaHost+'/*'),kind==='beta');
        assert.ok(!manifest.optional_host_permissions.includes(betaHost+'/*'));
      } catch (error) {
        report.results.push({archive:name,sha256,scenario:'archive',passed:false,error:error.message});
        console.error('FAIL '+kind+' archive · '+error.message);
        continue;
      }
      const server = await serve(folder);
      try {
        for (const locale of ['ja','en']) for (const scenario of activeCases) {
          const result = {archive:name,sha256,locale,scenario};
          try {
            const profile = path.join(temp,kind+'-'+locale+'-'+scenario);
            if (scenario === 'numbers') await hundred(server.origin,profile,locale);
            else if (scenario === 'unfilled') await unfilled(server.origin,profile,locale);
            else await erasure(folder,locale);
            result.passed = true;
          } catch (e) {
            result.passed = false;
            result.error = e.message;
          }
          report.results.push(result);
          console.log((result.passed ? 'PASS' : 'FAIL')+' '+kind+' '+locale+' '+scenario+(result.error ? ' · '+result.error : ''));
        }
      } finally {server.close();}
    }
  } finally {
    const reportName = 'distribution-numbers-' + (requested ? requested+'-' : '') + 'report.json';
    const pending = path.join(temp,reportName);
    await writeFile(pending,JSON.stringify(report,null,2)+'\n');
    await rename(pending,path.join(dist,reportName));
    await rm(temp,{recursive:true,force:true});
  }
  if (report.results.some(row=>!row.passed)) process.exitCode = 1;
}
run().catch(error=>{console.error(error);process.exitCode=1;});
